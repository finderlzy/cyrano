"""检查一份环境里有什么、没有什么。经计算端在要检查的那份环境里运行，查的是计算容器里真实的样子。

参数：检查项（JSON 文件）、环境根目录。检查项形如
  {"modules": [...], "forbiddenModules": [...], "forbiddenPaths": [...], "forbiddenFiles": [...], "requires": [...]}
Python 环境就是运行本脚本的这一份：sys.prefix 是环境自己那层，sys.base_prefix 是共用的基础环境。
同目录的 layer_check.py 要一起传上来，用它查环境自己那层有没有盖住基础环境的包。
输出：最后一行是 JSON，{"ok": bool, "problems": [...], "found": {...}}。
"""
import importlib.util
import json
import os
import sys

from layer_check import shadowed

with open(sys.argv[1], "r", encoding="utf-8") as f:
    spec = json.load(f)

root = sys.argv[2]
problems = []
found = {"root": root, "prefix": sys.prefix, "base": sys.base_prefix, "modules": {}, "paths": [], "files": []}

for name in spec.get("modules", []):
    ok = importlib.util.find_spec(name) is not None
    found["modules"][name] = ok
    if not ok:
        problems.append(f"缺少模块：{name}")

for name in spec.get("forbiddenModules", []):
    ok = importlib.util.find_spec(name) is not None
    found["modules"][name] = ok
    if ok:
        problems.append(f"不该有的模块：{name}")

for path in spec.get("requires", []):
    if not os.path.exists(os.path.join(root, path)):
        problems.append(f"缺少：{path}")

for path in spec.get("forbiddenPaths", []):
    if os.path.lexists(os.path.join(root, path)):
        found["paths"].append(path)
        problems.append(f"不该有的代码：{path}")

for name in shadowed():
    problems.append(f"盖住了基础环境的包：{name}")

# 清洗用的模型按名字在环境根目录、环境自己那层和基础环境里整个找一遍，免得换了位置漏掉。
names = set(spec.get("forbiddenFiles", []))
bases = [root, sys.prefix] + ([sys.base_prefix] if sys.base_prefix != sys.prefix else [])
for base in bases:
    if not base or not names:
        continue
    for current, dirs, files in os.walk(base, followlinks=False):
        for name in dirs + files:
            if name in names:
                hit = os.path.join(current, name)
                found["files"].append(hit)
                problems.append(f"不该有的模型：{hit}")

print(json.dumps({"ok": not problems, "problems": problems, "found": found}, ensure_ascii=False))
