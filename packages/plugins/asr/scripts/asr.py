"""语音识别：识别目录里每段音频的文本。经计算端在清洗环境里运行，只用环境里已有的依赖。

用法：
  asr.py --input 目录 --output 结果.json --language zh|ja --engine funasr|whisper --model 模型目录 [--vad 目录 --punc 目录] [--segments]
输入目录可以带子目录，子目录里的文件键写成“子目录/文件名”。
结果：JSON 对象，键是文件名，值是识别出的文本；没识别出来的为空字符串。
加 --segments 时值改为分句列表 [{"start": 秒, "end": 秒, "text": 文字}]，供配音生成台词用。
进度：每识别完一段打印一行 “progress 0.xx”。

模型都用本地目录，不像 GSV 自带的识别脚本那样先去下载，所以离线也能用，第一次也不会卡住。
模型目录相对清洗环境的模型目录（环境变量 CYRANO_MODELS）。
"""
import argparse
import json
import os
import traceback
import wave

import torch

parser = argparse.ArgumentParser()
parser.add_argument("--input", required=True)
parser.add_argument("--output", required=True)
parser.add_argument("--language", required=True, choices=["zh", "ja"])
parser.add_argument("--engine", required=True, choices=["funasr", "whisper"])
parser.add_argument("--model", required=True)
parser.add_argument("--vad")
parser.add_argument("--punc")
parser.add_argument("--segments", action="store_true")
args = parser.parse_args()

models = os.environ["CYRANO_MODELS"]
for key in ["model", "vad", "punc"]:
    if getattr(args, key):
        setattr(args, key, os.path.join(models, getattr(args, key)))

for path in [args.model, args.vad, args.punc]:
    if path and not os.path.isdir(path):
        raise SystemExit(f"识别模型不在：{path}")

device = "cuda" if torch.cuda.is_available() else "cpu"


def duration_of(path):
    with wave.open(path, "rb") as wav:
        return wav.getnframes() / wav.getframerate()


# 输入可以按素材分目录（键写成“素材编号/文件名”），清洗时一次识别多份素材用；顶层直接放文件的老用法不变。
files = []
for base, dirs, names in os.walk(args.input):
    dirs[:] = sorted(name for name in dirs if not name.startswith("."))
    for name in sorted(names):
        if name.startswith("."):
            continue
        full = os.path.join(base, name)
        files.append((os.path.relpath(full, args.input).replace(os.sep, "/"), full))
files.sort()

if args.engine == "funasr":
    from funasr import AutoModel

    # 与 GSV 的 funasr_asr.py 用同一套中文模型：识别、断句、标点。
    model = AutoModel(
        model=args.model,
        vad_model=args.vad,
        punc_model=args.punc,
        device=device,
        disable_update=True,
        log_level="ERROR",
    )

    def recognize(path):
        if not args.segments:
            return model.generate(input=path)[0]["text"]
        # 句子的时间由断句模型给出，单位毫秒。
        result = model.generate(input=path, sentence_timestamp=True)[0]
        sentences = result.get("sentence_info") or []
        if sentences:
            return [
                {"start": item["start"] / 1000, "end": item["end"] / 1000, "text": item["text"].strip()}
                for item in sentences
            ]
        # 没有分句信息时整段算一句。
        return [{"start": 0.0, "end": duration_of(path), "text": result["text"].strip()}]

else:
    from faster_whisper import WhisperModel

    model = WhisperModel(args.model, device=device, compute_type="float16" if device == "cuda" else "int8")

    # 与 GSV 的 fasterwhisper_asr.py 相同的识别参数。
    def recognize(path):
        segments, _info = model.transcribe(
            audio=path,
            beam_size=5,
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=700),
            language=args.language,
        )
        if not args.segments:
            return "".join(segment.text for segment in segments)
        return [{"start": segment.start, "end": segment.end, "text": segment.text.strip()} for segment in segments]


texts = {}
for index, (name, path) in enumerate(files):
    try:
        result = recognize(path)
        texts[name] = result if args.segments else result.strip()
    except Exception:
        # 配音只识别一条音轨，失败就让脚本失败，不当成没有台词。
        if args.segments:
            raise
        # 一段识别失败不拖累其他段，文本留空，校对时会提示“文本为空”。
        traceback.print_exc()
        texts[name] = [] if args.segments else ""
    print(f"progress {(index + 1) / max(1, len(files)):.4f}", flush=True)

with open(args.output, "w", encoding="utf-8") as f:
    json.dump(texts, f, ensure_ascii=False)
