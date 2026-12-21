# 用自己的显卡部署

[English](../en/local-gpu.md) | 简体中文 | [返回首页](README.md)

服务器容器和计算容器都在这台电脑上，一条命令起两个。两个镜像发在 Docker Hub（`finderlzy/cyrano-server`、`finderlzy/cyrano-compute`），准备好机器后拉取就能启动，不用下载代码。

> [!NOTE]
> 本文所有命令的核对日期是 2026 年 12 月 6 日，装工具的命令取自各工具的官方文档。工具更新后命令可能变化；照着跑不通时，以第 1 步末尾列出的官方文档为准。

## 第 1 步：准备机器

**要求**

| 项目 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04、24.04、26.04（x86_64）；Arch Linux（x86_64）；或 Windows 10 22H2、Windows 11，在 WSL2 里的 Ubuntu 中运行 |
| 显卡 | NVIDIA 显卡，驱动 570 以上 |
| 容器工具包 | NVIDIA Container Toolkit。默认路线必需；装不上就按第 4 步的备选路线，要另外装 Git、Node 24、pnpm，并 clone 整个仓库 |
| 磁盘 | 至少留出 40 GB：计算容器的镜像下载约 5.7 GB、解开后约 18 GB，服务器容器的镜像约 1 GB，模型全部下完约 8 GB，拉取和构建时还有临时占用 |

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

默认路线要求装上这个工具包。不想装或实在装不上，直接跳到第 4 步的“没装容器工具包时”；代价是要 clone 整个仓库，并装 Git、Node 24 和 pnpm。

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

## 第 2 步：取得编排文件

编排文件 `compose.yaml` 写明了要拉哪两个镜像、怎么启动。建一个目录放它，后面的命令都在这个目录里运行：

```bash
mkdir -p ~/cyrano && cd ~/cyrano
```

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

## 第 3 步：拉取镜像

```bash
docker compose pull
```

计算容器的镜像要下约 5.7 GB，时间取决于网速。中途断了就再运行一次，已经下完的部分不会重下。

**国内网络**：Docker Hub 在国内直连不通，要让 Docker 走代理。代理软件开了 TUN（全局）模式的不用配；否则先直接拉取，顺利就不用配；拉不动再按下面配好重试（Ubuntu、Arch Linux 通用）。`<代理地址>` 换成代理软件的 HTTP 代理地址，如 `http://127.0.0.1:7890`。

<details>
<summary>Ubuntu、Arch Linux</summary>

Ubuntu、Arch Linux 上给 Docker 的后台服务配代理：

```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
```

```bash
printf '[Service]\nEnvironment="HTTP_PROXY=<代理地址>"\nEnvironment="HTTPS_PROXY=<代理地址>"\n' | sudo tee /etc/systemd/system/docker.service.d/http-proxy.conf
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart docker
```

</details>

<details>
<summary>Windows（WSL2）</summary>

Windows 上，代理软件设了系统代理的，Docker Desktop 默认会读到，不用配；没设的在 Docker Desktop 的设置里配：Resources → Proxies，Docker Desktop proxy 选 Manual configuration，HTTP 和 HTTPS 两栏都填 `<代理地址>`，点 Apply。

</details>

跑不通时看官方文档：[Docker 后台服务的代理](https://docs.docker.com/engine/daemon/proxy/)、[Docker Desktop 的代理设置](https://docs.docker.com/desktop/settings-and-maintenance/settings/)。

## 第 4 步：启动

```bash
docker compose up -d
```

**没装容器工具包时**（Ubuntu 和 Arch Linux 会遇到，Windows 不用管）：要用仓库里的工具扫出本机的显卡设备，生成一份覆盖文件，带上它启动。先按[自己打镜像](build.md)的第 1、2 步装好工具、取得代码，然后在仓库目录里：

```bash
pnpm compose:devices
```

```bash
docker compose -f compose.yaml -f compose.devices.yaml up -d
```

## 第 5 步：打开页面

浏览器打开 http://127.0.0.1:3000 。进设置页看环境，清洗、GSV、RVC 都显示就绪就说明部署好了。

模型不在镜像里，第一次用到时自动下载，进度在任务日志里能看到。国内也能直接下。

## 日常使用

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

## 出了问题

| 现象 | 先查 |
|---|---|
| 页面打不开 | `docker compose ps` 两个容器是否都在运行 |
| 环境没有就绪 | `docker compose logs compute` |
| 拉不到镜像 | 国内要给 Docker 配代理，见第 3 步 |
| 容器里没有显卡 | 驱动版本；Ubuntu、Arch Linux 的容器工具包，或改用第 4 步的覆盖文件；Windows 的 WSL2 设置 |
| 全部用 CPU 跑，很慢 | 看设置页的环境页怎么说。提示找不到显卡驱动时，在计算端那台机器上运行 `find / -name 'libcuda.so.1' 2>/dev/null`，去掉输出结尾的 `/libcuda.so.1`，剩下的填到 `compose.yaml` 里 `compute` 的 `environment` 下，写成 `CYRANO_COMPUTE_DRIVER_DIR: /那个目录`（直接启动时在命令前加 `CYRANO_COMPUTE_DRIVER_DIR=/那个目录`），再运行 `docker compose up -d` |
