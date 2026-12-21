# 自己打镜像

[English](../en/build.md) | 简体中文 | [返回首页](README.md)

想自己从源码做镜像时，按本文做。打镜像的命令会顺手给镜像打上 `compose.yaml` 里写的名字，做完直接在仓库目录里启动，不会再去拉。

> [!NOTE]
> 本文所有命令的核对日期是 2026 年 12 月 6 日，装工具的命令取自各工具的官方文档。工具更新后命令可能变化；照着跑不通时，以第 1 步末尾列出的官方文档为准。

## 第 1 步：准备机器

**要求**

| 项目 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04、24.04、26.04（x86_64）；Arch Linux（x86_64）；或 Windows 10 22H2、Windows 11，在 WSL2 里的 Ubuntu 中运行 |
| 显卡 | NVIDIA 显卡，驱动 570 以上 |
| 容器工具包 | NVIDIA Container Toolkit。装不上也行，第 6 步启动时改用覆盖文件 |
| 磁盘 | 至少留出 60 GB：pip 包约 4.5 GB，GPT-SoVITS 源码和 Python 环境几 GB，打出的计算镜像约 18 GB，模型全部下完约 8 GB，打镜像时还有临时占用 |

点开你的系统。

<details>
<summary>Ubuntu</summary>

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

退出登录再登录一次（想让当前终端先生效，可以运行 `newgrp docker`），然后检查，能看到 Hello from Docker 就装好了：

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

报 `unknown or invalid runtime name: nvidia` 说明容器工具包没装好或 Docker 没重启，回到上面装容器工具包那一段重装一遍，再 `sudo systemctl restart docker`。

不想装或实在装不上，第 6 步启动时改用覆盖文件。

</details>

<details>
<summary>Windows（WSL2）</summary>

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

</details>

<details>
<summary>Arch Linux</summary>

**显卡驱动**。先看有没有装、版本多少：

```bash
nvidia-smi
```

右上角的 Driver Version 是 570 以上就跳过。没装或版本低，按 Arch Wiki 的 NVIDIA 一页装驱动，装完重启。

**Docker**。docker-compose 要单独装：

```bash
sudo pacman -S docker docker-compose
```

```bash
sudo systemctl enable --now docker.service
```

让当前用户不加 `sudo` 也能用 Docker（`docker` 组等同于管理员权限）：

```bash
sudo usermod -aG docker $USER
```

退出登录再登录一次（想让当前终端先生效，可以运行 `newgrp docker`），然后检查，能看到 Hello from Docker 就装好了：

```bash
docker run hello-world
```

**NVIDIA 容器工具包**，让容器用上显卡。直接从 Arch 的软件源装：

```bash
sudo pacman -S nvidia-container-toolkit
```

让 Docker 用上它，再重启 Docker：

```bash
sudo nvidia-ctk runtime configure --runtime=docker
```

```bash
sudo systemctl restart docker
```

用容器试显卡，能看到和本机 `nvidia-smi` 一样的显卡表格就装好了：

```bash
docker run --rm --gpus all ubuntu nvidia-smi
```

</details>

**命令跑不通时看这些官方文档**：[NVIDIA 驱动（Ubuntu）](https://documentation.ubuntu.com/server/how-to/graphics/install-nvidia-drivers/)、[Docker](https://docs.docker.com/engine/install/ubuntu/)、[NVIDIA 容器工具包](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)、[WSL](https://learn.microsoft.com/zh-cn/windows/wsl/install)、[Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/)、[Arch Wiki：NVIDIA](https://wiki.archlinux.org/title/NVIDIA)、[Arch Wiki：Docker](https://wiki.archlinux.org/title/Docker)（含 NVIDIA 容器工具包）。

## 第 2 步：准备工具

下面的命令用 apt，在 Ubuntu 和 WSL2 里的 Ubuntu 都一样装；Arch Linux 上用 pacman 装对应的包。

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

## 第 3 步：取得代码

```bash
git clone https://github.com/finderlzy/cyrano.git cyrano
```

```bash
cd cyrano && pnpm install
```

后面的命令都在仓库根目录 `cyrano` 里运行。

## 第 4 步：准备打镜像的材料

计算容器里的 GPT-SoVITS 不在打镜像时从网上现装，而是取本机准备好的一份。要准备三样，都放在仓库根目录的 `.cache/` 下（这个目录不进版本库）。

**4.1 GPT-SoVITS 源码**

Cyrano 适配的是 GPT-SoVITS 的一个固定版本，取出这个版本：

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS .cache/gsv/source
```

```bash
git -C .cache/gsv/source checkout b4570b876f5c086819ba84e3215472733c6a7b70
```

只要源码。不用按 GPT-SoVITS 的说明安装，也不用下它的模型，模型在第一次用到时自动下载。

**4.2 Python 3.10 环境**

打镜像时用它下载 pip 包，下一步的两份数据也放在它里面。建一个空环境就行：

```bash
~/miniforge3/bin/conda create -y -p .cache/gsv/python python=3.10 pip
```

**4.3 英文注音数据和日语词典**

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

放错了也不用担心，第 5 步打镜像前会逐个核对这些文件，缺什么、哪个不对会直接说出来。

已经按官方脚本装过这个版本的 GPT-SoVITS 的，可以不重新准备：打镜像时用 `--models-from` 指向它的源码目录，`--python-from` 指向它的 conda 环境，下 pip 包时用 `--pip <conda 环境>/bin/python`。

## 第 5 步：打镜像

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

## 第 6 步：启动

在仓库目录里：

```bash
docker compose up -d
```

没装容器工具包时（Ubuntu 和 Arch Linux 会遇到，Windows 不用管），先生成覆盖文件，带上它启动：

```bash
pnpm compose:devices
```

```bash
docker compose -f compose.yaml -f compose.devices.yaml up -d
```

浏览器打开 http://127.0.0.1:3000 。进设置页看环境，清洗、GSV、RVC 都显示就绪就说明好了。模型不在镜像里，第一次用到时自动下载，进度在任务日志里能看到。

停止用 `docker compose down`，再次启动用 `docker compose up -d`，都在仓库目录里运行。你的数据在 Docker 的命名卷 `cyrano-data` 里，停止、重启都不会丢；**不要**用 `docker compose down -v`，它会把卷一起删掉。

升级时拉新代码，重做第 5 步：

```bash
git pull && pnpm install
```

```bash
pnpm server:build && pnpm compute:wheels && pnpm compute:image
```

```bash
docker compose up -d
```
