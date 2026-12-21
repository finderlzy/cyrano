# 在 Kaggle 笔记本里起 Cyrano 计算端。
# Kaggle 里没有 Docker，所以不跑容器：直接从 Docker Hub 取计算镜像的各层，
# 只解出计算端要用的 /opt/cyrano（程序、三份环境）和 node，放到同样的路径下直接跑；
# 再用 cloudflared 开一条只往外连的隧道，给出一个 https 地址。
# 计算端起来时自动生成一个随机口令，隧道地址后面接 # 和口令，整串粘到 Cyrano 设置页的“计算端地址”里。
#
# 用法（笔记本单元里）：
#   import cyrano_kaggle as ck
#   ck.machine()            # 看显卡、磁盘、内存
#   ck.pull()               # 取镜像、解包，打印用时和占用
#   ck.start_agent()        # 起计算端（只听本机 127.0.0.1:3300），自动生成口令
#   ck.start_tunnel()       # 开隧道，打印“地址#口令”这一整串
#   ck.watch()              # 一直打印计算端日志，让会话保持活动
#
# 模型另有一本"准备模型"笔记本：只跑 ck.pull() 和 ck.prepare_models()，把模型下到 /kaggle/working，
# 跑完存成输出；计算端笔记本用 Add Input 挂上它的输出后，start_agent 会自动找到并直接用，不再下载。
# 本机自测（不连 Docker Hub）：python cyrano_kaggle.py pull-oci <docker save 出的目录> <解到哪>
import gzip
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

IMAGE = os.environ.get('CYRANO_IMAGE', 'finderlzy/cyrano-compute:0.2.2')
ROOT = os.environ.get('CYRANO_ROOT', '/')
WORK = '/tmp/cyrano/work'
CACHE = '/tmp/cyrano/cache'
# "准备模型"笔记本把模型下到这里；输出存下来后，计算端笔记本挂上它，就是只读的预置缓存。
PREPARE_CACHE = '/kaggle/working/cyrano-cache'
# 标志文件：模型全部下好才写，有它的目录才算准备好的模型。
MODELS_READY = 'cyrano-models.ready'
PORT = 3300
LOGS = '/tmp/cyrano/logs'
# 这次计算端的口令，start_agent 生成，start_tunnel 拼进地址。不写日志、不写文件。
TOKEN = None

# 镜像里只要这两样：计算端程序和环境都在 /opt/cyrano 下；node 挪到 /opt/cyrano/bin，不碰 Kaggle 自己的。
KEEP = 'opt/cyrano/'
NODE = 'usr/local/bin/node'
NODE_TO = 'opt/cyrano/bin/node'

ACCEPT = ','.join([
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
])


def run(cmd):
    print('$', cmd)
    print(subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout)


def machine():
    """显卡（要选 T4，P100 跑不了 CUDA 12.8 的 PyTorch）、驱动、磁盘、内存、CPU。"""
    run('nvidia-smi --query-gpu=name,memory.total,driver_version,compute_cap --format=csv')
    run('df -h / /tmp /kaggle/working 2>/dev/null')
    run('free -g')
    run('nproc')
    run('ldd --version | head -1')


# ---------- 取镜像 ----------

