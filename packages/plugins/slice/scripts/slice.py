"""切片：用 GSV 的切分工具（从 tools/slicer2.py 搬到同目录的 vendor/ 里）按停顿把长音频切成一句一段，参数取官方界面的默认值。
经计算端在清洗环境里运行，只用环境里已有的依赖；输入已经在宿主转成 WAV，这里不用 ffmpeg。

参数：输入目录、输出目录。每段写成 32k 单声道 16 位 WAV，文件名是 “原文件名_序号.wav”，序号从 0001 起。
输入目录可以按素材分子目录（一次处理多份素材），产出按同样的子目录写进输出目录。
开始、做完一份素材各打印一行 “start 编号”“done 编号”。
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


input_dir, output_dir = sys.argv[1], sys.argv[2]

# 与官方界面 open_slice 的默认参数一致。
SR = 32000
MAX = 0.9
ALPHA = 0.25
slicer = Slicer(sr=SR, threshold=-34, min_length=4000, min_interval=300, hop_size=10, max_sil_kept=500)

files = list_inputs(input_dir)
group = None
for index, rel in enumerate(files):
    if group_of(rel) != group:
        mark("done", group)
        group = group_of(rel)
        mark("start", group)
    name = os.path.basename(rel)
    stem = os.path.splitext(name)[0]
    target = os.path.join(output_dir, os.path.dirname(rel))
    os.makedirs(target, exist_ok=True)
    audio = load_audio(os.path.join(input_dir, rel), SR)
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
        wavfile.write(os.path.join(target, f"{stem}_{count:04d}.wav"), SR, (chunk * 32767).astype(np.int16))
    print(f"{name}: {count} 段", flush=True)
    print(f"progress {(index + 1) / len(files):.4f}", flush=True)
mark("done", group)
