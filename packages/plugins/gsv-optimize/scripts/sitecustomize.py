"""GSV 推理优化补丁：在 GSV 推理服务进程里，给 TTS 和 TextPreprocessor 的类方法打补丁。

用法：
    Cyrano 把本文件放进服务临时目录，并把 PYTHONPATH 设为该目录；
    Python 启动时自动导入 sitecustomize，本文件装一个导入钩子，
    等 GSV 的 TTS、TextPreprocessor 模块执行完，再改写其中的类。

环境变量：
    CYRANO_GSV_OPTIMIZE=1             不等于 1 就什么都不做
    CYRANO_GSV_OPTIMIZE_SKIP          排查用：逗号分隔的补丁字母（如 "e,f"），列出的补丁不启用

补丁（对照 GSV 提交 b4570b8）：
    a 换模型先释放旧模型，T2S 权重在 CPU 上转半精度再上显卡
    b 加速引擎就绪后（第一次合成时建好），把普通路线的 T2S 模型搬到 CPU，显存里只留加速引擎那一份
    c HuBERT 平时放 CPU，只在取参考音频语义时上显卡
    d 非 v3 系列、权重路径不含 pretrained 时删掉 enc_q
    e 缓存说话人特征
    f BERT 首次用到才加载，只载基础模型并截到够用的层数

安全兜底：
    TTS.py、TextPreprocessor.py 的指纹对不上，整个模块不打补丁；
    每项补丁单独 try，失败就跳过；
    补丁本身不能让服务起不来，所有日志带 [cyrano-optimize] 前缀，打到 stderr。

本文件在每个 Python 进程启动时都会被导入，所以顶层不导入 torch 等重库，
只装钩子；重库在补丁真正执行时才导入。
"""

import functools
import hashlib
import importlib.abc
import importlib.machinery
import importlib.util
import os
import sys
import threading

_PREFIX = "[cyrano-optimize]"


def _log(msg):
    # 日志统一前缀，打到 stderr 并立即刷出
    try:
        sys.stderr.write("%s %s\n" % (_PREFIX, msg))
        sys.stderr.flush()
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 先让出位置给原本就有的 sitecustomize
# ---------------------------------------------------------------------------
# 我们的目录在 PYTHONPATH 里，排在 site-packages 前面，会遮住环境里原有的 sitecustomize。
# 所以先找到下一个同名模块，换个名字执行一遍，保持原有行为。
# 如果 Python 带了 -I 或 -E，PYTHONPATH 本身不生效，本文件根本不会被导入。
def _chain_next_sitecustomize():
    try:
        here = os.path.dirname(os.path.realpath(__file__))
        others = []
        for entry in sys.path:
            try:
                if os.path.realpath(entry or ".") == here:
                    continue
            except Exception:
                continue
            others.append(entry)
        spec = importlib.machinery.PathFinder.find_spec("sitecustomize", others)
        if spec is None or spec.loader is None:
            return
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    except Exception as exc:  # 原有的出错也不能拖垮我们
        _log("执行原有 sitecustomize 失败，已忽略：%r" % (exc,))


_chain_next_sitecustomize()


# ---------------------------------------------------------------------------
# 开关与配置
# ---------------------------------------------------------------------------
_ENABLED = os.environ.get("CYRANO_GSV_OPTIMIZE") == "1"


# ---------------------------------------------------------------------------
# 指纹：b4570b8 里两个文件的 sha256
# ---------------------------------------------------------------------------
# 取自仓库原始字节（git show b4570b8:路径）。
# 算之前把 CRLF 换成 LF，所以换行符被改过的检出也能对上；仓库里本来就是 LF。
_FINGERPRINTS = {
    "TTS.py": "6a80acef239829a5af42916bb1f38598d9fd3ffc49d939601d3153a1f1484fd0",
    "TextPreprocessor.py": "3628df1ea494ad8d78fe5d4c1266175cb6bb1650c971dbd953fcd3ba87d80548",
}
_fingerprint_cache = {}


