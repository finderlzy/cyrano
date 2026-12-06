# 服务器容器的镜像：页面、宿主、数据库、宿主用的 ffmpeg。
# 不放三份环境和模型（在计算容器里），不放用户数据（在 /data 卷里）。
# 构建上下文是仓库根目录：docker build -f packages/server-image/Dockerfile -t cyrano-server:latest .
# 只用本机已有的基础镜像 node:24-slim；npm 包和 ffmpeg 构建时从软件源取，可用构建参数换成国内镜像。

# 一、宿主要的依赖（含运行宿主的 tsx），不含前端的构建工具。
FROM node:24-slim AS host
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /srv/cyrano
COPY . .
RUN pnpm config set registry ${NPM_REGISTRY} \
 && pnpm install --frozen-lockfile --filter "@cyrano/host..."

# 二、前端页面。
FROM node:24-slim AS web
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /srv/cyrano
COPY . .
RUN pnpm config set registry ${NPM_REGISTRY} \
 && pnpm install --frozen-lockfile --filter "@cyrano/web..." \
 && pnpm --filter @cyrano/web build

# 三、运行。仓库的目录布局原样保留：插件的脚本和环境定义按相对位置找。
FROM node:24-slim
# 国内可以把软件源换成镜像：--build-arg APT_MIRROR=https://mirrors.tuna.tsinghua.edu.cn
ARG APT_MIRROR=
RUN if [ -n "$APT_MIRROR" ]; then sed -i "s#http://deb.debian.org#${APT_MIRROR}#g" /etc/apt/sources.list.d/debian.sources; fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=host /srv/cyrano /srv/cyrano
COPY --from=web /srv/cyrano/apps/web/dist /srv/cyrano/apps/web/dist
RUN mkdir -p /data /var/cyrano/work && chown node:node /data /var/cyrano/work
ENV CYRANO_HOST=0.0.0.0 \
    CYRANO_PORT=3000 \
    CYRANO_DATA_DIR=/data \
    CYRANO_WORK_DIR=/var/cyrano/work \
    CYRANO_WEB_DIST=/srv/cyrano/apps/web/dist
VOLUME ["/data"]
USER node
WORKDIR /srv/cyrano/packages/host
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/bootstrap').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node_modules/.bin/tsx", "src/main.ts"]
