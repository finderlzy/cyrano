# 计算容器的镜像：接收计算任务的程序和环境清单。
# 环境放在 /opt/cyrano/envs/<名字>/{python,root}；本机开发时由 compute:start 只读挂进来。
# 只用本机已有的两个基础镜像，构建时不下载任何东西。
# curl 只在正式的计算镜像里有（排错时试网络用）；这个开发用的小镜像不联网，没有它。
FROM node:24-slim AS node

FROM ubuntu:24.04
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN mkdir -p /opt/cyrano/envs /var/cyrano/work /var/cyrano/cache
COPY agent.mjs environments.json /opt/cyrano/
ENV CYRANO_COMPUTE_ENVIRONMENTS=/opt/cyrano/environments.json \
    CYRANO_COMPUTE_WORK=/var/cyrano/work \
    CYRANO_COMPUTE_CACHE=/var/cyrano/cache \
    CYRANO_COMPUTE_PORT=3300 \
    LANG=C.UTF-8
EXPOSE 3300
CMD ["node", "/opt/cyrano/agent.mjs"]
