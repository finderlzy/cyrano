"""切片：用 GSV 的切分工具（从 tools/slicer2.py 搬到同目录的 vendor/ 里）按停顿把长音频切成一句一段，参数取官方界面的默认值。
经计算端在清洗环境里运行，只用环境里已有的依赖；输入已经在宿主转成 WAV，这里不用 ffmpeg。

参数：输入目录、输出目录。每段写成 32k 单声道 16 位 WAV，文件名是 “原文件名_序号.wav”，序号从 0001 起。
进度：每处理完一个文件打印一行 “progress 0.xx”。任何一个文件失败就以非 0 退出。
"""
import os
import sys

import librosa
import numpy as np
import soundfile
from scipy.io import wavfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
from slicer2 import Slicer  # noqa: E402


def load_audio(path, sr):
    """读成单声道浮点、重采样到 sr。GSV 的 load_audio 用 ffmpeg 解码，这里输入都是 WAV，用 soundfile 就够。"""
    data, rate = soundfile.read(path, dtype="float32", always_2d=True)
    data = data.mean(axis=1)
    if rate != sr:
        data = librosa.resample(data, orig_sr=rate, target_sr=sr)
    return data.astype(np.float32)

input_dir, output_dir = sys.argv[1], sys.argv[2]

# 与官方界面 open_slice 的默认参数一致。
SR = 32000
MAX = 0.9
ALPHA = 0.25
slicer = Slicer(sr=SR, threshold=-34, min_length=4000, min_interval=300, hop_size=10, max_sil_kept=500)

files = sorted(name for name in os.listdir(input_dir) if not name.startswith("."))
for index, name in enumerate(files):
    stem = os.path.splitext(name)[0]
    audio = load_audio(os.path.join(input_dir, name), SR)
    count = 0
    for chunk, _start, _end in slicer.slice(audio):
        # 与官方的 slice_audio.py 相同的音量归一化。
        peak = np.abs(chunk).max()
        if peak == 0:
            continue
        if peak > 1:
            chunk = chunk / peak
            peak = 1.0
        chunk = (chunk / peak * (MAX * ALPHA)) + (1 - ALPHA) * chunk
        count += 1
        wavfile.write(os.path.join(output_dir, f"{stem}_{count:04d}.wav"), SR, (chunk * 32767).astype(np.int16))
    print(f"{name}: {count} 段", flush=True)
    print(f"progress {(index + 1) / len(files):.4f}", flush=True)
