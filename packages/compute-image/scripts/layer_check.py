"""检查一份环境自己那层有没有盖住基础环境的包。

每份环境是看得到基础环境的虚拟环境：sys.prefix 是环境自己那层，sys.base_prefix 是基础环境。
两边都有同名的包（pip 包按 dist-info 的名字，conda 包按 conda-meta 里的名字），环境里用的就不是基础环境那份，
基础环境的版本对齐也就失效了，所以不许有。

构建镜像时在每份环境里运行：有盖住的就打印出来并以 1 退出，构建失败。
检查计算容器时由 env_check.py 导入 shadowed()，查的是同一件事。
"""
import json
import os
import re
import sys


def _norm(name):
    return re.sub(r"[-_.]+", "_", name).lower()


def _site_packages(prefix):
    lib = os.path.join(prefix, "lib")
    if not os.path.isdir(lib):
        return []
    return [
        os.path.join(lib, entry, "site-packages")
        for entry in sorted(os.listdir(lib))
        if entry.startswith("python") and os.path.isdir(os.path.join(lib, entry, "site-packages"))
    ]


def packages(prefix):
    """一个前缀里的 pip 包名和 conda 包名（conda 的加 conda: 前缀，免得和 pip 的混在一起）。"""
    names = set()
    for site in _site_packages(prefix):
        for entry in os.listdir(site):
            for suffix in (".dist-info", ".egg-info"):
                if entry.endswith(suffix):
                    # 目录名里包名的横线已换成下划线，第一个横线之前就是包名。
                    names.add(_norm(entry[: -len(suffix)].split("-")[0]))
    meta = os.path.join(prefix, "conda-meta")
    if os.path.isdir(meta):
        for entry in os.listdir(meta):
            if entry.endswith(".json"):
                names.add("conda:" + entry[: -len(".json")].rsplit("-", 2)[0])
    return names


def shadowed(prefix=None, base=None):
    """环境自己那层和基础环境都有的包；不是虚拟环境（没有基础环境）时为空。"""
    prefix = prefix or sys.prefix
    base = base or sys.base_prefix
    if os.path.realpath(prefix) == os.path.realpath(base):
        return []
    return sorted(packages(prefix) & packages(base))


if __name__ == "__main__":
    found = shadowed(*sys.argv[1:3])
    print(json.dumps({"prefix": sys.argv[1] if len(sys.argv) > 1 else sys.prefix, "shadowed": found}, ensure_ascii=False))
    sys.exit(1 if found else 0)