def _fingerprint_ok(path):
    path = os.path.realpath(path)
    if path in _fingerprint_cache:
        return _fingerprint_cache[path]
    ok = False
    try:
        with open(path, "rb") as handle:
            data = handle.read().replace(b"\r\n", b"\n")
        digest = hashlib.sha256(data).hexdigest()
        expected = _FINGERPRINTS.get(os.path.basename(path))
        ok = expected is not None and digest == expected
        if not ok:
            _log("指纹对不上，不给 %s 打补丁（实际 %s）" % (os.path.basename(path), digest))
    except Exception as exc:
        _log("读取 %s 算指纹失败，不打补丁：%r" % (path, exc))
    _fingerprint_cache[path] = ok
    return ok


# ---------------------------------------------------------------------------
# 公共小工具
# ---------------------------------------------------------------------------
# 单个推理服务里只有一个 TTS 实例，搬模型、建加速引擎这些操作共用一把锁。
_LOCK = threading.RLock()


def _is_cuda(tts):
    try:
        import torch

        return torch.device(tts.configs.device).type == "cuda"
    except Exception:
        return False


def _free(tts):
    # 与 TTS.empty_cache 相同：回收 Python 对象，再还显存给驱动
    try:
        import gc

        gc.collect()
        if _is_cuda(tts):
            import torch

            torch.cuda.empty_cache()
    except Exception:
        pass


def _skipped_letters():
    # 排查输出差异时用：逐项关掉补丁，看是哪一项造成的
    raw = os.environ.get("CYRANO_GSV_OPTIMIZE_SKIP", "")
    return {item.strip().lower() for item in raw.split(",") if item.strip()}


def _apply(name, func, *args):
    # 每项补丁单独 try，失败只跳过这一项；补丁名的第一个字母就是补丁代号
    if name[:1].lower() in _skipped_letters():
        _log("按环境变量跳过：%s" % name)
        return
    try:
        func(*args)
        _log("已启用：%s" % name)
    except Exception as exc:
        _log("跳过：%s（%r）" % (name, exc))


def _wrap_method(cls, name, make):
    # 用 make(原方法) 得到的新函数替换类上的方法；原方法不存在就报错，由 _apply 兜住
    original = getattr(cls, name)
    replacement = make(original)
    functools.update_wrapper(replacement, original)
    setattr(cls, name, replacement)


# ---------------------------------------------------------------------------
# 补丁 a：换模型先释放旧模型
# ---------------------------------------------------------------------------
# 结论：换 SoVITS 和 T2S 权重时，先把旧模型扔掉再载新的，显存峰值只有一个模型。
# 原因：原版 init_vits_weights 建好新模型才替换，换模型瞬间显存里有两份；
#       init_t2s_weights 用 map_location=显卡 以全精度直接载上显卡，再转半精度。
# 做法：
#   SoVITS：包一层。先释放旧模型再调原方法；原方法抛错时尝试把旧权重载回来，
#           否则 API 报错后服务里就没有模型了。
#           它在显卡上先全精度再转半精度，那一步包不到，保持原样。
#   T2S：整体重写（源码已由指纹锁定为 b4570b8），流程与原方法一致，
#        区别是权重在 CPU 上载入、转成半精度后才搬上显卡，显卡上没有全精度副本。
#        最后用 codebook 算 mute_emb_sim_matrix 与原版相同（codebook 取半精度后的权重）。
# 另外：run() 用 id(self.vits_model) 判断模型是否换过，
#       旧模型先释放后，新模型的 id 可能与旧的相同，所以换模型时把这个记录清掉。
_vits_generation = [0]  # 每换一次 SoVITS 模型加一，说话人特征缓存按它失效


