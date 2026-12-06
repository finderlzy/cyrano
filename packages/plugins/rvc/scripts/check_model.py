# 检查一个外部 RVC 权重能不能用：只读张量（weights_only），不执行文件里的任何代码。
# 只接受带音高引导的 v2 模型，报出采样率由宿主判断是不是 40 kHz；读不出来就报错退出。
# 不能叫 inspect.py：脚本所在目录排在模块搜索路径最前，会盖住标准库的 inspect。
# 用法：python check_model.py <权重 .pth>
import json
import sys

import torch


def main(path):
    checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    if not isinstance(checkpoint, dict):
        raise ValueError("checkpoint must be a mapping")
    config = checkpoint.get("config")
    version = checkpoint.get("version")
    if not isinstance(config, (list, tuple)) or not config:
        raise ValueError("model configuration is missing")
    if not isinstance(version, str) or not version.startswith("v2"):
        raise ValueError("only v2 models are supported")
    if checkpoint.get("f0", 1) != 1:
        raise ValueError("only models with pitch guidance are supported")
    if not isinstance(checkpoint.get("weight"), dict) or "emb_g.weight" not in checkpoint["weight"]:
        raise ValueError("model weights are missing")
    sample_rate = int(config[-1])
    print(json.dumps({"ok": True, "result": {"sampleRate": sample_rate, "version": 2}}))


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}))
        raise
