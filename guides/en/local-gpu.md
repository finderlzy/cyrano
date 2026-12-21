# Deploy with your own GPU

English | [简体中文](../zh/local-gpu.md) | [Back to README](../../README.md)

The server container and the compute container both run on this computer, started with one command. Both images are published on Docker Hub (`finderlzy/cyrano-server`, `finderlzy/cyrano-compute`). Once your machine is ready, pull them and start; no need to download the code.

> [!NOTE]
> All commands in this guide were checked on December 6, 2026. Installation commands come from each tool's official documentation. Commands may change as tools are updated; if something fails, follow the official documentation listed at the end of step 1.

## Step 1: Prepare the machine

**Requirements**

| Item | Requirement |
|---|---|
| OS | Ubuntu 22.04, 24.04 or 26.04 (x86_64); Arch Linux (x86_64); or Windows 10 22H2 / Windows 11, running inside Ubuntu on WSL2 |
| GPU | NVIDIA GPU, driver 570 or later |
| Container toolkit | NVIDIA Container Toolkit. Required for the default route; without it, follow the alternative in step 4, which needs Git, Node 24, pnpm and a clone of the whole repository |
| Disk | At least 40 GB free: the compute image is about 5.7 GB to download and about 18 GB unpacked, the server image is about 1 GB, all models together are about 8 GB, plus temporary space while pulling and building |

Open the section for your system.

<details>
<summary>Ubuntu</summary>

**GPU driver**. First check whether it is installed and which version:

```bash
nvidia-smi
```

If the Driver Version in the top right is 570 or later, skip this. If it is missing or too old, update the system and reboot first:

```bash
sudo apt update && sudo apt upgrade
```

```bash
sudo reboot
```

Then install the recommended driver automatically and reboot again:

```bash
sudo ubuntu-drivers install
```

```bash
sudo reboot
```

**Docker**. Use the official install script:

```bash
curl -fsSL https://get.docker.com -o get-docker.sh
```

```bash
sudo sh get-docker.sh
```

Let the current user run Docker without `sudo` (the `docker` group is equivalent to root access):

```bash
sudo usermod -aG docker $USER
```

Log out and back in (to apply it to the current terminal right away, run `newgrp docker`), then check; seeing Hello from Docker means Docker is installed:

```bash
docker run hello-world
```

**NVIDIA Container Toolkit**, which lets containers use the GPU. Install the prerequisites first:

```bash
sudo apt-get update && sudo apt-get install -y --no-install-recommends ca-certificates curl gnupg2
```

Add NVIDIA's package repository:

```bash
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg \
  && curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | \
    sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | \
    sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
```

Install it (1.20.2-1 was the latest version on the day of checking):

```bash
sudo apt-get update
```

```bash
export NVIDIA_CONTAINER_TOOLKIT_VERSION=1.20.2-1
```

```bash
sudo apt-get install -y nvidia-container-toolkit=${NVIDIA_CONTAINER_TOOLKIT_VERSION} nvidia-container-toolkit-base=${NVIDIA_CONTAINER_TOOLKIT_VERSION} libnvidia-container-tools=${NVIDIA_CONTAINER_TOOLKIT_VERSION} libnvidia-container1=${NVIDIA_CONTAINER_TOOLKIT_VERSION}
```

Configure Docker to use it, then restart Docker:

```bash
sudo nvidia-ctk runtime configure --runtime=docker
```

```bash
sudo systemctl restart docker
```

First make sure Docker knows the `nvidia` runtime:

```bash
docker info | grep -i runtime
```

The Runtimes list must contain `nvidia`. Then try the GPU in a container:

```bash
docker run --rm --gpus all ubuntu nvidia-smi
```

If you see the same GPU table as running `nvidia-smi` on the host, it is installed.

An `unknown or invalid runtime name: nvidia` error means the toolkit is not installed properly or Docker was not restarted; redo the toolkit steps above and run `sudo systemctl restart docker`.

The default route requires the toolkit. If you do not want to install it, or cannot, go straight to "Without the Container Toolkit" in step 4; the cost is cloning the whole repository and installing Git, Node 24 and pnpm.

</details>

<details>
<summary>Windows (WSL2)</summary>