class Registry:
    """Docker Hub 的匿名拉取。"""

    def __init__(self, image):
        name, _, tag = image.partition(':')
        self.repo = name if '/' in name else f'library/{name}'
        self.tag = tag or 'latest'
        self._refresh_token()

    def _refresh_token(self):
        url = f'https://auth.docker.io/token?service=registry.docker.io&scope=repository:{self.repo}:pull'
        self.token = json.load(urllib.request.urlopen(url, timeout=60))['token']

    def _request(self, path, accept=None):
        headers = {'Authorization': f'Bearer {self.token}'}
        if accept:
            headers['Accept'] = accept
        request = urllib.request.Request(f'https://registry-1.docker.io/v2/{self.repo}/{path}', headers=headers)
        return urllib.request.urlopen(request, timeout=120)

    def _open(self, path, accept=None):
        # 匿名 token 约 5 分钟过期，拉得久了会 401：换一个新 token 重试一次。
        try:
            return self._request(path, accept)
        except urllib.error.HTTPError as error:
            if error.code != 401:
                raise
            error.close()
        self._refresh_token()
        return self._request(path, accept)

    def layers(self):
        manifest = json.load(self._open(f'manifests/{self.tag}', ACCEPT))
        if 'manifests' in manifest:
            amd64 = [m for m in manifest['manifests'] if m.get('platform', {}).get('architecture') == 'amd64'
                     and m.get('platform', {}).get('os') == 'linux']
            manifest = json.load(self._open(f"manifests/{amd64[0]['digest']}", ACCEPT))
        return [(layer['digest'], layer['size']) for layer in manifest['layers']]

    def blob(self, digest):
        return self._open(f'blobs/{digest}')


class OciDir:
    """docker save 出的目录（本机自测用）。"""

    def __init__(self, path):
        self.path = path

    def layers(self):
        manifest = json.load(open(os.path.join(self.path, 'manifest.json')))[0]
        out = []
        for layer in manifest['Layers']:
            file = os.path.join(self.path, layer)
            out.append((file, os.path.getsize(file)))
        return out

    def blob(self, file):
        return open(file, 'rb')


def _target(name):
    """镜像里的路径要不要、放到哪；不要的返回 None。"""
    name = name.lstrip('./')
    if name == NODE:
        return NODE_TO
    if name.startswith(KEEP) or name + '/' == KEEP:
        return name
    return None


def _remove(path):
    if os.path.islink(path) or os.path.isfile(path):
        os.remove(path)
    elif os.path.isdir(path):
        shutil.rmtree(path)


def _layer(stream, root):
    """解一层：只取要的路径；按白名单文件删掉下层的东西。返回解出的字节数。"""
    # 层可能是 gzip 压缩的，也可能没压缩：看开头两个字节。
    head = stream.read(2)
    raw = _Prefixed(head, stream)
    source = gzip.GzipFile(fileobj=raw) if head == b'\x1f\x8b' else raw
    written = 0
    created = set()
    opaque = []
    with tarfile.open(fileobj=source, mode='r|') as tar:
        for member in tar:
            base = os.path.basename(member.name)
            parent = os.path.dirname(member.name)
            if base == '.wh..wh..opq':
                target = _target(parent)
                if target:
                    opaque.append(os.path.join(root, target))
                continue
            if base.startswith('.wh.'):
                target = _target(os.path.join(parent, base[4:]))
                if target:
                    _remove(os.path.join(root, target))
                continue
            target = _target(member.name)
            if not target:
                continue
            member.name = target
            if member.islnk():
                link = _target(member.linkname)
                if not link:
                    continue
                member.linkname = link
            path = os.path.join(root, target)
            if not member.isdir() and (os.path.lexists(path)):
                _remove(path)
            try:
                tar.extract(member, root, filter='fully_trusted')
            except TypeError:
                tar.extract(member, root)
            created.add(path)
            written += member.size
    # 不透明目录：清掉下层留下的、这一层没有的东西。
    for directory in opaque:
        for current, dirs, files in os.walk(directory, topdown=False):
            for name in files + dirs:
                path = os.path.join(current, name)
                if path not in created and not any(c.startswith(path + '/') for c in created):
                    _remove(path)
    return written


class _Prefixed:
    """把已读掉的开头几个字节接回流前面。"""

    def __init__(self, head, stream):
        self.head = head
        self.stream = stream

    def read(self, size=-1):
        if self.head:
            if size < 0:
                data, self.head = self.head + self.stream.read(), b''
                return data
            data, self.head = self.head[:size], self.head[size:]
            if len(data) < size:
                data += self.stream.read(size - len(data))
            return data
        return self.stream.read(size)


