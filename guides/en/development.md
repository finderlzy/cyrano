# Development

English | [简体中文](../zh/development.md) | [Back to README](../../README.md)

During development the frontend and backend run directly on your machine; only the compute container runs in Docker, with environments mounted from your machine. From step 4 on, run the commands in the repository root.

> [!NOTE]
> All commands in this guide were checked on December 6, 2026. Installation commands come from each tool's official documentation. Commands may change as tools are updated; if something fails, follow the official documentation listed at the end of step 1.

## Step 1: Prepare the machine

**Requirements**

| Item | Requirement |
|---|---|
| OS | Ubuntu 22.04, 24.04 or 26.04 (x86_64); Arch Linux (x86_64); or Windows 10 22H2 / Windows 11, running inside Ubuntu on WSL2 |
| GPU | NVIDIA GPU, driver 570 or later |
| Container toolkit | Not needed: the repository's tool mounts the GPU into the development compute container directly |
| Disk | At least 30 GB free: GPT-SoVITS with its environment and models takes a dozen-odd GB, RVC models and packages a few GB, the development compute image and dependencies a few more |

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

Development does not need the toolkit; you can skip this part.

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

## Step 2: Prepare the tools

The commands below use apt and are the same on Ubuntu and on Ubuntu in WSL2; on Arch Linux, install the corresponding packages with pacman.

**Git, curl, unzip**:

```bash
sudo apt update && sudo apt install -y git curl unzip
```

**Node 24**, installed with nvm:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash
```

```bash
source ~/.bashrc
```

```bash
nvm install 24
```

**pnpm**:

```bash
npm install -g pnpm@12
```

**conda**, using Miniforge, installed to `~/miniforge3`:

```bash
curl -L -O "https://github.com/conda-forge/miniforge/releases/latest/download/Miniforge3-$(uname)-$(uname -m).sh"
```

```bash
bash Miniforge3-$(uname)-$(uname -m).sh -b -p ~/miniforge3 && rm Miniforge3-$(uname)-$(uname -m).sh
```

Check everything once; if each one prints a version number, you are set:

```bash
git --version && node --version && pnpm --version && ~/miniforge3/bin/conda --version
```

If something fails, see the official documentation: [nvm](https://github.com/nvm-sh/nvm), [pnpm](https://pnpm.io/installation), [Miniforge](https://github.com/conda-forge/miniforge).

## Step 3: Get the code

```bash
git clone https://github.com/finderlzy/cyrano.git cyrano
```

```bash
cd cyrano && pnpm install
```

Run all later commands in the repository root `cyrano`.

## Step 4: Prepare development materials

All materials go under `.cache/` in the repository root (this directory is not in version control): the GPT-SoVITS source and a fully installed environment, RVC's models and a few RVC-specific pip packages.

**GPT-SoVITS source**

Cyrano is adapted to a fixed version of GPT-SoVITS. Check out that version:

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS .cache/gsv/source
```

```bash
git -C .cache/gsv/source checkout b4570b876f5c086819ba84e3215472733c6a7b70
```

**Full GPT-SoVITS environment**, installed with GPT-SoVITS's official script. First create an empty Python 3.10 environment:

```bash
~/miniforge3/bin/conda create -y -p .cache/gsv/python python=3.10
```

Activate it, go into the source directory and run the official install script (it installs dependencies, pretrained models, the English pronunciation data and Japanese dictionary, and the vocal separation models; several GB to download):

```bash
source ~/miniforge3/bin/activate ./.cache/gsv/python
```

```bash
cd .cache/gsv/source && bash install.sh --device CU128 --source HF --download-uvr5 && cd -
```

In mainland China, replace `--source HF` with `--source HF-Mirror` or `--source ModelScope`.

**RVC models**, into `.cache/rvc/models`:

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

In mainland China, replace `huggingface.co` in the URLs with `hf-mirror.com`.

**RVC-specific pip packages**, downloaded per the lock file into `.cache/rvc/pip`:

```bash
.cache/gsv/python/bin/python -m pip download --no-deps -d .cache/rvc/pip -r packages/plugins/rvc/locks/rvc-cu128.pip.txt
```

## Step 5: Start the compute container

Build the development compute image (very small; it only uses base images already on your machine):

```bash
pnpm compute:build
```

Build the directory mounted into the container from your local environments:

```bash
pnpm compute:stage
```

Start the compute container (port 3300), then check what it mounted and whether each environment is complete:

```bash
pnpm compute:start
```

```bash
pnpm compute:check
```

## Step 6: Start the frontend and backend

```bash
pnpm dev
```

Open http://localhost:5173 in your browser. The backend is on port 3000 and connects to the compute container on port 3300 by default.

The deployed containers also use port 3000; stop them with `docker compose down` before developing.

## Step 7: Run the tests

```bash
pnpm test
```

Stop the compute container:

```bash
pnpm compute:stop
```