def _load_t2s(mod, tts, weights_path):
    import torch
    import torch.nn.functional as F

    print("Loading Text2Semantic weights from %s" % weights_path)
    tts.configs.t2s_weights_path = weights_path
    tts.configs.save_configs()
    tts.configs.hz = 50
    dict_s1 = torch.load(weights_path, map_location="cpu", weights_only=False)
    config = dict_s1["config"]
    tts.configs.max_sec = config["data"]["max_sec"]
    t2s_model = mod.Text2SemanticLightningModule(config, "****", is_train=False)
    t2s_model.load_state_dict(dict_s1["weight"])
    del dict_s1
    t2s_model = t2s_model.eval()
    use_cuda = str(tts.configs.device) != "cpu"
    if tts.configs.is_half and use_cuda:
        t2s_model = t2s_model.half()  # 先在 CPU 上转半精度
    t2s_model = t2s_model.to(tts.configs.device)
    tts.t2s_model = t2s_model

    codebook = t2s_model.model.ar_audio_embedding.weight.clone()
    mute_emb = codebook[tts.configs.mute_tokens[tts.configs.version]].unsqueeze(0)
    sim_matrix = F.cosine_similarity(mute_emb.float(), codebook.float(), dim=-1)
    tts.configs.mute_emb_sim_matrix = sim_matrix


def _patch_release_old_models(mod, TTS):
    def make_t2s(original):
        def init_t2s_weights(self, weights_path):
            old_path = self.configs.t2s_weights_path
            had_old = self.t2s_model is not None
            with _LOCK:
                # 先扔旧模型，再关加速引擎（引擎关闭时不会再把模型搬回显卡）
                self.__dict__["_cyrano_t2s_off"] = False
                self.t2s_model = None
                if self.streaming_accel is not None:
                    self.streaming_accel.close()
                    self.streaming_accel = None
                if self.t2s_accel is not None:
                    self.t2s_accel.close()
                    self.t2s_accel = None
                _free(self)
                try:
                    _load_t2s(mod, self, weights_path)
                except Exception:
                    # 载入失败：把旧权重载回来，别让服务里没有模型
                    if had_old and old_path and old_path != weights_path:
                        try:
                            _log("T2S 权重载入失败，恢复旧权重 %s" % old_path)
                            _load_t2s(mod, self, old_path)
                        except Exception as exc:
                            _log("恢复旧 T2S 权重也失败：%r" % (exc,))
                    raise

        return init_t2s_weights

    def make_vits(original):
        def init_vits_weights(self, weights_path):
            old_path = self.configs.vits_weights_path
            had_old = self.vits_model is not None
            with _LOCK:
                self.vits_model = None
                self.__dict__["_streaming_ref_model"] = None
                _vits_generation[0] += 1
                _free(self)
                try:
                    return original(self, weights_path)
                except Exception:
                    if had_old and old_path and old_path != weights_path:
                        try:
                            _log("SoVITS 权重载入失败，恢复旧权重 %s" % old_path)
                            original(self, old_path)
                        except Exception as exc:
                            _log("恢复旧 SoVITS 权重也失败：%r" % (exc,))
                    raise

        return init_vits_weights

    _wrap_method(TTS, "init_t2s_weights", make_t2s)
    _wrap_method(TTS, "init_vits_weights", make_vits)


