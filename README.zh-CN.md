# Cyrano

[English](README.md) | 简体中文

这是一个基于语音合成和变声技术的视频配音工具，想让大家喜欢的动画角色为自己的视频配音。

> [!WARNING]
> 项目还在开发中，功能和用法可能还会变。

## 能做什么

- **字幕配音**：视频没录声音，导入字幕，用角色的声音逐句合成
- **变声配音**：视频里录了自己的声音，把它变成角色的声音，字幕自动识别出来
- **训练角色的声音**：上传角色的素材，清洗、校对后训练出模型；也可以导入现成的模型
- **导出**：成片、配音音轨和字幕文件

除了视频，也可以只给一段自己念的音频（按变声配音做），或一篇文稿（按字幕配音做）。这两种没有画面，只导出配音音轨和字幕。

> [!CAUTION]
> 请自行解决数据集授权问题，禁止使用非授权数据集进行训练！任何由于使用非授权数据集进行训练造成的问题，需自行承担全部责任和后果！与仓库、仓库维护者无关。

## 部署

整个服务跑在两个 Docker 容器里：服务器容器放页面和你的数据，计算容器用显卡做训练和推理。两个镜像发在 Docker Hub（`finderlzy/cyrano-server`、`finderlzy/cyrano-compute`），准备好机器后拉取就能启动，不用下载代码。

> [!NOTE]
> 本文所有命令的核对日期是 2026 年 12 月 6 日，装工具的命令取自各工具的官方文档。工具更新后命令可能变化；照着跑不通时，以第 1 步末尾列出的官方文档为准。

### 第 1 步：准备机器

**要求**

| 项目 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04、24.04、26.04（x86_64）；或 Windows 10 22H2、Windows 11，在 WSL2 里的 Ubuntu 中运行 |
| 显卡 | NVIDIA 显卡，驱动 570 以上 |
| 容器工具包 | NVIDIA Container Toolkit。默认路线必需；装不上就按第 4 步的备选路线，要另外装 Git、Node 24、pnpm，并 clone 整个仓库 |
| 磁盘 | 至少留出 40 GB：计算容器的镜像下载约 5.7 GB、解开后约 18 GB，服务器容器的镜像约 1 GB，模型全部下完约 8 GB，拉取和构建时还有临时占用 |

用 Ubuntu 的看 1.1，用 Windows 的看 1.2。

#### 1.1 Ubuntu

**显卡驱动**。先看有没有装、版本多少：

```bash
nvidia-smi
```

右上角的 Driver Version 是 570 以上就跳过。没装或版本低，先更新系统并重启：

```bash
sudo apt update && sudo apt upgrade
```

```bash
sudo reboot
```

再自动装合适的驱动，装完重启：

```bash
sudo ubuntu-drivers install
```

```bash
sudo reboot
```

**Docker**。用官方的安装脚本：

```bash
curl -fsSL https://get.docker.com -o get-docker.sh
```

```bash
sudo sh get-docker.sh
```

让当前用户不加 `sudo` 也能用 Docker（`docker` 组等同于管理员权限）：

```bash
sudo usermod -aG docker $USER
```

退出登录再登录一次，然后检查，能看到 Hello from Docker 就装好了：

```bash
docker run hello-world
```

**NVIDIA 容器工具包**，让容器用上显卡。先装依赖：

```bash
sudo apt-get update && sudo apt-get install -y --no-install-recommends ca-certificates curl gnupg2
```

加 NVIDIA 的软件源：

```bash
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg \
  && curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | \
    sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | \
    sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
```

安装（1.20.2-1 是核对当天的最新版）：

```bash
sudo apt-get update
```

```bash
export NVIDIA_CONTAINER_TOOLKIT_VERSION=1.20.2-1
```

```bash
sudo apt-get install -y nvidia-container-toolkit=${NVIDIA_CONTAINER_TOOLKIT_VERSION} nvidia-container-toolkit-base=${NVIDIA_CONTAINER_TOOLKIT_VERSION} libnvidia-container-tools=${NVIDIA_CONTAINER_TOOLKIT_VERSION} libnvidia-container1=${NVIDIA_CONTAINER_TOOLKIT_VERSION}
```

让 Docker 用上它，再重启 Docker：

