# Build the images yourself

English | [简体中文](../zh/build.md) | [Back to README](../../README.md)

Follow this guide to build the images from source. The build commands also tag the images with the names in `compose.yaml`, so once built you can start directly in the repository directory without pulling.

> [!NOTE]
> All commands in this guide were checked on December 6, 2026. Installation commands come from each tool's official documentation. Commands may change as tools are updated; if something fails, follow the official documentation listed at the end of step 1.

## Step 1: Prepare the machine

**Requirements**

| Item | Requirement |
|---|---|
| OS | Ubuntu 22.04, 24.04 or 26.04 (x86_64); Arch Linux (x86_64); or Windows 10 22H2 / Windows 11, running inside Ubuntu on WSL2 |
| GPU | NVIDIA GPU, driver 570 or later |
| Container toolkit | NVIDIA Container Toolkit. Optional: without it, start with an override file in step 6 |
| Disk | At least 60 GB free: pip packages about 4.5 GB, GPT-SoVITS source and Python environment a few GB, the built compute image about 18 GB, all models about 8 GB, plus temporary space while building |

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

If you do not want to install it, or cannot, start with an override file in step 6 instead.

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

## Step 4: Prepare the build materials

GPT-SoVITS in the compute container is not installed from the internet during the build; it is taken from a copy prepared on your machine. Prepare three things, all under `.cache/` in the repository root (this directory is not in version control).

**4.1 GPT-SoVITS source**

Cyrano is adapted to a fixed version of GPT-SoVITS. Check out that version:

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS .cache/gsv/source
```

```bash
git -C .cache/gsv/source checkout b4570b876f5c086819ba84e3215472733c6a7b70
```

Only the source is needed. Do not install it following GPT-SoVITS's instructions, and do not download its models; models are downloaded automatically the first time they are needed.

**4.2 Python 3.10 environment**

The build uses it to download pip packages, and the two data sets in the next step go inside it. An empty environment is enough:

```bash
~/miniforge3/bin/conda create -y -p .cache/gsv/python python=3.10 pip
```

**4.3 English pronunciation data and Japanese dictionary**

GPT-SoVITS needs these for English and Japanese. They are small (about 10 MB and 24 MB) and go into the image. In mainland China, replace `huggingface.co` in the URLs below with `hf-mirror.com`.

English pronunciation data, extracted to the environment root:

```bash
curl -L -o .cache/nltk_data.zip https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main/nltk_data.zip
```

```bash
unzip -q -o .cache/nltk_data.zip -d .cache/gsv/python && rm .cache/nltk_data.zip
```

Japanese dictionary, extracted to the pyopenjtalk directory:

```bash
curl -L -o .cache/open_jtalk.tar.gz https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main/open_jtalk_dic_utf_8-1.11.tar.gz
```

```bash
mkdir -p .cache/gsv/python/lib/python3.10/site-packages/pyopenjtalk
```

```bash
tar -xzf .cache/open_jtalk.tar.gz -C .cache/gsv/python/lib/python3.10/site-packages/pyopenjtalk && rm .cache/open_jtalk.tar.gz
```

**When done**, `.cache/` should look like this:

```
.cache/
└── gsv/
    ├── source/                 GPT-SoVITS source
    └── python/                 Python 3.10 environment
        ├── nltk_data/          English pronunciation data
        └── lib/python3.10/site-packages/pyopenjtalk/
            └── open_jtalk_dic_utf_8-1.11/   Japanese dictionary
```

Don't worry about putting something in the wrong place: before building, step 5 checks each of these files and tells you exactly what is missing or wrong.

If you have already installed this version of GPT-SoVITS with its official script, you don't need to prepare again: when building, point `--models-from` to its source directory and `--python-from` to its conda environment, and use `--pip <conda env>/bin/python` when downloading pip packages.

## Step 5: Build the images

Run these in order, waiting for each one to finish:

```bash
pnpm server:build
```

```bash
pnpm compute:wheels
```

```bash
pnpm compute:image
```

The first builds the server image; the second downloads the pip packages the compute container needs (about 4.5 GB); the third checks the materials first, tells you exactly what is missing, and builds the compute image once the check passes. The third needs the network to install curl into the compute image (for trying connections inside the container when debugging); everything else comes from the local materials.

If downloads are slow in mainland China, switch to domestic mirrors. The ones below are USTC and npmmirror; other mirrors work too. `--apt` must use an http address: the image has no root certificates before packages are installed, so https fails; the packages themselves are signature-checked.

```bash
pnpm server:build -- --npm https://registry.npmmirror.com --apt http://mirrors.ustc.edu.cn
```

```bash
pnpm compute:wheels -- --pypi https://mirrors.ustc.edu.cn/pypi/simple
```

```bash
pnpm compute:image -- --conda-mirror https://mirrors.ustc.edu.cn/anaconda/cloud/conda-forge --apt http://mirrors.ustc.edu.cn
```

## Step 6: Start

In the repository directory:

```bash
docker compose up -d
```

Without the Container Toolkit (Ubuntu and Arch Linux; Windows users can ignore this), generate an override file and start with it:

```bash
pnpm compose:devices
```

```bash
docker compose -f compose.yaml -f compose.devices.yaml up -d
```

Open http://127.0.0.1:3000 in your browser. Go to the settings page and check the environments: if cleaning, GSV and RVC all show as ready, you are done. Models are not in the images; they are downloaded automatically the first time they are needed, and the progress shows in the task log.

Stop with `docker compose down` and start again with `docker compose up -d`, both in the repository directory. Your data is in the Docker named volume `cyrano-data` and survives stops and restarts. Do **not** use `docker compose down -v`, which deletes the volume too.

To upgrade, pull the new code and redo step 5:

```bash
git pull && pnpm install
```

```bash
pnpm server:build && pnpm compute:wheels && pnpm compute:image
```

```bash
docker compose up -d
```