# ---------------------------------------------------------------------------
# 补丁 b：GPT 只在显存里留一份
# ---------------------------------------------------------------------------
# 结论：加速引擎准备好之后，把普通路线用的 self.t2s_model 搬到 CPU；
#       要走普通路线时再搬回来。
# 原因：非流式合成走加速引擎，它自己从权重文件另载一份解码器，
#       原来的 t2s_model 闲置在显卡上白占显存。
# 不变式：t2s_model 在 CPU 上，当且仅当 t2s_accel 存在且最近一次 prepare 返回 True。
# 切入点：
#   1. 把 TTS.t2s_accel 改成属性。run() 里新建、关闭、置空引擎都经过它：
#      赋非空值时包一层该引擎的 prepare，prepare 成功就搬走，失败就搬回；
#      赋空值（引擎被关）就搬回。这样不用动 run() 里的任何判断，
#      引擎不可用、批大小变化重建、set_device、enable_half_precision 关引擎都自然覆盖。
#   2. 包 run()：普通流式（streaming_mode 且不是 gpt_streaming）不走加速引擎，
#      开始前先搬回；结束时若引擎仍就绪，再搬走。
#      gpt_streaming 用的是另一个 streaming_accel，不碰 t2s_model，不用搬回。
#   3. 出错重载：run() 的 except 里 del 模型再 init_t2s_weights，
#      补丁 a 的 init_t2s_weights 会复位标记，下一次合成重建加速引擎后再次搬走。
# 注意 enable_half_precision / set_device 都是先关引擎（触发搬回）再对 t2s_model 调 .half()/.to()，
# 所以它们看到的总是在显卡上的模型。
def _t2s_offload(tts):
    with _LOCK:
        model = tts.t2s_model
        if model is None or tts.__dict__.get("_cyrano_t2s_off") or not _is_cuda(tts):
            return
        model.to("cpu")
        tts.__dict__["_cyrano_t2s_off"] = True
        _free(tts)


def _t2s_onload(tts):
    with _LOCK:
        if not tts.__dict__.get("_cyrano_t2s_off"):
            return
        tts.__dict__["_cyrano_t2s_off"] = False
        model = tts.__dict__.get("t2s_model")
        if model is not None:
            model.to(tts.configs.device)


def _wrap_accel_prepare(tts, accel):
    if getattr(accel, "_cyrano_wrapped", False):
        return
    original = accel.prepare

    def prepare(*args, **kwargs):
        ok = original(*args, **kwargs)
        try:
            tts.__dict__["_cyrano_accel_ready"] = bool(ok)
            if ok:
                _t2s_offload(tts)
            else:
                _t2s_onload(tts)
        except Exception as exc:
            _log("搬动 T2S 模型失败：%r" % (exc,))
        return ok

    accel.prepare = prepare
    accel._cyrano_wrapped = True


def _patch_single_gpt(mod, TTS):
    def get_accel(self):
        return self.__dict__.get("_cyrano_t2s_accel")

    def set_accel(self, value):
        self.__dict__["_cyrano_t2s_accel"] = value
        if value is None:
            self.__dict__["_cyrano_accel_ready"] = False
            _t2s_onload(self)
        else:
            _wrap_accel_prepare(self, value)

    TTS.t2s_accel = property(get_accel, set_accel)

    def make_run(original):
        def run(self, inputs):
            try:
                if inputs.get("streaming_mode", False) and not inputs.get("gpt_streaming", False):
                    _t2s_onload(self)
            except Exception as exc:
                _log("搬回 T2S 模型失败：%r" % (exc,))
            try:
                yield from original(self, inputs)
            finally:
                try:
                    if self.__dict__.get("_cyrano_accel_ready") and self.t2s_accel is not None:
                        _t2s_offload(self)
                except Exception as exc:
                    _log("搬走 T2S 模型失败：%r" % (exc,))

        return run

    _wrap_method(TTS, "run", make_run)


# ---------------------------------------------------------------------------
# 补丁 c：HuBERT 平时放 CPU
# ---------------------------------------------------------------------------
# 结论：初始化后 HuBERT 留在 CPU，只在 _set_prompt_semantic 里搬上显卡，用完搬回并清缓存。
# 原因：它只在换参考音频时用一次，却常驻显卡。
# 做法：
#   init_cnhuhbert_weights 重写：在 CPU 上转半精度，不搬上显卡（原版先搬上去再转半精度，
#       启动时多一次全精度占用）。CPU 设备时保持原方法。
#   _set_prompt_semantic 包一层：进来搬上显卡并保持半精度设置，出去搬回 CPU。
#   set_device / enable_half_precision 包一层：原方法会把它搬上显卡，结束时再搬回 CPU。
def _hubert_to_cpu(tts):
    model = tts.cnhuhbert_model
    if model is not None and _is_cuda(tts):
        model.to("cpu")
        _free(tts)


