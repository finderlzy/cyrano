"""把目录里的 FLAC 还原成同名的 16 位 WAV，并删掉 FLAC。
经计算端在清洗环境里运行，只用环境里已有的 soundfile。

宿主为了省上传的流量，把大的 WAV 压成 FLAC 再传；FLAC 是无损的，
还原后的 WAV 与压缩前的采样完全一样，后面的清洗脚本照旧只见到 WAV。

参数：要处理的目录（含子目录）。任何一个文件失败就以非 0 退出。
"""
import os
import sys

import soundfile

root = sys.argv[1]
count = 0
for base, _dirs, names in os.walk(root):
    for name in sorted(names):
        if not name.endswith(".flac"):
            continue
        source = os.path.join(base, name)
        target = os.path.join(base, name[: -len(".flac")] + ".wav")
        data, rate = soundfile.read(source, dtype="int16", always_2d=True)
        soundfile.write(target, data, rate, subtype="PCM_16")
        os.remove(source)
        count += 1
print(f"还原了 {count} 个 WAV", flush=True)