def pull(image=IMAGE, root=ROOT, source=None):
    source = source or Registry(image)
    layers = source.layers()
    total = sum(size for _, size in layers)
    print(f'{image}：{len(layers)} 层，压缩后共 {total / 1e9:.2f} GB')
    start = time.time()
    done = 0
    written = 0
    for index, (digest, size) in enumerate(layers, 1):
        t = time.time()
        with source.blob(digest) as stream:
            written += _layer(stream, root)
        done += size
        spent = time.time() - t
        print(f'  第 {index}/{len(layers)} 层 {size / 1e6:8.1f} MB  {spent:6.1f} 秒  '
              f'{size / 1e6 / max(spent, 0.01):6.1f} MB/s  累计 {done / total:5.1%}', flush=True)
    print(f'取完：{time.time() - start:.0f} 秒；解出 {written / 1e9:.2f} GB')
    run(f'du -sh {os.path.join(root, "opt/cyrano")}')
    run(f'df -h {root}')


# ---------- 起计算端和隧道 ----------

def find_seed(input_dir='/kaggle/input'):
    """挂进来的"准备模型"输出：找到标志文件，返回它所在的目录；没有就返回 None。"""
    base = input_dir.rstrip(os.sep)
    for current, dirs, files in os.walk(base):
        if MODELS_READY in files:
            return current
        if current[len(base):].count(os.sep) >= 3:
            dirs[:] = []
    return None


def start_agent(root=ROOT, driver_dir=None, cache=CACHE, use_seed=True):
    global TOKEN
    TOKEN = secrets.token_urlsafe(24)
    os.makedirs(LOGS, exist_ok=True)
    os.makedirs(cache, exist_ok=True)
    home = os.path.join(root, 'opt/cyrano')
    env = dict(
        os.environ,
        CYRANO_COMPUTE_ENVIRONMENTS=f'{home}/environments.json',
        CYRANO_COMPUTE_WORK=WORK,
        CYRANO_COMPUTE_CACHE=cache,
        CYRANO_COMPUTE_HOST='127.0.0.1',
        CYRANO_COMPUTE_PORT=str(PORT),
        CYRANO_COMPUTE_TOKEN=TOKEN,
        NVIDIA_DRIVER_CAPABILITIES='compute,utility',
        LANG='C.UTF-8',
    )
    # 计算端会自己找显卡驱动；找不到时按环境页的提示把驱动目录填进 driver_dir。
    if driver_dir:
        env['CYRANO_COMPUTE_DRIVER_DIR'] = driver_dir
    # Kaggle 自己的 Python 相关变量不能漏进环境里的 Python。
    for key in ['PYTHONPATH', 'PYTHONHOME', 'PYTHONUSERBASE', 'CONDA_PREFIX', 'MPLBACKEND']:
        env.pop(key, None)
    # 预置缓存只认挂进来的准备好的模型；环境里残留的变量不算。准备模型时（use_seed=False）不用预置缓存。
    env.pop('CYRANO_COMPUTE_CACHE_SEED', None)
    if use_seed:
        seed = find_seed()
        if seed:
            env['CYRANO_COMPUTE_CACHE_SEED'] = seed
            print('用上次存下的模型，不用重新下载：', seed)
    log = open(f'{LOGS}/agent.log', 'ab')
    process = subprocess.Popen([f'{home}/bin/node', f'{home}/agent.mjs'], env=env, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        time.sleep(1)
        if process.poll() is not None:
            break
        try:
            request = urllib.request.Request(f'http://127.0.0.1:{PORT}/health', headers={'Authorization': f'Bearer {TOKEN}'})
            health = json.load(urllib.request.urlopen(request, timeout=5))
            print(json.dumps(health, ensure_ascii=False, indent=2))
            return process
        except Exception:
            pass
    run(f'tail -50 {LOGS}/agent.log')
    raise RuntimeError('计算端没起来，见上面的日志')


def _api(path, body=None, timeout=60):
    """计算端的本机接口：不给 body 就 GET，给了就 POST JSON。"""
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        f'http://127.0.0.1:{PORT}{path}',
        data=data,
        headers={'Authorization': f'Bearer {TOKEN}', **({'Content-Type': 'application/json'} if data else {})},
    )
    return json.load(urllib.request.urlopen(request, timeout=timeout))


