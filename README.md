# Cyrano

English | [简体中文](README.zh-CN.md)

A video dubbing tool built on speech synthesis and voice conversion, so your favorite anime characters can voice your videos.

> [!WARNING]
> This project is still in development. Features and usage may change.

## What it does

- **Subtitle dubbing**: your video has no voice track. Import subtitles and synthesize each line in the character's voice
- **Voice dubbing**: your video has your own voice. Convert it into the character's voice; subtitles are recognized automatically
- **Train a character's voice**: upload the character's audio, clean and proofread it, then train a model; or import an existing model
- **Export**: the finished video, the dubbed audio track and the subtitle file

Besides videos, you can also give it just an audio clip of yourself reading (handled as voice dubbing), or a script (handled as subtitle dubbing). These have no picture, so only the dubbed audio track and subtitles are exported.

> [!CAUTION]
> You are responsible for obtaining the rights to your datasets. Do not train on unauthorized datasets! You bear full responsibility and all consequences for any problems caused by training on unauthorized datasets. The repository and its maintainers are not responsible.

## Deployment

The whole service runs in two Docker containers: the server container holds the web pages and your data, and the compute container uses the GPU for training and inference. Both images are published on Docker Hub (`finderlzy/cyrano-server`, `finderlzy/cyrano-compute`). Once your machine is ready, pull them and start; no need to download the code.

> [!NOTE]
> All commands in this document were checked on December 6, 2026. Installation commands come from each tool's official documentation. Commands may change as tools are updated; if something fails, follow the official documentation listed at the end of step 1.

### Step 1: Prepare the machine

**Requirements**

| Item | Requirement |
|---|---|
| OS | Ubuntu 22.04, 24.04 or 26.04 (x86_64); or Windows 10 22H2 / Windows 11, running inside Ubuntu on WSL2 |
| GPU | NVIDIA GPU, driver 570 or later |
| Container toolkit | NVIDIA Container Toolkit. Required for the default route; without it, follow the alternative in step 4, which needs Git, Node 24, pnpm and a clone of the whole repository |
| Disk | At least 40 GB free: the compute image is about 5.7 GB to download and about 18 GB unpacked, the server image is about 1 GB, all models together are about 8 GB, plus temporary space while pulling and building |

Ubuntu users see 1.1; Windows users see 1.2.

#### 1.1 Ubuntu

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

Log out and back in, then check. If you see Hello from Docker, it is installed:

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

An `unknown or invalid runtime name: nvidia` error means the toolkit is not installed properly or Docker was not restarted; reinstall this section and run `sudo systemctl restart docker`.

The default route requires the toolkit. If you do not want to install it, or cannot, go straight to "Without the Container Toolkit" in step 4; the cost is cloning the whole repository and installing Git, Node 24 and pnpm.

#### 1.2 Windows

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

