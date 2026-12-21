# 开发

[English](../en/development.md) | 简体中文 | [返回首页](README.md)

开发时前后端在本机直接跑，只把计算容器放在 Docker 里，环境从本机挂进去。从第 4 步起，命令都在仓库根目录里运行。

> [!NOTE]
> 本文所有命令的核对日期是 2026 年 12 月 6 日，装工具的命令取自各工具的官方文档。工具更新后命令可能变化；照着跑不通时，以第 1 步末尾列出的官方文档为准。

## 第 1 步：准备机器

**要求**

| 项目 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04、24.04、26.04（x86_64）；Arch Linux（x86_64）；或 Windows 10 22H2、Windows 11，在 WSL2 里的 Ubuntu 中运行 |
| 显卡 | NVIDIA 显卡，驱动 570 以上 |
| 容器工具包 | 不用装：开发用的计算容器由仓库里的工具直接把显卡挂进去 |
| 磁盘 | 至少留出 30 GB：GPT-SoVITS 和它的环境、模型十几 GB，RVC 的模型和包几 GB，开发用的计算镜像和依赖再几 GB |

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

开发用不到这个工具包，可以跳过这一段。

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

## 第 4 步：准备开发用的材料

材料都放在仓库根目录的 `.cache/` 下（这个目录不进版本库）：GPT-SoVITS 的源码和完整安装的环境，RVC 的模型和几个专属 pip 包。

**GPT-SoVITS 源码**

Cyrano 适配的是 GPT-SoVITS 的一个固定版本，取出这个版本：

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS .cache/gsv/source
```

```bash
git -C .cache/gsv/source checkout b4570b876f5c086819ba84e3215472733c6a7b70
```

**完整的 GPT-SoVITS 环境**。用 GPT-SoVITS 官方脚本装。先建一个空的 Python 3.10 环境：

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

## 第 5 步：起计算容器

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

## 第 6 步：起前后端

```bash
pnpm dev
```

浏览器打开 http://localhost:5173 。后端在 3000 端口，默认连 3300 端口的计算容器。

部署的容器也用 3000 端口，开发前先 `docker compose down` 停掉。

## 第 7 步：跑测试

```bash
pnpm test
```

停计算容器：

```bash
pnpm compute:stop
```