def _patch_hubert_on_cpu(mod, TTS):
    def make_init(original):
        def init_cnhuhbert_weights(self, base_path):
            if not _is_cuda(self):
                return original(self, base_path)
            print("Loading CNHuBERT weights from %s" % base_path)
            model = mod.CNHubert(base_path).eval()
            if self.configs.is_half:
                model = model.half()
            self.cnhuhbert_model = model  # 留在 CPU

        return init_cnhuhbert_weights

    def make_semantic(original):
        def _set_prompt_semantic(self, ref_wav_path):
            model = self.cnhuhbert_model
            if model is None or not _is_cuda(self):
                return original(self, ref_wav_path)
            with _LOCK:
                model.to(self.configs.device)
                if self.configs.is_half:
                    model.half()
                try:
                    return original(self, ref_wav_path)
                finally:
                    try:
                        _hubert_to_cpu(self)
                    except Exception as exc:
                        _log("HuBERT 搬回 CPU 失败：%r" % (exc,))

        return _set_prompt_semantic

    def make_after(original):
        def wrapper(self, *args, **kwargs):
            result = original(self, *args, **kwargs)
            try:
                _hubert_to_cpu(self)
            except Exception as exc:
                _log("HuBERT 搬回 CPU 失败：%r" % (exc,))
            return result

        return wrapper

    _wrap_method(TTS, "init_cnhuhbert_weights", make_init)
    _wrap_method(TTS, "_set_prompt_semantic", make_semantic)
    _wrap_method(TTS, "set_device", make_after)
    _wrap_method(TTS, "enable_half_precision", make_after)


# ---------------------------------------------------------------------------
# 补丁 d：删掉 enc_q
# ---------------------------------------------------------------------------
# 结论：非 v3 系列的 SoVITS 模型，权重路径不含 "pretrained" 时，载入后删掉 vits_model.enc_q。
# 原因：enc_q 是训练用的后验编码器，推理不需要，与 inference_webui.py 的做法一致。
#       已核对 module/models.py：SynthesizerTrn 里 enc_q 只在 forward（训练）里用，
#       decode、decode_streaming、extract_latent 都不碰；原版对 v3/v4 系列已经这样删。
#       含 "pretrained" 的是底模，保留以便于微调之类的用途，与原判断一致。
# 做法：包 init_vits_weights，原方法返回后删；v3 系列已被原方法删过，hasattr 为假就跳过。
def _patch_drop_enc_q(mod, TTS):
    def make(original):
        def init_vits_weights(self, weights_path):
            result = original(self, weights_path)
            try:
                model = self.vits_model
                if (
                    isinstance(model, mod.SynthesizerTrn)
                    and "pretrained" not in weights_path
                    and hasattr(model, "enc_q")
                ):
                    del model.enc_q
                    _free(self)
            except Exception as exc:
                _log("删除 enc_q 失败：%r" % (exc,))
            return result

        return init_vits_weights

    _wrap_method(TTS, "init_vits_weights", make)


# ---------------------------------------------------------------------------
# 补丁 e：缓存说话人特征
# ---------------------------------------------------------------------------
# 结论：包装 sv_model.compute_embedding3，按输入张量缓存结果。
# 原因：run() 每个批次都对主参考和辅助参考重算一遍；
#       而 prompt_cache["refer_spec"] 里的音频张量在参考不变时是同一个对象，
#       参考一换（或辅助参考列表变了）就是新张量，缓存自然失效。
# 为什么比"参考路径加模型 id"稳：不用猜 run() 内部何时重载参考；
#       说话人模型 sv_model 只依赖输入音频，与 vits 模型无关，
#       但换 SoVITS 模型时仍清空缓存，稳妥起见。
# 防误命中：缓存里持有张量本身，id 不会被复用；再核对形状、类型和版本号。
#       返回克隆，避免调用方原地改动污染缓存。最多留 8 条。
_SV_CACHE_SIZE = 8


