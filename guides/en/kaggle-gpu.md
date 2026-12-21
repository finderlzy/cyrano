# Deploy with Kaggle's GPU

English | [简体中文](../zh/kaggle-gpu.md) | [Back to README](../../README.md)

Only the server container runs on your computer. The compute side runs on Kaggle's free GPU, and the two connect through an https address opened on the Kaggle side.

> [!NOTE]
> This guide was checked on December 7, 2026. Installation commands come from each tool's official documentation, and the Kaggle steps from Kaggle's official documentation. Tools and web pages may change; if something fails, follow the official documentation.

## Step 1: Install Docker

You do not need the GPU driver or the NVIDIA Container Toolkit.

| Item | Requirement |
|---|---|
| OS | Ubuntu 22.04, 24.04 or 26.04 (x86_64); Arch Linux (x86_64); or Windows 10 22H2 / Windows 11, running inside Ubuntu on WSL2 |
| Disk | At least 5 GB free: the server image is about 1 GB, plus your data |

Open the section for your system.

<details>
<summary>Ubuntu</summary>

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

</details>

<details>
<summary>Windows (WSL2)</summary>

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

</details>

<details>
<summary>Arch Linux</summary>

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

</details>

**If a command fails, see the official documentation**: [Docker](https://docs.docker.com/engine/install/ubuntu/), [WSL](https://learn.microsoft.com/en-us/windows/wsl/install), [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), [Arch Wiki: Docker](https://wiki.archlinux.org/title/Docker).

## Step 2: Start the server container

**Get the compose file**. Create a directory for it; run all later commands in this directory:

```bash
mkdir -p ~/cyrano && cd ~/cyrano
```

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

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

**Pull and start only the server container** (about 1 GB):

```bash
docker compose pull server
```

```bash
docker compose up -d --no-deps server
```

Keep `--no-deps`: without it the compute container starts too, which fails on a computer without a GPU.

Open http://127.0.0.1:3000 in your browser. There is no compute side yet, so the page stays on the settings page saying it cannot reach the compute side. That is expected.

## Step 3: Prepare a Kaggle account

Sign up at [kaggle.com](https://www.kaggle.com), then verify your phone number in your account Settings. Without phone verification, notebooks cannot access the internet or use a GPU.

You will import two notebooks: one prepares the models (run once), the other is the compute side (start it each time you use Cyrano). You import them by pasting an address; no download needed.

## Step 4: Prepare the models (once)

All models together are about 8 GB. One notebook downloads them and stores them on Kaggle, so the compute side uses them directly instead of downloading every time.

1. On Kaggle, click **Create** → **New Notebook** to open the notebook editor.
2. Menu **File** → **Import Notebook**, choose **Link**, paste the address below and click **Import**:

   ```
   https://raw.githubusercontent.com/finderlzy/cyrano/main/kaggle/cyrano-models.ipynb
   ```

   Then rename it (title at the top left) to something easy to find, such as `cyrano-models`; the next step searches for it by name.
3. In **Settings** → **Session options** on the right: set **Accelerator** to **None** (it only downloads, so it does not need or spend GPU time); make sure **Internet** is on.
4. Click **Save Version** at the top right, choose **Save & Run All**, then **Save**. It runs from top to bottom in the background; you can close the page.
5. Wait for it to finish. **Active Events** at the bottom left shows it running; once it finishes, the run's output is saved. It must finish normally: a run stopped halfway does not keep the models, so run it again.

## Step 5: Start the compute side

1. Again **Create** → **New Notebook**, then **File** → **Import Notebook**, choose **Link**, paste the address below and click **Import**:

   ```
   https://raw.githubusercontent.com/finderlzy/cyrano/main/kaggle/cyrano-compute.ipynb
   ```
2. In **Settings** → **Session options**: set **Accelerator** to **GPU T4 x2**. Do not choose P100; the PyTorch used by the compute side does not support it. Make sure **Internet** is on.
3. In **Input** on the right, click **Add Input**, search for the notebook from step 4 and add its output.
4. **Save Version** → **Save & Run All** → **Save**.
5. In **Active Events** at the bottom left, open this run and view its log. After a few minutes (it first fetches the compute program and starts it) these two lines appear:

   ```
   计算端地址（整串复制，包括 # 和后面的口令）：
   https://xxxx.trycloudflare.com#xxxxxxxx
   ```

   The first line says "compute address (copy the whole string, including # and the token after it)". Copy the whole second line, including `#` and the token after it.

The notebook's last cell keeps running, so the compute side stays up until you stop it or it reaches Kaggle's 12-hour limit.

## Step 6: Put the address into the settings page

Back on the settings page at http://127.0.0.1:3000, click "修改地址" (change address) next to "计算端地址" (compute address), paste the whole string and click "保存" (save). When it shows "已保存，连上了" (saved, connected) and cleaning, GSV and RVC all show ready, you are set. The change takes effect immediately; no need to restart the server container.

Right after starting, the compute side checks the GPU, which takes up to a minute. Tasks started during the check wait for it to finish, and the compute side's status is shown next to the task buttons.

## Stop it when done

- **Always stop the run when you are done**: find it in **Active Events** and stop it. Otherwise it runs until the 12-hour limit and wastes your weekly GPU time. Make sure no task is running before you stop it.
- **Do not share the address**, and do not make the two notebooks or their runs public. The address carries the token; anyone who has it can run programs on that machine.
- Trained models and dubbing projects are stored on your own computer and are not lost when Kaggle stops.
- The address is different every time. Next time, open the compute notebook, **Save Version** → **Save & Run All** again, and paste the new address into the settings page.

## Everyday use

Run these in the directory that holds `compose.yaml`.

| Task | Command |
|---|---|
| Stop | `docker compose down` |
| Start again | `docker compose up -d --no-deps server` |
| View logs | `docker compose logs server` |

**Upgrade**: download the new `compose.yaml`, then pull and start the server container:

```bash
curl -L -o compose.yaml https://github.com/finderlzy/cyrano/raw/main/compose.yaml
```

```bash
docker compose pull server && docker compose up -d --no-deps server
```

Then, in each of your two Kaggle notebooks, run **File** → **Import Notebook** → **Link** once with the same address to replace it with the new one. Each notebook names the compute version it fetches, which must match the server container. Models added in the new version are downloaded by the compute side when first needed; to save that time, run the model notebook again.

## Troubleshooting

| Symptom | Check first |
|---|---|
| Settings page cannot connect | Whether the Kaggle run is still running (Active Events); whether you pasted this run's new address |
| Says a token is needed or the token is wrong | The `#` and the token after it were left out; copy the whole string from the log again |
| The address never appears in the log | Internet is off (phone not verified), or the end of the log shows an error |
| Everything runs on the CPU and is slow | Whether Accelerator is GPU T4 x2. If the environment page says the GPU driver cannot be found, add a cell in the notebook running `!find / -name 'libcuda.so.1' 2>/dev/null`, remove the trailing `/libcuda.so.1` from the output, change `ck.start_agent()` to `ck.start_agent(driver_dir='/that/directory')`, and run again |
| Importing by address fails | Upload the file instead: open the page of the [model notebook](https://github.com/finderlzy/cyrano/blob/main/kaggle/cyrano-models.ipynb) or the [compute notebook](https://github.com/finderlzy/cyrano/blob/main/kaggle/cyrano-compute.ipynb), click the download button (Download raw file) at the top right, then upload it under **File** in **Import Notebook** |
| Models are downloaded every time | Whether step 5 added the model notebook's output under Input; whether the model run finished normally |
