// 构建镜像用到的外部工具，版本和校验值锁死。升级只改这里。
// micromamba 只用来在镜像构建时按锁定文件建 Python 环境，不进最终镜像。
export const MICROMAMBA = {
  version: '2.10.0',
  url: 'https://github.com/mamba-org/micromamba-releases/releases/download/2.10.0-0/micromamba-linux-64',
  size: 19028608,
  sha256: '701f39c06f8e6a670a0e186c8479b9e5c0502a2f0cda6cef65d83bdd2875e8bd',
}

/** 软件源的官方地址。换成镜像只发生在下载和构建时，定义和锁定文件里始终是官方形式。 */
export const OFFICIAL = {
  pypi: 'https://pypi.org/simple',
  condaForge: 'https://conda.anaconda.org/conda-forge',
}