def _patch_sv_cache(mod, TTS):
    def make(original):
        def init_sv_model(self):
            original(self)
            sv = self.sv_model
            if sv is None or getattr(sv, "_cyrano_cached", False):
                return
            raw = sv.compute_embedding3
            cache = []  # [(张量, 形状, 类型, 版本号, 代数, 结果)]，最近用的在末尾
            hits = [0]  # 命中次数，只用来打一行日志，方便确认缓存真的在起作用

            def compute_embedding3(wav):
                try:
                    version = wav._version
                except Exception:  # 推理模式下的张量没有版本号
                    version = 0
                key = (tuple(wav.shape), wav.dtype, version, _vits_generation[0])
                with _LOCK:
                    for index, entry in enumerate(cache):
                        if entry[0] is wav and entry[1:5] == key:
                            cache.append(cache.pop(index))
                            hits[0] += 1
                            if hits[0] == 1:
                                _log("说话人特征缓存：首次命中")
                            return entry[5].clone()
                result = raw(wav)
                with _LOCK:
                    cache.append((wav,) + key + (result.clone(),))
                    del cache[:-_SV_CACHE_SIZE]
                return result

            sv.compute_embedding3 = compute_embedding3
            sv._cyrano_cached = True

        return init_sv_model

    _wrap_method(TTS, "init_sv_model", make)


# ---------------------------------------------------------------------------
# 补丁 f：BERT 按需加载并截层
# ---------------------------------------------------------------------------
# 结论：BERT 首次用到时才加载；只载基础模型（不带 MLM 头），并截到前 N-2 层
#       （24 层的 chinese-roberta-wwm-ext-large 就是前 22 层）。
# 原因：BERT 只在中文文本时用（TextPreprocessor.get_bert_inf），
#       而且 get_bert_feature 只取 hidden_states[-3:-2]，后面的层和 MLM 头都是白占显存。
#
# 为什么结果与原版逐元素一致：
#   transformers 的 BertEncoder 收集 hidden_states 时，
#   第 0 项是嵌入层输出，第 i 项（i≥1）是第 i 层的输出，最后一项是第 N 层输出，共 N+1 项。
#   BERT 是后置层归一化，层输出就是每层的最终输出，最后一层之后没有额外的归一化，
#   所以 last_hidden_state 就是第 N 层输出，即 hidden_states[N]。
#   原版取 hidden_states[-3:-2]，只有一项，下标 -3 即 N+1-3 = N-2，
#   也就是第 N-2 层的输出。把 encoder.layer 截到前 N-2 层后，
#   前 N-2 层的权重、输入和计算都没变，截后模型的 last_hidden_state 就是第 N-2 层的输出，
#   两者是同一个张量。原版里 torch.cat 单个张量、再取 [0].cpu()[1:-1]，我们也照做。
#   同样的权重、精度、设备，所以结果一致。
#
# 做法：
#   TTS.init_bert_weights 包装：只加载 tokenizer，记下路径，bert_model 保持 None。
#   TextPreprocessor 构造时拿到的 bert_model 就是 None；
#   TTS.__init__ 结束后给 text_preprocessor 挂一个加载函数，get_bert_feature 发现没有模型就调它。
#   get_bert_feature 改写：模型带截层标记就取 last_hidden_state；
#   不带标记（比如加载截层模型失败退回完整模型）就走原版逻辑。
#   enable_half_precision / set_device 本来就判断 bert_model is not None，None 时跳过；
#   加载时按当时的 is_half、设备设置，之后它们照常搬动。
#   前提：TextPreprocessor 补丁生效，否则不启用（见 _apply_tts_patches）。
def _ensure_bert(tts):
    with _LOCK:
        if tts.bert_model is not None:
            return tts.bert_model
        path = tts.__dict__.get("_cyrano_bert_path")
        if not path:
            raise RuntimeError("没有记录 BERT 路径")
        from transformers import AutoModel

        model = None
        try:
            print("Loading BERT weights lazily from %s" % path)
            model = AutoModel.from_pretrained(path, add_pooling_layer=False)
            layers = len(model.encoder.layer)
            keep = layers - 2  # hidden_states[-3] 是第 N-2 层的输出
            if keep < 1:
                raise RuntimeError("层数太少，不截层：%d" % layers)
            model.encoder.layer = model.encoder.layer[:keep]
            model.config.num_hidden_layers = keep
            model._cyrano_truncated = True
        except Exception as exc:
            # 截层加载失败：退回与原版相同的完整 MLM 模型
            _log("BERT 截层加载失败，退回完整模型：%r" % (exc,))
            from transformers import AutoModelForMaskedLM

            model = AutoModelForMaskedLM.from_pretrained(path)
        model = model.eval()
        model = model.to(tts.configs.device)
        if tts.configs.is_half and str(tts.configs.device) != "cpu":
            model = model.half()
        tts.bert_model = model
        if getattr(tts, "text_preprocessor", None) is not None:
            tts.text_preprocessor.bert_model = model
        return model


