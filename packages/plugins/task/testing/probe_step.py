"""探针任务的一步：只在测试里用。

按参数睡一段时间，期间逐行报告进度（"progress 0.25"）；
--fail 时以非零退出；--gpu 时先在显卡上占一块显存，用来验证显卡互斥。
"""
import argparse
import os
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument("--seconds", type=float, default=1.0)
parser.add_argument("--fail", action="store_true")
parser.add_argument("--gpu", action="store_true")
parser.add_argument("--label", default="")
args = parser.parse_args()

holder = None
if args.gpu:
    import torch

    # 占 256 MB 显存，进程在显卡的进程列表里才看得到。
    holder = torch.empty(64 * 1024 * 1024, dtype=torch.float32, device="cuda")
    torch.cuda.synchronize()
    print(f"gpu ready pid={os.getpid()} label={args.label}", flush=True)

print(f"probe start pid={os.getpid()} label={args.label}", flush=True)
ticks = max(1, int(args.seconds / 0.1))
for i in range(ticks):
    time.sleep(args.seconds / ticks)
    print(f"progress {(i + 1) / ticks:.3f}", flush=True)
    # 每一刻再写一行日志，实时滚动的测试靠它把日志撑到超过一屏。
    print(f"tick {i + 1}/{ticks}", flush=True)

if args.fail:
    print("probe failing on purpose", file=sys.stderr, flush=True)
    sys.exit(3)
print("probe done", flush=True)