**The GPU driver** is installed in Windows; nothing extra is needed inside WSL2. Run `nvidia-smi` in PowerShell: the Driver Version in the top right must be 570 or later. If not, download and install the latest driver from NVIDIA's website.

**WSL2**. Open PowerShell as administrator (right-click PowerShell in the Start menu and choose "Run as administrator"), and check whether it is already installed:

```powershell
wsl -l -v
```

If Ubuntu is listed with VERSION 2, skip the installation and just update:

```powershell
wsl --update
```

If it is not installed, install it and restart the computer:

```powershell
wsl --install
```

`wsl --install` installs Ubuntu by default. After the restart, Ubuntu opens automatically; follow the prompts to set a username and password.

**Docker Desktop**. In the same administrator PowerShell, download the installer and install:

```powershell
Invoke-WebRequest "https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe" -OutFile "$env:TEMP\DockerDesktopInstaller.exe"
```

```powershell
Start-Process "$env:TEMP\DockerDesktopInstaller.exe" -Wait -ArgumentList 'install', '--accept-license'
```

It does not start automatically after installing; open Docker Desktop from the Start menu. Open Settings and confirm two things:

- General: Use the WSL 2 based engine is checked
- Resources → WSL integration: Ubuntu is turned on

**From here on, run every command in the Ubuntu terminal** (open Ubuntu from the Start menu). Keep files in Ubuntu's own directories (such as `~/cyrano`), not under `/mnt/c`.

Check that containers can use the GPU. If you see GPU information and benchmark results, you are done:

```bash
docker run --rm -it --gpus=all nvcr.io/nvidia/k8s/cuda-sample:nbody nbody -gpu -benchmark
```

</details>

<details>
<summary>Arch Linux</summary>

**GPU driver**. Check whether it is installed and which version:

```bash
nvidia-smi
```

If Driver Version in the top right is 570 or higher, skip this. If it is missing or too old, install the driver following the NVIDIA page of the Arch Wiki, then reboot.

**Docker**. docker-compose is a separate package:

```bash
sudo pacman -S docker docker-compose
```

```bash
sudo systemctl enable --now docker.service
```

Let the current user run Docker without `sudo` (the `docker` group is equivalent to administrator rights):

```bash
sudo usermod -aG docker $USER
```

Log out and back in (to apply it to the current terminal right away, run `newgrp docker`), then check; seeing Hello from Docker means Docker is installed:

```bash
docker run hello-world
```

**NVIDIA Container Toolkit**, which lets containers use the GPU. Install it straight from Arch's repositories:

```bash
sudo pacman -S nvidia-container-toolkit
```

Let Docker use it, then restart Docker:

```bash
sudo nvidia-ctk runtime configure --runtime=docker
```

```bash
sudo systemctl restart docker
```

Test the GPU from a container; seeing the same GPU table as the host's `nvidia-smi` means it works:

```bash
docker run --rm --gpus all ubuntu nvidia-smi
```

</details>

