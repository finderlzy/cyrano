# 用 Kaggle 的显卡部署

[English](../en/kaggle-gpu.md) | 简体中文 | [返回首页](README.md)

本机只跑服务器容器，计算端放在 Kaggle 的免费显卡上，两边通过 Kaggle 那边开出来的一个 https 地址连起来。

> [!NOTE]
> 本文的核对日期是 2026 年 12 月 7 日，装工具的命令取自各工具的官方文档，Kaggle 的操作取自 Kaggle 的官方文档。工具或网页更新后可能有变化；照着做不通时，以官方文档为准。

## 第 1 步：装 Docker

不用显卡驱动，也不用 NVIDIA 容器工具包。

| 项目 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04、24.04、26.04（x86_64）；Arch Linux（x86_64）；或 Windows 10 22H2、Windows 11，在 WSL2 里的 Ubuntu 中运行 |
| 磁盘 | 至少留出 5 GB：服务器容器的镜像约 1 GB，再加上你的数据 |

点开你的系统。

<details>
<summary>Ubuntu</summary>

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

</details>

<details>
<summary>Windows（WSL2）</summary>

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

</details>

<details>
<summary>Arch Linux</summary>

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

</details>

**命令跑不通时看这些官方文档**：[Docker](https://docs.docker.com/engine/install/ubuntu/)、[WSL](https://learn.microsoft.com/zh-cn/windows/wsl/install)、[Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/)、[Arch Wiki：Docker](https://wiki.archlinux.org/title/Docker)。

## 第 2 步：起服务器容器

**取得编排文件**。建一个目录放它，后面的命令都在这个目录里运行：

```bash
mkdir -p ~/cyrano && cd ~/cyrano
```

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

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

**只拉、只起服务器容器**（镜像约 1 GB）：

```bash
docker compose pull server
```

```bash
docker compose up -d --no-deps server
```

`--no-deps` 不能省：省了会连计算容器一起起，没有显卡的电脑起不来。

浏览器打开 http://127.0.0.1:3000 。这时还没有计算端，页面会停在设置页，提示连不上计算端，这是正常的。

## 第 3 步：准备 Kaggle 账号

在 [kaggle.com](https://www.kaggle.com) 注册账号，再到账号设置（Settings）里验证手机号。不验证手机号，笔记本不能联网，也用不了显卡。

后面要导入两本笔记本：准备模型（只用跑一次）和计算端（每次用之前启动）。导入时直接粘贴网址，不用先下载。

## 第 4 步：准备模型（只做一次）

模型全部约 8 GB。先用一本笔记本把它们下好存在 Kaggle 上，以后计算端直接用，不用每次重下。

1. 在 Kaggle 上点 **Create** → **New Notebook**，打开笔记本编辑器。
2. 菜单 **File** → **Import Notebook**，选 **Link**，粘贴下面的网址，点 **Import**：

   ```
   https://raw.githubusercontent.com/finderlzy/cyrano/main/kaggle/cyrano-models.ipynb
   ```

   导入后把左上角的标题改成好认的名字，如 `cyrano-models`，下一步要按名字找它。
3. 右侧 **Settings** 的 **Session options** 里：**Accelerator** 选 **None**（只下载，不用显卡，不耗显卡时间）；确认 **Internet** 开着。
4. 右上角点 **Save Version**，选 **Save & Run All**，再点 **Save**。它会在后台从头跑到尾，网页可以关掉。
5. 等它跑完。左下角的 **Active Events** 里能看到它在跑；跑完后这次运行的输出就存下来了。必须正常跑完，中途停掉的那次存不下模型，要重跑。

## 第 5 步：启动计算端

1. 同样 **Create** → **New Notebook**，**File** → **Import Notebook**，选 **Link**，粘贴下面的网址，点 **Import**：

   ```
   https://raw.githubusercontent.com/finderlzy/cyrano/main/kaggle/cyrano-compute.ipynb
   ```
2. **Settings** 的 **Session options** 里：**Accelerator** 选 **GPU T4 x2**。不要选 P100，计算端用的 PyTorch 不支持它。确认 **Internet** 开着。
3. 右侧 **Input** 里点 **Add Input**，搜第 4 步那本笔记本，把它的输出加进来。
4. **Save Version** → **Save & Run All** → **Save**。
5. 在左下角 **Active Events** 里点开这次运行，看它的日志。几分钟后（要先取计算端程序、起计算端）会出现这样两行：

   ```
   计算端地址（整串复制，包括 # 和后面的口令）：
   https://xxxx.trycloudflare.com#xxxxxxxx
   ```

   复制第二行，一整串，`#` 和后面的口令都要。

笔记本最后一格会一直运行，计算端就一直在，直到你停掉它，或者跑满 Kaggle 的 12 小时上限。

## 第 6 步：把地址填到设置页

回到 http://127.0.0.1:3000 的设置页，在“计算端地址”处点“修改地址”，粘贴整串，点“保存”。显示“已保存，连上了”，环境里清洗、GSV、RVC 都显示就绪，就可以用了。保存后立即生效，不用重启服务器容器。

计算端刚起来时要先检查一下显卡，最多一分钟。这期间发起的任务会先等检查做完，任务按钮旁会显示计算端的状态。

## 用完关掉

- **用完一定要停掉这次运行**：在 **Active Events** 里找到它，停止（Stop）。不停的话它会一直跑到 12 小时上限，白白耗掉每周的显卡时间。停之前确认没有正在跑的任务。
- **地址不要发给别人**，也不要把这两本笔记本和它们的运行记录设成公开。地址里带着口令，拿到它的人能用这台机器运行程序。
- 训练好的模型、配音项目都存在你自己的电脑上，停掉 Kaggle 不会丢。
- 每次启动的地址都不一样。下次用时，打开计算端笔记本，再 **Save Version** → **Save & Run All**，把新地址粘到设置页。

## 日常使用

都在放 `compose.yaml` 的目录里运行。

| 要做什么 | 命令 |
|---|---|
| 停止 | `docker compose down` |
| 再次启动 | `docker compose up -d --no-deps server` |
| 看日志 | `docker compose logs server` |

**升级**：先下载新的 `compose.yaml`，再拉取、启动服务器容器：

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

```bash
docker compose pull server && docker compose up -d --no-deps server
```

再在 Kaggle 上原来的两本笔记本里，各用 **File** → **Import Notebook** → **Link** 按原来的网址导入一次，换成新的。笔记本里写着要取哪个版本的计算端，要和服务器容器是同一版本。新版本多出来的模型，计算端用到时会自己下；想省下载时间，再跑一次准备模型。

## 出了问题

| 现象 | 先查 |
|---|---|
| 设置页显示连不上 | Kaggle 那次运行还在不在跑（Active Events）；粘的是不是这次运行的新地址 |
| 提示需要口令或口令不对 | 粘贴时漏了 `#` 和后面的口令，回日志里重新复制整串 |
| 日志里一直不出地址 | Internet 没开（手机号没验证），或日志末尾有报错 |
| 全部用 CPU 跑，很慢 | Accelerator 是不是 GPU T4 x2。环境页提示找不到显卡驱动时，在笔记本里加一格运行 `!find / -name 'libcuda.so.1' 2>/dev/null`，去掉输出结尾的 `/libcuda.so.1`，把 `ck.start_agent()` 改成 `ck.start_agent(driver_dir='/那个目录')`，重新运行 |
| 用网址导入失败 | 换成上传文件：打开 [准备模型](https://github.com/finderlzy/cyrano/blob/main/kaggle/cyrano-models.ipynb) 或 [计算端](https://github.com/finderlzy/cyrano/blob/main/kaggle/cyrano-compute.ipynb) 的页面，点右上角的下载按钮（Download raw file），再在 **Import Notebook** 的 **File** 里上传 |
| 每次都在下载模型 | 第 5 步有没有把准备模型笔记本的输出加进 Input；准备模型那次是不是正常跑完 |
