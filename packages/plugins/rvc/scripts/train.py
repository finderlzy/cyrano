# RVC 训练入口：按清单把切片交给上游的预处理、取音高、取特征、训练四步，再建检索索引。
# 由计算端在 RVC 环境里运行，工作目录是环境源码的影子目录（可写、各次运行互不影响）。
# 只认清单里的工作区路径，拿不到宿主路径；进度按“progress 0.42”一行一行报给计算端。
# 用法：python train.py <清单 JSON>
# 结果里的 pitchMedian 是训练数据的音高中位数，变声时据此给建议变调。
# 清单：entries（切片 WAV）、work（工作目录）、epochs、batchSize、pitchMethod（rmvpe 或 harvest）
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path

import numpy as np

# 实验名固定：上游训练脚本把实验目录写死在 ./logs/<名字>，成品写在 ./weights/<名字>.pth。
EXPERIMENT = "rvc_training"

# 上游四步在整体进度里各占的区间，训练最久，占一半。
STEPS = {
    "preprocess": (0.0, 0.05),
    "f0": (0.05, 0.2),
    "feature": (0.2, 0.3),
    "train": (0.3, 0.95),
    "index": (0.95, 1.0),
}


def interrupt(signum, frame):
    raise KeyboardInterrupt(f"received signal {signum}")


def progress(value):
    print(f"progress {max(0.0, min(1.0, value)):.3f}", flush=True)


def run_step(name, command, epochs=None):
    """跑上游一步，转发输出；训练这一步按“Epoch: N”行推进度。"""
    start, end = STEPS[name]
    progress(start)
    env = dict(os.environ)
    # 上游脚本用默认的 torch.load 读底模、HuBERT 和自己的中间检查点，都是镜像自带或本次产出的可信文件；
    # torch 2.6 起默认只读权重，读不了 fairseq 的检查点，所以只在这几步关掉。用户导入的模型不走这里。
    env["TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD"] = "1"
    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        env=env,
    )
    try:
        assert process.stdout is not None
        for line in process.stdout:
            line = line.rstrip()
            print(line, flush=True)
            if epochs:
                match = re.search(r"====> Epoch: (\d+)", line)
                if match:
                    progress(start + (end - start) * int(match.group(1)) / epochs)
        code = process.wait()
    except BaseException:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        raise
    if code != 0:
        raise RuntimeError(f"RVC step {name} failed with exit code {code}")
    progress(end)


def build_index(feature_dir, output):
    """按上游做法给训练特征建 IVF 检索索引，推理时用来贴近角色音色。"""
    import faiss
    import numpy as np

    features = [np.load(path) for path in sorted(feature_dir.glob("*.npy"))]
    big = np.concatenate(features, 0)
    np.random.default_rng(0).shuffle(big)
    n_ivf = max(1, min(int(16 * np.sqrt(big.shape[0])), big.shape[0] // 39))
    index = faiss.index_factory(768, f"IVF{n_ivf},Flat")
    faiss.extract_index_ivf(index).nprobe = 1
    index.train(big)
    for start in range(0, big.shape[0], 8192):
        index.add(big[start : start + 8192])
    faiss.write_index(index, str(output))


def pitch_median(f0nsf_dir):
    """训练数据的音高中位数：所有切片有声帧（音高大于 0）的中位数，赫兹；一帧有声都没有时为 None。"""
    voiced = []
    for file in sorted(f0nsf_dir.glob("*.npy")):
        f0 = np.load(file)
        voiced.append(f0[f0 > 0])
    voiced = np.concatenate(voiced) if voiced else np.array([])
    return float(np.median(voiced)) if len(voiced) else None


def main(manifest_path):
    with open(manifest_path, encoding="utf-8") as file:
        manifest = json.load(file)
    root = Path.cwd()
    work = Path(manifest["work"])
    dataset = work / "dataset"
    dataset.mkdir(parents=True, exist_ok=True)
    for index, source in enumerate(manifest["entries"]):
        destination = dataset / f"{index:06d}.wav"
        if not destination.exists():
            os.link(source, destination)

    exp_dir = root / "logs" / EXPERIMENT
    exp_dir.mkdir(parents=True, exist_ok=True)
    (root / "weights").mkdir(parents=True, exist_ok=True)
    cpu_count = str(min(4, os.cpu_count() or 1))
    python = sys.executable
    pitch = manifest["pitchMethod"]
    run_step("preprocess", [python, "trainset_preprocess_pipeline_print.py", str(dataset), "40000", cpu_count, str(exp_dir), "False"])
    # RMVPE 在显卡上跑，一个进程就够；harvest 只用处理器，多开几个进程。
    run_step("f0", [python, "extract_f0_print.py", str(exp_dir), "1" if pitch == "rmvpe" else cpu_count, pitch])
    run_step("feature", [python, "extract_feature_print.py", "cuda:0", "1", "0", str(exp_dir), "v2"])

    wav_dir = exp_dir / "0_gt_wavs"
    feature_dir = exp_dir / "3_feature768"
    f0_dir = exp_dir / "2a_f0"
    f0nsf_dir = exp_dir / "2b-f0nsf"
    lines = []
    for feature in sorted(feature_dir.glob("*.npy")):
        name = feature.stem
        wav = wav_dir / f"{name}.wav"
        f0 = f0_dir / f"{name}.wav.npy"
        f0nsf = f0nsf_dir / f"{name}.wav.npy"
        if wav.is_file() and f0.is_file() and f0nsf.is_file():
            lines.append(f"{wav}|{feature}|{f0}|{f0nsf}|0")
    if not lines:
        raise RuntimeError("RVC preprocessing produced no training examples")
    (exp_dir / "filelist.txt").write_text("\n".join(lines), encoding="utf-8")

    epochs = int(manifest["epochs"])
    run_step(
        "train",
        [
            python,
            "train_nsf_sim_cache_sid_load_pretrain.py",
            "-se", str(epochs),
            "-te", str(epochs),
            "-pg", str(root / "pretrained_v2" / "f0G40k.pth"),
            "-pd", str(root / "pretrained_v2" / "f0D40k.pth"),
            "-g", "0",
            "-bs", str(manifest["batchSize"]),
            "-e", EXPERIMENT,
            "-sr", "40k",
            "-sw", "0",
            "-v", "v2",
            "-f0", "1",
            "-l", "1",
            "-c", "0",
        ],
        epochs=epochs,
    )
    model = root / "weights" / f"{EXPERIMENT}.pth"
    if not model.is_file():
        raise RuntimeError("RVC training completed without producing a model")

    progress(STEPS["index"][0])
    index = exp_dir / "added.index"
    build_index(feature_dir, index)
    progress(1.0)
    # 产物路径相对工作区，宿主据此取回；.source 是工作区里源码影子目录的名字。
    result = {
        "weights": f".source/weights/{EXPERIMENT}.pth",
        "index": f".source/logs/{EXPERIMENT}/added.index",
        "pitchMedian": pitch_median(f0nsf_dir),
    }
    print(json.dumps({"ok": True, "result": result}), flush=True)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    try:
        main(sys.argv[1])
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}), flush=True)
        raise
