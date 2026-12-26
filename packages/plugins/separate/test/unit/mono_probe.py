"""不装 torch、librosa 也能跑的探针：把 vendor/bsroformer.py 的依赖换成替身，读进一段单声道音频，
看交给模型的是不是两个声道，打印 JSON：交给模型的形状、存下来的人声的形状。

用法：python3 mono_probe.py <bsroformer.py 的路径>
"""
import json
import sys
import types
import importlib.util

import numpy as np

for name in ["librosa", "soundfile", "torch", "torch.nn", "yaml", "tqdm"]:
    sys.modules[name] = types.ModuleType(name)
sys.modules["torch"].nn = sys.modules["torch.nn"]
sys.modules["torch"].float32 = "float32"
sys.modules["torch"].tensor = lambda data, dtype=None: data
sys.modules["tqdm"].tqdm = object
# 单声道 WAV 用 mono=False 读进来是一维数组。
sys.modules["librosa"].load = lambda path, sr, mono: (np.ones(1000, dtype="float32"), sr)
saved = {}
sys.modules["soundfile"].write = lambda path, data, sr: saved.__setitem__("vocal" if "vocals" in path else "other", list(data.shape))

spec = importlib.util.spec_from_file_location("bsroformer", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

loader = object.__new__(module.Roformer_Loader)
loader.config = {
    "audio": {"sample_rate": 44100},
    "model": {},
    "training": {"target_instrument": "vocals", "instruments": ["vocals", "other"]},
}
loader.device = "cpu"
loader.model = types.SimpleNamespace(eval=lambda: None)
seen = {}


def demix(model, mix, device):
    seen["mix"] = list(mix.shape)
    return {"vocals": mix * 0.5}


loader.demix_track = demix
loader.run_folder("/nowhere/a.wav", "/nowhere/vocal", "/nowhere/other", "wav")
print(json.dumps({"mix": seen["mix"], "vocal": saved["vocal"]}))
