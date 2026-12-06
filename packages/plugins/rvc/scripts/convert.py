# RVC 变声入口：把一段声音变成模型的音色，输出 40 kHz 单声道 WAV，时长与输入相同。
# 由计算端在 RVC 环境里运行，工作目录是环境源码的影子目录；只认清单里的工作区路径。
# 用法：python convert.py <清单 JSON>
# 清单：input、output、weights、index（可为空）、pitchMethod（rmvpe 或 harvest）、pitchShift（变调，半音，-24 到 24 的整数）
#
# 长音频控制显存的办法：按不超过 CHUNK_SECONDS 秒分块，切点选在最安静处，逐块推理、逐块写盘。
# 上游流水线对整段音频一次取音高（RMVPE 在显卡上跑），几十分钟的音频会占满显存；
# 分块后显存只随块长增长，和总时长无关，内存里也只留一块的数据。
import json
import os
import signal
import sys

import numpy as np
import soundfile as sf
import torch

sys.path.insert(0, os.getcwd())

from lib.audio import load_audio  # noqa: E402
from lib.infer_pack.models import SynthesizerTrnMs768NSFsid  # noqa: E402

# 输入在 16 kHz 下处理；160 点一帧，切点对齐到帧，换到 40 kHz 正好 400 点，长度不会累积误差。
INPUT_SR = 16000
FRAME = 160
CHUNK_SECONDS = 60
# 在块尾前这么多秒里找最安静的地方切。
SEARCH_SECONDS = 10
# 剩下不到这么长就并进上一块，免得最后一块太短。
MIN_TAIL_SECONDS = 5

# 上游网页界面的默认值：检索比例、音高中值滤波半径、响度包络混合比例、清辅音保护。
INDEX_RATE = 0.75
FILTER_RADIUS = 3
RMS_MIX_RATE = 0.25
PROTECT = 0.33


def interrupt(signum, frame):
    raise KeyboardInterrupt(f"received signal {signum}")


class Config:
    """上游流水线要的设备配置；按 6 GB 以上显存的取值，块长已由本脚本控制。"""

    def __init__(self, device, is_half):
        self.device = device
        self.is_half = is_half
        self.x_pad, self.x_query, self.x_center, self.x_max = (3, 10, 60, 65) if is_half else (1, 6, 38, 41)


def chunk_bounds(audio):
    """按块长分段，切点在块尾前最安静的一帧，返回 [(开始, 结束)]，都是帧的整数倍。"""
    total = len(audio)
    size = CHUNK_SECONDS * INPUT_SR
    search = SEARCH_SECONDS * INPUT_SR
    bounds = []
    start = 0
    while total - start > size + MIN_TAIL_SECONDS * INPUT_SR:
        low = start + size - search
        frames = audio[low : start + size]
        energy = np.square(frames[: len(frames) // FRAME * FRAME]).reshape(-1, FRAME).sum(axis=1)
        cut = low + int(np.argmin(energy)) * FRAME
        cut = cut // FRAME * FRAME
        bounds.append((start, cut))
        start = cut
    bounds.append((start, total))
    return bounds


def load_hubert(device, is_half):
    """HuBERT 由 fairseq 读，它的检查点含普通 Python 对象，只能关掉只读权重；这是镜像自带的可信文件。"""
    from fairseq import checkpoint_utils

    original = torch.load
    torch.load = lambda *args, **kwargs: original(*args, **{**kwargs, "weights_only": False})
    try:
        models, _, _ = checkpoint_utils.load_model_ensemble_and_task([os.environ["CYRANO_HUBERT"]], suffix="")
    finally:
        torch.load = original
    model = models[0].to(device)
    model = model.half() if is_half else model.float()
    return model.eval()


def load_model(path, device, is_half):
    """用户的模型只读权重，不执行其中的任何代码。"""
    checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    if checkpoint.get("version") != "v2" or int(checkpoint["config"][-1]) != 40000 or checkpoint.get("f0", 1) != 1:
        raise ValueError("only 40 kHz v2 models with pitch are supported")
    config = list(checkpoint["config"])
    config[-3] = checkpoint["weight"]["emb_g.weight"].shape[0]
    net_g = SynthesizerTrnMs768NSFsid(*config, is_half=is_half)
    del net_g.enc_q
    net_g.load_state_dict(checkpoint["weight"], strict=False)
    net_g.eval().to(device)
    return (net_g.half() if is_half else net_g.float()), int(config[-1])


def fit(audio, length):
    """裁掉多出的、补上缺的静音，让一块输出正好是该有的长度。"""
    if len(audio) >= length:
        return audio[:length]
    return np.pad(audio, (0, length - len(audio)))


def main(manifest_path):
    with open(manifest_path, encoding="utf-8") as file:
        manifest = json.load(file)
    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    is_half = device != "cpu"
    print("progress 0.02", flush=True)

    shift = manifest["pitchShift"]
    if not isinstance(shift, int) or isinstance(shift, bool) or not -24 <= shift <= 24:
        raise ValueError("pitchShift must be an integer between -24 and 24")
    audio = load_audio(manifest["input"], INPUT_SR)
    if not len(audio):
        raise ValueError("input audio is empty")
    peak = np.abs(audio).max() / 0.95
    if peak > 1:
        audio = audio / peak

    from vc_infer_pipeline import VC, input_audio_path2wav

    net_g, target_sr = load_model(manifest["weights"], device, is_half)
    hubert = load_hubert(device, is_half)
    pipeline = VC(target_sr, Config(device, is_half))
    sid = 0
    index = manifest.get("index") or ""
    ratio = target_sr // INPUT_SR if target_sr % INPUT_SR == 0 else target_sr / INPUT_SR
    bounds = chunk_bounds(audio)
    print(f"chunks {len(bounds)}, seconds {len(audio) / INPUT_SR:.1f}, device {device}", flush=True)
    print("progress 0.1", flush=True)

    written = 0
    with sf.SoundFile(manifest["output"], "w", samplerate=target_sr, channels=1, subtype="PCM_16") as output:
        for number, (start, end) in enumerate(bounds):
            chunk = audio[start:end]
            key = f"chunk-{number}"
            times = [0, 0, 0]
            converted = pipeline.pipeline(
                hubert,
                net_g,
                sid,
                chunk,
                key,
                times,
                shift,
                manifest["pitchMethod"],
                index,
                INDEX_RATE,
                1,
                FILTER_RADIUS,
                target_sr,
                0,
                RMS_MIX_RATE,
                "v2",
                PROTECT,
            )
            # harvest 按“路径”缓存整块音频，逐块清掉，内存不随总时长增长。
            input_audio_path2wav.pop(key, None)
            expected = round(end * ratio) - written
            output.write(fit(converted.astype(np.int16), expected))
            written += expected
            print(f"progress {0.1 + 0.85 * (number + 1) / len(bounds):.3f}", flush=True)
            if torch.cuda.is_available():
                print(f"chunk {number + 1}/{len(bounds)} peak_vram_mb {torch.cuda.max_memory_allocated() // 1048576}", flush=True)

    duration = written / target_sr
    print("progress 1.0", flush=True)
    print(json.dumps({"ok": True, "result": {"duration": duration, "sampleRate": target_sr, "pitchShift": shift}}), flush=True)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    try:
        main(sys.argv[1])
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}), flush=True)
        raise