**If a command fails, see the official documentation**: [NVIDIA drivers (Ubuntu)](https://documentation.ubuntu.com/server/how-to/graphics/install-nvidia-drivers/), [Docker](https://docs.docker.com/engine/install/ubuntu/), [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), [WSL](https://learn.microsoft.com/en-us/windows/wsl/install), [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), [Arch Wiki: NVIDIA](https://wiki.archlinux.org/title/NVIDIA), [Arch Wiki: Docker](https://wiki.archlinux.org/title/Docker) (includes the NVIDIA Container Toolkit).

## Step 2: Get the compose file

The compose file `compose.yaml` says which two images to pull and how to start them. Create a directory for it; run all later commands in this directory:

```bash
mkdir -p ~/cyrano && cd ~/cyrano
```

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

## Step 3: Pull the images

```bash
docker compose pull
```

The compute image is about 5.7 GB to download; how long it takes depends on your connection. If it is interrupted, run it again; finished parts are not downloaded again.

**Mainland China**: Docker Hub cannot be reached directly from mainland China, so Docker must go through a proxy. If your proxy software runs in TUN (global) mode, nothing needs to be configured; otherwise try pulling first; if it goes through, no configuration is needed, and if it stalls, configure it as below and retry (the same for Ubuntu and Arch Linux). Replace `<proxy>` with your proxy software's HTTP proxy address, such as `http://127.0.0.1:7890`.

<details>
<summary>Ubuntu, Arch Linux</summary>

On Ubuntu and Arch Linux, configure the proxy for the Docker daemon:

```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
```

```bash
printf '[Service]\nEnvironment="HTTP_PROXY=<proxy>"\nEnvironment="HTTPS_PROXY=<proxy>"\n' | sudo tee /etc/systemd/system/docker.service.d/http-proxy.conf
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart docker
```

</details>

<details>
<summary>Windows (WSL2)</summary>

On Windows, if your proxy software sets the system proxy, Docker Desktop picks it up by default and nothing needs to be configured. Otherwise set it in Docker Desktop's settings: Resources → Proxies, choose Manual configuration for Docker Desktop proxy, fill `<proxy>` into both the HTTP and HTTPS fields, and click Apply.

</details>

If it does not work, see the official documentation: [Docker daemon proxy](https://docs.docker.com/engine/daemon/proxy/), [Docker Desktop proxy settings](https://docs.docker.com/desktop/settings-and-maintenance/settings/).

## Step 4: Start

```bash
docker compose up -d
```

**Without the Container Toolkit** (Ubuntu and Arch Linux; Windows users can ignore this): use a tool in the repository to detect the host's GPU devices and generate an override file, then start with it. First follow steps 1 and 2 of [Build the images yourself](build.md) to install the tools and get the code, then in the repository directory:

```bash
pnpm compose:devices
```

```bash
docker compose -f compose.yaml -f compose.devices.yaml up -d
```

## Step 5: Open the page

Open http://127.0.0.1:3000 in your browser. Go to the settings page and check the environments: if cleaning, GSV and RVC all show as ready, the deployment is done.

Models are not in the images. They are downloaded automatically the first time they are needed, and the progress shows in the task log. They can also be downloaded directly from mainland China.

## Everyday use

Run these in the directory that holds `compose.yaml`.

| Task | Command |
|---|---|
| Stop | `docker compose down` |
| Start again | `docker compose up -d` |
| View logs | `docker compose logs server`, `docker compose logs compute` |

**Upgrade**: the version is written in `compose.yaml`. Download the new `compose.yaml` first, then pull and start:

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

```bash
docker compose pull && docker compose up -d
```

All your data lives in the Docker named volume `cyrano-data`; stopping, upgrading and restarting never lose it. **Do not** run `docker compose down -v`: it deletes the volumes too.

**Using models on an offline machine**: on a machine that already has the models, export the model cache as an offline pack:

```bash
docker run --rm --user $(id -u):$(id -g) -v cyrano-compute-cache:/var/cyrano/cache -v "$PWD":/pack <compute image> node /opt/cyrano/agent.mjs models export /pack/cyrano-models.tar
```

Copy `cyrano-models.tar` to the offline machine, put it in the current directory, and import it:

```bash
docker run --rm -v cyrano-compute-cache:/var/cyrano/cache -v "$PWD":/pack <compute image> node /opt/cyrano/agent.mjs models import /pack/cyrano-models.tar
```

`<compute image>` is the `image:` value under `compute` in `compose.yaml`, such as `finderlzy/cyrano-compute:0.1.0`.

## Troubleshooting

| Symptom | Check first |
|---|---|
| The page does not open | `docker compose ps`: are both containers running |
| Environments are not ready | `docker compose logs compute` |
| Images cannot be pulled | In mainland China, Docker needs a proxy; see step 3 |
| No GPU inside the container | Driver version; on Ubuntu and Arch Linux the Container Toolkit, or the override file from step 4; on Windows the WSL2 settings |
| Everything runs on the CPU and is very slow | The environment page in Settings shows why. If it says the GPU driver was not found, run `find / -name 'libcuda.so.1' 2>/dev/null` on the compute machine, drop the trailing `/libcuda.so.1` from the output, and set the rest as `CYRANO_COMPUTE_DRIVER_DIR` under `compute` → `environment` in `compose.yaml` (or put `CYRANO_COMPUTE_DRIVER_DIR=<dir>` in front of the start command), then run `docker compose up -d` |
