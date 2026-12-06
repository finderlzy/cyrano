# RVC 量音高：算一段声音有声段的音高中位数（赫兹），供变声时给出建议变调。
# 由计算端在 RVC 环境里运行，工作目录是环境源码的影子目录；只认清单里的工作区路径。
# 用法：python pitch.py <清单 JSON>
# 清单：input；最后一行 JSON 的 pitchMedian 在没有有声段时为 null。
#
# 用 RMVPE 取音高，和训练、变声默认用的是同一个算法，量出的数互相可比。
# 只看有声段（音高大于 0 的帧）；长音频只抽样 SAMPLE_WINDOWS 个窗口，量得快，也不占多少显存。
import json
import os
import signal
import sys

import numpy as np
import torch

sys.path.insert(0, os.getcwd())

from lib.audio import load_audio  # noqa: E402

INPUT_SR = 16000
# 总长不超过 MAX_SECONDS 就整段量；更长的在全程均匀取 SAMPLE_WINDOWS 个 WINDOW_SECONDS 秒的窗口。
MAX_SECONDS = 60
SAMPLE_WINDOWS = 6
WINDOW_SECONDS = 10
# 人声基频的合理范围，之外的帧当作取音高的误差丢掉。
F0_MIN = 50
F0_MAX = 1100


def interrupt(signum, frame):
    raise KeyboardInterrupt(f"received signal {signum}")


def sample_windows(audio):
    """长音频抽样：窗口等间隔分布，不集中在开头。"""
    total = len(audio)
    if total <= MAX_SECONDS * INPUT_SR:
        return [audio]
    size = WINDOW_SECONDS * INPUT_SR
    starts = np.linspace(0, total - size, SAMPLE_WINDOWS).astype(int)
    return [audio[start : start + size] for start in starts]


def main(manifest_path):
    with open(manifest_path, encoding="utf-8") as file:
        manifest = json.load(file)
    audio = load_audio(manifest["input"], INPUT_SR)
    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    is_half = device != "cpu"

    from lib.rmvpe import RMVPE

    model = RMVPE(os.environ.get("CYRANO_RMVPE", "rmvpe.pt"), is_half=is_half, device=device)
    voiced = []
    for window in sample_windows(audio):
        if not len(window):
            continue
        f0 = np.asarray(model.infer_from_audio(window.astype(np.float32), thred=0.03))
        voiced.append(f0[(f0 >= F0_MIN) & (f0 <= F0_MAX)])
    voiced = np.concatenate(voiced) if voiced else np.array([])
    median = float(np.median(voiced)) if len(voiced) else None
    print(json.dumps({"ok": True, "result": {"pitchMedian": median}}), flush=True)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    try:
        main(sys.argv[1])
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}), flush=True)
        raise