```bash
sudo nvidia-ctk runtime configure --runtime=docker
```

```bash
sudo systemctl restart docker
```

先确认 Docker 已经认得 `nvidia` 这个 runtime：

```bash
docker info | grep -i runtime
```

列出的 Runtimes 里有 `nvidia` 才算配置生效。再用容器试显卡：

```bash
docker run --rm --gpus all ubuntu nvidia-smi
```

能看到和本机 `nvidia-smi` 一样的显卡表格就装好了。

报 `unknown or invalid runtime name: nvidia` 说明容器工具包没装好或 Docker 没重启，回到本节重装一遍，再 `sudo systemctl restart docker`。

默认路线要求装上这个工具包。不想装或实在装不上，直接跳到第 4 步的“没装容器工具包时”；代价是要 clone 整个仓库，并装 Git、Node 24 和 pnpm。

#### 1.2 Windows

**显卡驱动**装在 Windows 里，WSL2 里不用另装。在 PowerShell 里运行 `nvidia-smi`，右上角的 Driver Version 要 570 以上；不够就从 NVIDIA 官网下载最新驱动安装。

**WSL2**。用管理员身份打开 PowerShell（开始菜单里右键 PowerShell，选“以管理员身份运行”），先看装没装过：

```powershell
wsl -l -v
```

列出了 Ubuntu、VERSION 是 2，就跳过安装，只更新一下：

```powershell
wsl --update
```

没装过的，安装后重启电脑：

```powershell
wsl --install
```

`wsl --install` 默认装的就是 Ubuntu。重启后 Ubuntu 会自动打开，按提示设好用户名和密码。

**Docker Desktop**。在同一个管理员 PowerShell 里下载安装程序并安装：

```powershell
Invoke-WebRequest "https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe" -OutFile "$env:TEMP\DockerDesktopInstaller.exe"
```

```powershell
Start-Process "$env:TEMP\DockerDesktopInstaller.exe" -Wait -ArgumentList 'install', '--accept-license'
```

装完不会自动启动，从开始菜单打开 Docker Desktop。打开设置确认两处：

- General 里勾选了 Use the WSL 2 based engine
- Resources → WSL integration 里打开了 Ubuntu

**从这里开始，所有命令都在 Ubuntu 的终端里运行**（开始菜单里打开 Ubuntu）。文件放在 Ubuntu 自己的目录里（如 `~/cyrano`），不要放在 `/mnt/c` 下。

检查容器能不能用显卡，能看到显卡信息和测速结果就行：

```bash
docker run --rm -it --gpus=all nvcr.io/nvidia/k8s/cuda-sample:nbody nbody -gpu -benchmark
```