def _patch_lazy_bert(mod, TTS):
    def make_init_bert(original):
        def init_bert_weights(self, base_path):
            print("Loading BERT tokenizer from %s (BERT 模型按需加载)" % base_path)
            self.bert_tokenizer = mod.AutoTokenizer.from_pretrained(base_path)
            self.__dict__["_cyrano_bert_path"] = base_path
            self.bert_model = None

        return init_bert_weights

    def make_init(original):
        def __init__(self, configs):
            original(self, configs)
            self.text_preprocessor._cyrano_bert_loader = lambda: _ensure_bert(self)

        return __init__

    _wrap_method(TTS, "init_bert_weights", make_init_bert)
    _wrap_method(TTS, "__init__", make_init)


def _patch_text_preprocessor(mod):
    TextPreprocessor = mod.TextPreprocessor

    def make(original):
        def get_bert_feature(self, text, word2ph):
            import torch

            model = self.bert_model
            if model is None:
                loader = getattr(self, "_cyrano_bert_loader", None)
                if loader is None:
                    raise RuntimeError("BERT 模型未加载且没有加载函数")
                model = loader()
            if not getattr(model, "_cyrano_truncated", False):
                return original(self, text, word2ph)  # 完整模型，走原版逻辑
            with torch.no_grad():
                inputs = self.tokenizer(text, return_tensors="pt")
                for i in inputs:
                    inputs[i] = inputs[i].to(self.device)
                res = model(**inputs)
                res = torch.cat([res.last_hidden_state], -1)[0].cpu()[1:-1]
            assert len(word2ph) == len(text)
            phone_level_feature = []
            for i in range(len(word2ph)):
                repeat_feature = res[i].repeat(word2ph[i], 1)
                phone_level_feature.append(repeat_feature)
            phone_level_feature = torch.cat(phone_level_feature, dim=0)
            return phone_level_feature.T

        return get_bert_feature

    _wrap_method(TextPreprocessor, "get_bert_feature", make)
    TextPreprocessor._cyrano_patched = True