def prepare_models(cache=PREPARE_CACHE):
    """准备模型：把全部模型下到 cache（/kaggle/working 下），下完写标志文件、停掉计算端。
    笔记本正常跑完，这个目录才会存成输出，供计算端笔记本挂载使用。"""
    marker = os.path.join(cache, MODELS_READY)
    if os.path.exists(marker):
        os.remove(marker)
    agent = start_agent(cache=cache, use_seed=False)
    try:
        models = _api('/models')['models']
        todo = [m for m in models if not all(f['present'] for f in m['files'])]
        need = sum(f['size'] for m in todo for f in m['files'] if not f['present'])
        print(f'全部模型 {len(models)} 个，还要下载 {len(todo)} 个，共 {need / 1e9:.2f} GB')
        job = _api('/models/ensure', {'refs': [m['ref'] for m in models]})['id']
        since = 0
        shown = None
        while True:
            snap = _api(f'/models/jobs/{job}?since={since}&wait=25', timeout=60)
            for line in snap['lines']:
                print(line, flush=True)
            since = snap['next']
            if snap['progress'] != shown:
                shown = snap['progress']
                print(f'总进度 {shown:.0%}', flush=True)
            if snap['status'] != 'running':
                break
        if snap['status'] == 'failed':
            raise RuntimeError(f"模型没下完，没有写标志文件：{snap.get('error')}")
        with open(marker, 'w') as f:
            f.write(time.strftime('%Y-%m-%d %H:%M:%S') + '\n')
        print('模型已全部准备好，标志文件已写：', marker)
        run(f'du -sh {cache}')
    finally:
        agent.terminate()
        try:
            agent.wait(60)
        except subprocess.TimeoutExpired:
            agent.kill()


def start_tunnel():
    if not TOKEN:
        raise RuntimeError('先运行 start_agent()，它会生成口令')
    os.makedirs(LOGS, exist_ok=True)
    binary = '/tmp/cyrano/cloudflared'
    if not os.path.exists(binary):
        url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64'
        urllib.request.urlretrieve(url, binary)
        os.chmod(binary, 0o755)
    log_path = f'{LOGS}/tunnel.log'
    log = open(log_path, 'ab')
    process = subprocess.Popen([binary, 'tunnel', '--no-autoupdate', '--url', f'http://127.0.0.1:{PORT}'],
                               stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        time.sleep(1)
        found = re.findall(r'https://[a-z0-9-]+\.trycloudflare\.com', open(log_path, errors='ignore').read())
        if found:
            print('计算端地址（整串复制，包括 # 和后面的口令）：')
            print(f'{found[-1]}#{TOKEN}')
            print('把它粘贴到 Cyrano 的设置页，“计算端地址”处。')
            print('注意：用完后在 Kaggle 上停掉这次运行；不要把这串地址发给别人，拿到它的人能在这台机器上运行程序。')
            return process
    run(f'tail -30 {log_path}')
    raise RuntimeError('隧道没开起来，见上面的日志')


def watch(seconds=11 * 3600):
    """一直打印新的计算端日志，单元格保持运行，会话就不算闲着。"""
    path = f'{LOGS}/agent.log'
    offset = os.path.getsize(path) if os.path.exists(path) else 0
    end = time.time() + seconds
    while time.time() < end:
        time.sleep(15)
        with open(path, 'rb') as f:
            f.seek(offset)
            data = f.read()
            offset += len(data)
        if data:
            print(data.decode(errors='replace'), end='', flush=True)
        else:
            print(time.strftime('%H:%M:%S'), '在线', flush=True)


if __name__ == '__main__':
    if sys.argv[1:2] == ['pull-oci']:
        pull('本机镜像', sys.argv[3], OciDir(sys.argv[2]))
    else:
        print(__doc__ or '见文件开头的用法')
