"""去背景音：用 BS-Roformer 人声分离模型，把人声从背景音乐和音效里分出来。
经计算端在清洗环境里运行，只用环境里已有的依赖。分离代码从 GSV 搬来，在同目录的 vendor/ 里。

参数：输入目录、输出目录。输入目录里的每个音频分出人声后，以原文件名（.wav）写进输出目录。
输入目录可以按素材分子目录（一次处理多份素材），产出按同样的子目录写进输出目录。
开始、做完一份素材各打印一行 “start 编号”“done 编号”。
进度：每处理完一个文件打印一行 “progress 0.xx”。任何一个文件失败就以非 0 退出。
"""
import os
import re
import shutil
import sys
import tempfile

import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
from bsroformer import Roformer_Loader  # noqa: E402

input_dir, output_dir = sys.argv[1], sys.argv[2]

# 模型做进清洗环境，位置由环境变量给出；GSV 官方界面的 BS-Roformer 选项用的也是这个模型。
WEIGHTS = os.path.join(os.environ["CYRANO_MODELS"], "uvr5")
MODEL = "model_bs_roformer_ep_317_sdr_12.9755"

device = "cuda" if torch.cuda.is_available() else "cpu"
loader = Roformer_Loader(
    model_path=os.path.join(WEIGHTS, MODEL + ".ckpt"),
    config_path=os.path.join(WEIGHTS, MODEL + ".yaml"),
    device=device,
    # 半精度在显卡上会对某些素材算出 NaN，整个清洗失败，所以一律全精度。
    is_half=False,
)


def silent(path):
    """输入是否全是静音；读不了就当不是，让原来的报错说话。"""
    try:
        import numpy as np
        import soundfile
        data, _ = soundfile.read(path, dtype="float32")
        return float(np.abs(data).max(initial=0.0)) < 1e-6
    except Exception:
        return False


def process(path, name, run):
    """跑一个文件。算出无效数值（NaN/Inf）时说清是素材静音还是计算出错，不留库里的原始异常。"""
    try:
        run()
    except Exception as error:
        text = str(error)
        if "not finite" in text or re.search(r"\bnan\b", text, re.IGNORECASE):
            if silent(path):
                raise RuntimeError(f"素材全是静音：{name}") from error
            raise RuntimeError(f"去背景音算出了无效数值（NaN），不是素材没有声音：{name}") from error
        raise


def list_inputs(root):
    """输入目录里的音频，按相对路径排好，数字按大小排（素材 9 在 10 前面）。
    子目录是一批里的各份素材（目录名是素材编号），顶层直接放文件是只有一份。"""
    found = []
    for base, dirs, names in os.walk(root):
        dirs[:] = sorted(name for name in dirs if not name.startswith("."))
        for name in names:
            if not name.startswith("."):
                found.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, "/"))
    return sorted(found, key=lambda rel: [(0, int(part)) if part.isdigit() else (1, part) for part in rel.split("/")])


def group_of(rel):
    """一批里的哪份素材；顶层的文件没有。"""
    return rel.split("/")[0] if "/" in rel else None


def mark(kind, group):
    """开始、做完一份素材时告诉宿主：“start 编号”“done 编号”。做完的宿主先取回，之后出错也不用重做。"""
    if group is not None:
        print(f"{kind} {group}", flush=True)


files = list_inputs(input_dir)
work = tempfile.mkdtemp(prefix=".separate-", dir=output_dir)
group = None
try:
    for index, rel in enumerate(files):
        if group_of(rel) != group:
            mark("done", group)
            group = group_of(rel)
            mark("start", group)
        name = os.path.basename(rel)
        vocal_root = os.path.join(work, "vocal")
        other_root = os.path.join(work, "other")
        shutil.rmtree(work, ignore_errors=True)
        os.makedirs(work)
        source = os.path.join(input_dir, rel)
        process(source, name, lambda: loader._path_audio_(source, other_root, vocal_root, "wav"))
        # 人声文件名是 “原文件名_vocals.wav”；读不了音频时它不报错也不出文件，这里补上报错。
        produced = [f for f in os.listdir(vocal_root) if f.endswith("_vocals.wav")] if os.path.isdir(vocal_root) else []
        if not produced:
            raise RuntimeError(f"没有分出人声：{name}")
        target = os.path.join(output_dir, os.path.dirname(rel))
        os.makedirs(target, exist_ok=True)
        shutil.move(os.path.join(vocal_root, produced[0]), os.path.join(target, os.path.splitext(name)[0] + ".wav"))
        print(f"progress {(index + 1) / len(files):.4f}", flush=True)
    mark("done", group)
finally:
    shutil.rmtree(work, ignore_errors=True)
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