# ---------------------------------------------------------------------------
# 入口：模块执行完后打补丁
# ---------------------------------------------------------------------------
def _apply_tts_patches(mod):
    TTS = getattr(mod, "TTS", None)
    if TTS is None or getattr(TTS, "_cyrano_patched", False):
        return
    origin = getattr(mod, "__file__", None)
    if not origin:
        return
    # TTS 的补丁（懒加载 BERT）依赖 TextPreprocessor，两个文件的指纹都要对上
    sibling = os.path.join(os.path.dirname(origin), "TextPreprocessor.py")
    if not (_fingerprint_ok(origin) and _fingerprint_ok(sibling)):
        return
    TTS._cyrano_patched = True
    name = mod.__name__
    _log("给 %s 打补丁" % name)

    # 顺序有讲究：后包的在外层。a 先于 d
    _apply("a 换模型先释放旧模型", _patch_release_old_models, mod, TTS)
    _apply("b GPT 只在显存里留一份", _patch_single_gpt, mod, TTS)
    _apply("c HuBERT 平时放 CPU", _patch_hubert_on_cpu, mod, TTS)
    _apply("d 删掉 enc_q", _patch_drop_enc_q, mod, TTS)
    _apply("e 缓存说话人特征", _patch_sv_cache, mod, TTS)
    if getattr(getattr(mod, "TextPreprocessor", None), "_cyrano_patched", False):
        _apply("f BERT 按需加载并截层", _patch_lazy_bert, mod, TTS)
    else:
        _log("跳过：f BERT 按需加载并截层（TextPreprocessor 未打补丁）")


def _apply_text_preprocessor_patches(mod):
    TextPreprocessor = getattr(mod, "TextPreprocessor", None)
    if TextPreprocessor is None or getattr(TextPreprocessor, "_cyrano_patched", False):
        return
    origin = getattr(mod, "__file__", None)
    if not origin or not _fingerprint_ok(origin):
        return
    _apply("f BERT 取层改写（%s）" % mod.__name__, _patch_text_preprocessor, mod)


# 同一份源文件会以两个名字导入：api_v2 用 GPT_SoVITS.TTS_infer_pack.TTS，
# TTS.py 内部（以及包的 __init__）用 TTS_infer_pack.*（GSV 把 GPT_SoVITS 目录加进了 sys.path），
# 它们是两个独立的模块对象，各自有一份类，所以两个名字都要钩。
_TARGETS = {
    "GPT_SoVITS.TTS_infer_pack.TTS": _apply_tts_patches,
    "TTS_infer_pack.TTS": _apply_tts_patches,
    "GPT_SoVITS.TTS_infer_pack.TextPreprocessor": _apply_text_preprocessor_patches,
    "TTS_infer_pack.TextPreprocessor": _apply_text_preprocessor_patches,
}


class _PatchFinder(importlib.abc.MetaPathFinder):
    """找到目标模块的原始 spec，把 loader 的 exec_module 包一层，执行完调用补丁。"""

    def __init__(self):
        self._busy = set()

    def find_spec(self, fullname, path=None, target=None):
        handler = _TARGETS.get(fullname)
        if handler is None or fullname in self._busy:
            return None
        self._busy.add(fullname)
        try:
            spec = None
            for finder in sys.meta_path:
                if finder is self:
                    continue
                find = getattr(finder, "find_spec", None)
                if find is None:
                    continue
                spec = find(fullname, path, target)
                if spec is not None:
                    break
        finally:
            self._busy.discard(fullname)
        if spec is None or spec.loader is None or not hasattr(spec.loader, "exec_module"):
            return spec

        loader = spec.loader
        original_exec = loader.exec_module

        def exec_module(module):
            original_exec(module)
            try:
                handler(module)
            except Exception as exc:  # 补丁失败不能影响服务启动
                _log("给 %s 打补丁出错，已跳过：%r" % (fullname, exc))

        try:
            loader.exec_module = exec_module
        except Exception as exc:
            _log("无法包装 %s 的 loader，不打补丁：%r" % (fullname, exc))
        return spec


def _install():
    if any(isinstance(finder, _PatchFinder) for finder in sys.meta_path):
        return
    sys.meta_path.insert(0, _PatchFinder())
    _log("已安装导入钩子")


if _ENABLED:
    try:
        _install()
    except Exception as exc:
        _log("安装导入钩子失败：%r" % (exc,))