**If a command fails, see the official documentation**: [NVIDIA drivers (Ubuntu)](https://documentation.ubuntu.com/server/how-to/graphics/install-nvidia-drivers/), [Docker](https://docs.docker.com/engine/install/ubuntu/), [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), [WSL](https://learn.microsoft.com/en-us/windows/wsl/install), [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/).

### Step 2: Get the compose file

The compose file `compose.yaml` says which two images to pull and how to start them. Create a directory for it; run all later commands in this directory:

```bash
mkdir -p ~/cyrano && cd ~/cyrano
```

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

### Step 3: Pull the images

```bash
docker compose pull
```

The compute image is about 5.7 GB to download; how long it takes depends on your connection. If it is interrupted, run it again; finished parts are not downloaded again.

**Mainland China**: Docker Hub cannot be reached directly from mainland China, so Docker must go through a proxy. If your proxy software runs in TUN (global) mode, nothing needs to be configured; otherwise configure it as below before pulling. Replace `<proxy>` with your proxy software's HTTP proxy address, such as `http://127.0.0.1:7890`.

On Ubuntu, configure the proxy for the Docker daemon:

```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
```

```bash
printf '[Service]\nEnvironment="HTTP_PROXY=<proxy>"\nEnvironment="HTTPS_PROXY=<proxy>"\n' | sudo tee /etc/systemd/system/docker.service.d/http-proxy.conf
```

```bash
sudo systemctl daemon-reload && sudo systemctl restart docker
```

On Windows, if your proxy software sets the system proxy, Docker Desktop picks it up by default and nothing needs to be configured. Otherwise set it in Docker Desktop's settings: Resources → Proxies, choose Manual configuration for Docker Desktop proxy, fill `<proxy>` into both the HTTP and HTTPS fields, and click Apply.

If it does not work, see the official documentation: [Docker daemon proxy](https://docs.docker.com/engine/daemon/proxy/), [Docker Desktop proxy settings](https://docs.docker.com/desktop/settings-and-maintenance/settings/).

### Step 4: Start

```bash
docker compose up -d
```

**Without the Container Toolkit** (Ubuntu only; Windows users can ignore this): use a tool in the repository to detect the host's GPU devices and generate an override file, then start with it. First follow steps 1 and 2 of [Build the images yourself](#build-the-images-yourself) to install the tools and get the code, then in the repository directory:

```bash
pnpm compose:devices
```

```bash
docker compose -f compose.yaml -f compose.devices.yaml up -d
```

### Step 5: Open the page

Open http://127.0.0.1:3000 in your browser. Go to the settings page and check the environments: if cleaning, GSV and RVC all show as ready, the deployment is done.

Models are not in the images. They are downloaded automatically the first time they are needed, and the progress shows in the task log. They can also be downloaded directly from mainland China.

### Everyday use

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

### Troubleshooting

| Symptom | Check first |
|---|---|
| The page does not open | `docker compose ps`: are both containers running |
| Environments are not ready | `docker compose logs compute` |
| Images cannot be pulled | In mainland China, Docker needs a proxy; see step 3 |
| No GPU inside the container | Driver version; on Ubuntu the Container Toolkit, or the override file from step 4; on Windows the WSL2 settings |

## Build the images yourself

Follow this section to build the images from source. The build commands also tag the images with the names in `compose.yaml`, so once built you can start directly in the repository directory without pulling.

### Step 1: Prepare the tools

First prepare the machine as in step 1 of [Deployment](#deployment). The tools below install the same way on Ubuntu and on Ubuntu in WSL2.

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

### Step 2: Get the code

```bash
git clone https://github.com/finderlzy/cyrano.git cyrano
```

```bash
cd cyrano && pnpm install
```

Run all later commands in the repository root `cyrano`.

### Step 3: Prepare the build materials

GPT-SoVITS in the compute container is not installed from the internet during the build; it is taken from a copy prepared on your machine. Prepare three things, all under `.cache/` in the repository root (this directory is not in version control).

**3.1 GPT-SoVITS source**

Cyrano is adapted to a fixed version of GPT-SoVITS. Check out that version:

```bash
git clone https://github.com/RVC-Boss/GPT-SoVITS .cache/gsv/source
```

```bash
git -C .cache/gsv/source checkout b4570b876f5c086819ba84e3215472733c6a7b70
```

Only the source is needed. Do not install it following GPT-SoVITS's instructions, and do not download its models; models are downloaded automatically the first time they are needed.

**3.2 Python 3.10 environment**

The build uses it to download pip packages, and the two data sets in the next step go inside it. An empty environment is enough:

```bash
~/miniforge3/bin/conda create -y -p .cache/gsv/python python=3.10 pip
```

**3.3 English pronunciation data and Japanese dictionary**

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

Don't worry about putting something in the wrong place: before building, step 4 checks each of these files and tells you exactly what is missing or wrong.

If you have already installed this version of GPT-SoVITS with its official script, you don't need to prepare again: when building, point `--models-from` to its source directory and `--python-from` to its conda environment, and use `--pip <conda env>/bin/python` when downloading pip packages.

### Step 4: Build the images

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

### Step 5: Start

In the repository directory:

```bash
docker compose up -d
```

Then continue from step 5 of [Deployment](#deployment). Everyday use is the same, run in the repository directory. To upgrade, pull the new code and redo step 4:

```bash
git pull && pnpm install
```

```bash
pnpm server:build && pnpm compute:wheels && pnpm compute:image
```

```bash
docker compose up -d
```

## Development

First follow steps 1 to 3 of [Build the images yourself](#build-the-images-yourself) to install the tools, get the code and prepare the materials. During development the frontend and backend run directly on your machine; only the compute container runs in Docker, with environments mounted from your machine. Run the commands below in the repository root.

### Step 1: Prepare development materials

Development needs more than deployment: a fully installed GPT-SoVITS environment, plus RVC's models and a few RVC-specific pip packages. The GPT-SoVITS source is the one checked out in step 3.1.

**Full GPT-SoVITS environment**. Step 3.2 created an empty environment; development needs one installed with GPT-SoVITS's official script. Delete the old one first:

```bash
rm -rf .cache/gsv/python
```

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

### Step 2: Start the compute container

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

### Step 3: Start the frontend and backend

```bash
pnpm dev
```

Open http://localhost:5173 in your browser. The backend is on port 3000 and connects to the compute container on port 3300 by default.

The deployed containers also use port 3000; stop them with `docker compose down` before developing.

### Step 4: Run the tests

```bash
pnpm test
```

Stop the compute container:

```bash
pnpm compute:stop
```

## Terms of use

Only train and dub with voices you have the right to use. Get the person's consent before using someone else's voice, and do not use generated content to impersonate or mislead others. Users bear all consequences of using this project.

## Acknowledgements

- [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS): speech synthesis, plus the vocal separation, dereverberation and recognition tools used for cleaning
- [Retrieval-based-Voice-Conversion-WebUI](https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI): voice conversion
- [FFmpeg](https://ffmpeg.org/): audio and video conversion and mixing
- [Cordis](https://github.com/cordiverse/cordis): plugin framework

## License

[MIT](LICENSE). Third-party projects used here each have their own licenses; see their repositories.
