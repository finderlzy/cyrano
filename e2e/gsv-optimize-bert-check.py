"""核对 gsv-optimize 补丁 f：截层后的 BERT 特征与原版逐元素一致。

由 e2e/gsv-optimize-real.ts 用 docker exec 在计算容器的 GSV 环境里跑，不起推理服务。
用补丁文件里真正的 _ensure_bert 载入截层模型，和原版的做法（完整 MLM 模型取 hidden_states[-3:-2]）逐元素比较。
分别在 CPU 单精度和显卡半精度上比，最后一行打印 JSON 结果。

用法：python gsv-optimize-bert-check.py <sitecustomize.py 的路径> <BERT 目录>
"""

import importlib.util
import json
import os
import sys
import types

patch_path, bert_path = sys.argv[1], sys.argv[2]

import torch
import transformers
from transformers import AutoModelForMaskedLM, AutoTokenizer

# 只导入补丁文件里的函数，不让它装导入钩子打补丁
os.environ.pop("CYRANO_GSV_OPTIMIZE", None)
spec = importlib.util.spec_from_file_location("cyrano_patch", patch_path)
patch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patch)

texts = [
    "你好，这是一次真实的合成测试。",
    "今天天气很好，我们一起去公园散步吧！",
    "语音合成的显存占用，取决于模型的数量和精度。",
]
tokenizer = AutoTokenizer.from_pretrained(bert_path)


def original_feature(model, device, text):
    # 与 GSV 原版 get_bert_feature 一致：完整模型，取倒数第三层的输出
    with torch.no_grad():
        inputs = tokenizer(text, return_tensors="pt")
        for key in inputs:
            inputs[key] = inputs[key].to(device)
        res = model(**inputs, output_hidden_states=True)
        res = torch.cat(res["hidden_states"][-3:-2], -1)[0].cpu()[1:-1]
    return res


def patched_feature(model, device, text):
    with torch.no_grad():
        inputs = tokenizer(text, return_tensors="pt")
        for key in inputs:
            inputs[key] = inputs[key].to(device)
        res = model(**inputs)
        res = torch.cat([res.last_hidden_state], -1)[0].cpu()[1:-1]
    return res


def run(device, half):
    # 补丁用的假 TTS 对象：只带 _ensure_bert 要的几个字段
    tts = types.SimpleNamespace(
        bert_model=None,
        text_preprocessor=None,
        configs=types.SimpleNamespace(device=device, is_half=half),
    )
    tts.__dict__["_cyrano_bert_path"] = bert_path
    truncated = patch._ensure_bert(tts)
    layers_after = len(truncated.encoder.layer)
    flagged = bool(getattr(truncated, "_cyrano_truncated", False))
    mine = [patched_feature(truncated, device, t) for t in texts]
    del truncated, tts
    torch.cuda.empty_cache()

    full = AutoModelForMaskedLM.from_pretrained(bert_path).eval().to(device)
    layers_full = len(full.bert.encoder.layer)
    if half:
        full = full.half()
    theirs = [original_feature(full, device, t) for t in texts]
    equal = [bool(torch.equal(a, b)) for a, b in zip(mine, theirs)]
    maxdiff = max(float((a.float() - b.float()).abs().max()) for a, b in zip(mine, theirs))
    del full
    torch.cuda.empty_cache()
    return {
        "device": device,
        "half": half,
        "layers_full": layers_full,
        "layers_after": layers_after,
        "truncated_flag": flagged,
        "equal": equal,
        "max_abs_diff": maxdiff,
    }


results = [run("cpu", False)]
if torch.cuda.is_available():
    results.append(run("cuda", True))
print(json.dumps({"transformers": transformers.__version__, "torch": torch.__version__, "results": results}))
