"""识别一对权重的版本。在 GSV 运行环境里、以 GSV 目录为工作目录运行。

参数：语言模型（GPT）权重路径、声学模型（SoVITS）权重路径。
输出：最后一行是 JSON。
  成功 {"ok": true, "version": "v2Pro"}
  失败 {"ok": false, "code": "invalid_weights" | "weights_version_mismatch", ...}

声学模型的版本用 GSV 自己的识别函数，与推理服务切换模型时的判断一致。
语言模型的权重里没有版本号，只能按音素表大小分出第一代（512）和第二代（732）；
v2 以后的各版本都用第二代的语言模型。
"""
import json
import sys


def answer(body):
    print(json.dumps(body, ensure_ascii=False))
    sys.exit(0)


def invalid(path, message, error):
    answer({"ok": False, "code": "invalid_weights", "message": message, "path": path, "reason": str(error)})


gpt_path, sovits_path = sys.argv[1], sys.argv[2]

import torch
from process_ckpt import get_sovits_version_from_path_fast, load_sovits_new

try:
    _, sovits_version, _ = get_sovits_version_from_path_fast(sovits_path)
    data = load_sovits_new(sovits_path)
    assert isinstance(data, dict) and "weight" in data and "config" in data, "缺少权重或配置"
    assert any(key.startswith("enc_p.") for key in data["weight"]), "不是声学模型的权重"
except Exception as error:
    invalid(sovits_path, "声学模型权重无法识别", error)

try:
    data = torch.load(gpt_path, map_location="cpu", weights_only=False)
    assert isinstance(data, dict) and "weight" in data and "config" in data, "缺少权重或配置"
    assert any(key.startswith("model.") for key in data["weight"]), "不是语言模型的权重"
    vocab = data["config"]["model"]["phoneme_vocab_size"]
except Exception as error:
    invalid(gpt_path, "语言模型权重无法识别", error)

gpt_family = "v1" if vocab == 512 else "v2"
sovits_family = "v1" if sovits_version == "v1" else "v2"
if gpt_family != sovits_family:
    answer(
        {
            "ok": False,
            "code": "weights_version_mismatch",
            "message": f"语言模型是第{gpt_family[1]}代，声学模型是 {sovits_version}，两者不配套",
            "gpt": gpt_family,
            "sovits": sovits_version,
        }
    )

answer({"ok": True, "version": sovits_version})
