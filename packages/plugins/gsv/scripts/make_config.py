"""生成训练配置：读官方模板，按覆盖项改，写到指定位置。在 GSV 环境里、以 GSV 目录为工作目录运行。

参数：模板路径（相对 GSV 目录）、覆盖项（JSON 文件）、输出路径。
模板和输出按扩展名区分格式：.json 是 JSON，其余当 YAML。声学模型的模板是 JSON，语言模型的是 YAML。
覆盖项里值是对象的键按一层合并（例如 train 下只改给出的几项），其余整个替换，与官方界面的改法一致。
"""
import json
import sys

import yaml

template, overrides, output = sys.argv[1], sys.argv[2], sys.argv[3]

with open(template, "r", encoding="utf-8") as f:
    data = json.load(f) if template.endswith(".json") else yaml.load(f, Loader=yaml.FullLoader)
with open(overrides, "r", encoding="utf-8") as f:
    patch = json.load(f)

for key, value in patch.items():
    if isinstance(value, dict):
        data.setdefault(key, {}).update(value)
    else:
        data[key] = value

with open(output, "w", encoding="utf-8") as f:
    if output.endswith(".json"):
        json.dump(data, f, ensure_ascii=False, indent=2)
    else:
        f.write(yaml.dump(data, default_flow_style=False, allow_unicode=True))
