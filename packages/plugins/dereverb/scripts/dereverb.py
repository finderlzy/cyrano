"""去混响：用 VR-DeEchoDeReverb 模型去掉人声里的混响和回声。
GSV 官方说明里它额外去除混响，也能处理单声道的混响，适合番剧素材。
经计算端在清洗环境里运行，只用环境里已有的依赖。去混响代码从 GSV 搬来，在同目录的 vendor/ 里。

参数：输入目录、输出目录。处理后以原文件名（.wav）写进输出目录。
进度：每处理完一个文件打印一行 “progress 0.xx”。任何一个文件失败就以非 0 退出。
"""
import os
import re
import shutil
import sys
import tempfile

import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
from vr import AudioPreDeEcho  # noqa: E402

input_dir, output_dir = sys.argv[1], sys.argv[2]

# 模型做进清洗环境，位置由环境变量给出。
WEIGHTS = os.path.join(os.environ["CYRANO_MODELS"], "uvr5")
MODEL = "VR-DeEchoDeReverb"
# 官方界面的“人声提取激进程度”默认值。
AGG = 10

device = "cuda" if torch.cuda.is_available() else "cpu"
model = AudioPreDeEcho(
    agg=AGG,
    model_path=os.path.join(WEIGHTS, MODEL + ".pth"),
    device=device,
    # 一律全精度：半精度数值范围小，更容易算出 NaN，显存多花一倍换稳妥。
    # 不时出现的 NaN 主因是 vendor 里频谱数组没清零，已在 spec_utils.py 修掉。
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
            raise RuntimeError(f"去混响算出了无效数值（NaN），不是素材没有声音：{name}") from error
        raise


files = sorted(name for name in os.listdir(input_dir) if not name.startswith("."))
work = tempfile.mkdtemp(prefix=".dereverb-", dir=output_dir)
try:
    for index, name in enumerate(files):
        shutil.rmtree(work, ignore_errors=True)
        a, b = os.path.join(work, "a"), os.path.join(work, "b")
        os.makedirs(a)
        os.makedirs(b)
        source = os.path.join(input_dir, name)
        process(source, name, lambda: model._path_audio_(source, a, b, "wav"))
        # 去掉混响后的人声文件名以 “vocal_” 开头；两个目录哪个装它随模型而定，都找一遍。
        produced = [os.path.join(d, f) for d in (a, b) for f in os.listdir(d) if f.startswith("vocal_")]
        if not produced:
            raise RuntimeError(f"没有得到去混响后的人声：{name}")
        stem = os.path.splitext(name)[0]
        shutil.move(produced[0], os.path.join(output_dir, stem + ".wav"))
        print(f"progress {(index + 1) / len(files):.4f}", flush=True)
finally:
    shutil.rmtree(work, ignore_errors=True)
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