**命令跑不通时看这些官方文档**：[NVIDIA 驱动（Ubuntu）](https://documentation.ubuntu.com/server/how-to/graphics/install-nvidia-drivers/)、[Docker](https://docs.docker.com/engine/install/ubuntu/)、[NVIDIA 容器工具包](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)、[WSL](https://learn.microsoft.com/zh-cn/windows/wsl/install)、[Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/)。

### 第 2 步：取得编排文件

编排文件 `compose.yaml` 写明了要拉哪两个镜像、怎么启动。建一个目录放它，后面的命令都在这个目录里运行：

```bash
mkdir -p ~/cyrano && cd ~/cyrano
```

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

### 第 3 步：拉取镜像

```bash
docker compose pull
```

计算容器的镜像要下约 5.7 GB，时间取决于网速。中途断了就再运行一次，已经下完的部分不会重下。

**国内网络**：Docker Hub 在国内直连不通，要让 Docker 走代理。代理软件开了 TUN（全局）模式的不用配；否则按下面配好再拉取。`<代理地址>` 换成代理软件的 HTTP 代理地址，如 `http://127.0.0.1:7890`。

Ubuntu 上给 Docker 的后台服务配代理：

```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
```

```bash
printf '[Service]\nEnvironment="HTTP_PROXY=<代理地址>"\nEnvironment="HTTPS_PROXY=<代理地址>"\n' | sudo tee /etc/systemd/system/docker.service.d/http-proxy.conf
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart docker
```

Windows 上，代理软件设了系统代理的，Docker Desktop 默认会读到，不用配；没设的在 Docker Desktop 的设置里配：Resources → Proxies，Docker Desktop proxy 选 Manual configuration，HTTP 和 HTTPS 两栏都填 `<代理地址>`，点 Apply。

跑不通时看官方文档：[Docker 后台服务的代理](https://docs.docker.com/engine/daemon/proxy/)、[Docker Desktop 的代理设置](https://docs.docker.com/desktop/settings-and-maintenance/settings/)。

### 第 4 步：启动

```bash
docker compose up -d
```

**没装容器工具包时**（只有 Ubuntu 会遇到，Windows 不用管）：要用仓库里的工具扫出本机的显卡设备，生成一份覆盖文件，带上它启动。先按[自己打镜像](#自己打镜像)的第 1、2 步装好工具、取得代码，然后在仓库目录里：

```bash
pnpm compose:devices
```

```bash
docker compose -f compose.yaml -f compose.devices.yaml up -d
```

### 第 5 步：打开页面

浏览器打开 http://127.0.0.1:3000 。进设置页看环境，清洗、GSV、RVC 都显示就绪就说明部署好了。

模型不在镜像里，第一次用到时自动下载，进度在任务日志里能看到。国内也能直接下。

### 日常使用

都在放 `compose.yaml` 的目录里运行。

| 要做什么 | 命令 |
|---|---|
| 停止 | `docker compose down` |
| 再次启动 | `docker compose up -d` |
| 看日志 | `docker compose logs server`、`docker compose logs compute` |

**升级**：版本号写在 `compose.yaml` 里，先下载新的 `compose.yaml`，再拉取、启动。

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

```bash
docker compose pull && docker compose up -d
```

你的数据都在 Docker 的命名卷 `cyrano-data` 里，停止、升级、重启都不会丢。**不要**用 `docker compose down -v`，它会把卷一起删掉。

**没网的机器用模型**：在已经下好模型的机器上，把模型缓存导出成离线包：

```bash
docker run --rm --user $(id -u):$(id -g) -v cyrano-compute-cache:/var/cyrano/cache -v "$PWD":/pack <计算镜像地址> node /opt/cyrano/agent.mjs models export /pack/cyrano-models.tar
```

把 `cyrano-models.tar` 拷到没网的机器上，放在当前目录，导入：

```bash
docker run --rm -v cyrano-compute-cache:/var/cyrano/cache -v "$PWD":/pack <计算镜像地址> node /opt/cyrano/agent.mjs models import /pack/cyrano-models.tar
```

`<计算镜像地址>` 就是 `compose.yaml` 里 `compute` 下 `image:` 的值，如 `finderlzy/cyrano-compute:0.1.0`。

### 出了问题

| 现象 | 先查 |
|---|---|
| 页面打不开 | `docker compose ps` 两个容器是否都在运行 |
| 环境没有就绪 | `docker compose logs compute` |
| 拉不到镜像 | 国内要给 Docker 配代理，见第 3 步 |
| 容器里没有显卡 | 驱动版本；Ubuntu 的容器工具包，或改用第 4 步的覆盖文件；Windows 的 WSL2 设置 |

## 自己打镜像

想自己从源码做镜像时，按这一节做。打镜像的命令会顺手给镜像打上 `compose.yaml` 里写的名字，做完直接在仓库目录里启动，不会再去拉。

### 第 1 步：准备工具

先按[部署](#部署)的第 1 步准备好机器。下面的工具在 Ubuntu 和 WSL2 里的 Ubuntu 都一样装。

**Git、curl、unzip**：

```bash
sudo apt update && sudo apt install -y git curl unzip
```

**Node 24**，用 nvm 装：

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash
```

```bash
source ~/.bashrc
```

```bash
nvm install 24
```

**pnpm**：

```bash
npm install -g pnpm@12
```

**conda**，用 Miniforge，装到 `~/miniforge3`：

```bash
curl -L -O "https://github.com/conda-forge/miniforge/releases/latest/download/Miniforge3-$(uname)-$(uname -m).sh"
```

```bash
bash Miniforge3-$(uname)-$(uname -m).sh -b -p ~/miniforge3 && rm Miniforge3-$(uname)-$(uname -m).sh
```

全部检查一遍，每条都能显示版本号就齐了：

```bash
git --version && node --version && pnpm --version && ~/miniforge3/bin/conda --version
```

跑不通时看官方文档：[nvm](https://github.com/nvm-sh/nvm)、[pnpm](https://pnpm.io/installation)、[Miniforge](https://github.com/conda-forge/miniforge)。

### 第 2 步：取得代码

```bash
git clone https://github.com/finderlzy/cyrano.git cyrano
```

```bash
cd cyrano && pnpm install
```

后面的命令都在仓库根目录 `cyrano` 里运行。

### 第 3 步：准备打镜像的材料

计算容器里的 GPT-SoVITS 不在打镜像时从网上现装，而是取本机准备好的一份。要准备三样，都放在仓库根目录的 `.cache/` 下（这个目录不进版本库）。

**3.1 GPT-SoVITS 源码**

Cyrano 适配的是 GPT-SoVITS 的一个固定版本，取出这个版本：

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS .cache/gsv/source
```

```bash
git -C .cache/gsv/source checkout b4570b876f5c086819ba84e3215472733c6a7b70
```

只要源码。不用按 GPT-SoVITS 的说明安装，也不用下它的模型，模型在第一次用到时自动下载。

**3.2 Python 3.10 环境**

打镜像时用它下载 pip 包，下一步的两份数据也放在它里面。建一个空环境就行：

```bash
~/miniforge3/bin/conda create -y -p .cache/gsv/python python=3.10 pip
```

**3.3 英文注音数据和日语词典**

GPT-SoVITS 处理英文和日文要用，体积小（约 10 MB 和 24 MB），会打进镜像。国内网络把下面地址里的 `huggingface.co` 换成 `hf-mirror.com`。

英文注音数据，解压到环境根目录：

```bash
curl -L -o .cache/nltk_data.zip https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main/nltk_data.zip
```

```bash
unzip -q -o .cache/nltk_data.zip -d .cache/gsv/python && rm .cache/nltk_data.zip
```

日语词典，解压到 pyopenjtalk 的目录：

```bash
curl -L -o .cache/open_jtalk.tar.gz https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main/open_jtalk_dic_utf_8-1.11.tar.gz
```

```bash
mkdir -p .cache/gsv/python/lib/python3.10/site-packages/pyopenjtalk
```

```bash
tar -xzf .cache/open_jtalk.tar.gz -C .cache/gsv/python/lib/python3.10/site-packages/pyopenjtalk && rm .cache/open_jtalk.tar.gz
```

**准备好之后**，`.cache/` 应该是这样：

```
.cache/
└── gsv/
    ├── source/                 GPT-SoVITS 源码
    └── python/                 Python 3.10 环境
        ├── nltk_data/          英文注音数据
        └── lib/python3.10/site-packages/pyopenjtalk/
            └── open_jtalk_dic_utf_8-1.11/   日语词典
```

放错了也不用担心，第 4 步打镜像前会逐个核对这些文件，缺什么、哪个不对会直接说出来。

已经按官方脚本装过这个版本的 GPT-SoVITS 的，可以不重新准备：打镜像时用 `--models-from` 指向它的源码目录，`--python-from` 指向它的 conda 环境，下 pip 包时用 `--pip <conda 环境>/bin/python`。

### 第 4 步：打镜像

依次运行，每条都要等上一条跑完：

```bash
pnpm server:build
```

```bash
pnpm compute:wheels
```

```bash
pnpm compute:image
```

第一条做服务器容器的镜像；第二条把计算容器要用的 pip 包下到本地（约 4.5 GB）；第三条先核对材料，缺什么会直接说出来，核对通过再做计算容器的镜像。第三条要联网装一个 curl 进计算镜像（排错时在容器里试网络用），其余包都从本地的材料取。

国内网络慢时，换成国内软件源再跑。下面用的是中科大和 npmmirror 的源，换成别的镜像站也行。`--apt` 要用 http 地址：装包前镜像里还没有根证书，用 https 会失败；包本身有签名校验。

```bash
pnpm server:build -- --npm https://registry.npmmirror.com --apt http://mirrors.ustc.edu.cn
```

```bash
pnpm compute:wheels -- --pypi https://mirrors.ustc.edu.cn/pypi/simple
```

```bash
pnpm compute:image -- --conda-mirror https://mirrors.ustc.edu.cn/anaconda/cloud/conda-forge --apt http://mirrors.ustc.edu.cn
```

### 第 5 步：启动

在仓库目录里：

```bash
docker compose up -d
```

之后从[部署](#部署)的第 5 步接着做。日常使用也一样，都在仓库目录里运行；升级时拉新代码重做第 4 步：

```bash
git pull && pnpm install
```

```bash
pnpm server:build && pnpm compute:wheels && pnpm compute:image
```

```bash
docker compose up -d
```

## 开发

先按[自己打镜像](#自己打镜像)的第 1 到 3 步装好工具、取得代码、准备好材料，再开发。开发时前后端在本机直接跑，只把计算容器放在 Docker 里，环境从本机挂进去。下面的命令都在仓库根目录里运行。

### 第 1 步：准备开发用的材料

开发用的材料比部署多：要一份完整安装的 GPT-SoVITS 环境，还要 RVC 的模型和几个专属 pip 包。GPT-SoVITS 源码沿用第 3.1 步取出的那份。

**完整的 GPT-SoVITS 环境**。第 3.2 步建的是空环境，开发要换成用 GPT-SoVITS 官方脚本装好的，先删掉旧的：

```bash
rm -rf .cache/gsv/python
```

```bash
~/miniforge3/bin/conda create -y -p .cache/gsv/python python=3.10
```

激活它，进源码目录跑官方安装脚本（装依赖、底模、英文注音数据和日语词典、人声分离模型，要下几个 GB）：

```bash
source ~/miniforge3/bin/activate ./.cache/gsv/python
```

```bash
cd .cache/gsv/source && bash install.sh --device CU128 --source HF --download-uvr5 && cd -
```

国内网络把 `--source HF` 换成 `--source HF-Mirror` 或 `--source ModelScope`。

**RVC 模型**，放进 `.cache/rvc/models`：

```bash
mkdir -p .cache/rvc/models/pretrained_v2
```

```bash
curl -L -o .cache/rvc/models/hubert_base.pt https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/hubert_base.pt
```

```bash
curl -L -o .cache/rvc/models/rmvpe.pt https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/rmvpe.pt
```

```bash
curl -L -o .cache/rvc/models/pretrained_v2/f0G40k.pth https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/pretrained_v2/f0G40k.pth
```

```bash
curl -L -o .cache/rvc/models/pretrained_v2/f0D40k.pth https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/pretrained_v2/f0D40k.pth
```

国内网络把地址里的 `huggingface.co` 换成 `hf-mirror.com`。

**RVC 专属 pip 包**，按锁定文件下到 `.cache/rvc/pip`：

```bash
.cache/gsv/python/bin/python -m pip download --no-deps -d .cache/rvc/pip -r packages/plugins/rvc/locks/rvc-cu128.pip.txt
```

### 第 2 步：起计算容器

打开发用的计算容器镜像（很小，只用本机已有的基础镜像）：

```bash
pnpm compute:build
```

用本机的环境做出挂进容器的目录：

```bash
pnpm compute:stage
```

起计算容器（3300 端口），再检查它挂上了什么、每份环境齐不齐：

```bash
pnpm compute:start
```

```bash
pnpm compute:check
```

### 第 3 步：起前后端

```bash
pnpm dev
```

浏览器打开 http://localhost:5173 。后端在 3000 端口，默认连 3300 端口的计算容器。

部署的容器也用 3000 端口，开发前先 `docker compose down` 停掉。

### 第 4 步：跑测试

```bash
pnpm test
```

停计算容器：

```bash
pnpm compute:stop
```


## 使用须知

只用你有权使用的声音训练和配音。用别人的声音前先取得本人同意，生成的内容不要用来冒充或误导他人。使用本项目产生的后果由使用者自负。

## 致谢

- [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)：语音合成，以及清洗用到的人声分离、去混响、识别等工具
- [Retrieval-based-Voice-Conversion-WebUI](https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI)：变声
- [FFmpeg](https://ffmpeg.org/)：音视频转换与混音
- [Cordis](https://github.com/cordiverse/cordis)：插件框架

## 许可

[MIT](LICENSE)。用到的第三方项目各有自己的许可证，见各项目的仓库。
