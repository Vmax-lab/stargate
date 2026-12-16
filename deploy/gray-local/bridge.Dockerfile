# 官方镜像从 ECR Public 的 Docker 官方镜像库拉（与 Docker Hub 同一内容、同一 digest）：Docker Hub 对匿名拉取按 IP 限次，CI 共享出口常被 429。
FROM public.ecr.aws/docker/library/debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 openssh-client ca-certificates git && rm -rf /var/lib/apt/lists/*
COPY deploy/vps/ /opt/stargate-vps/
COPY deploy/gray-local/bridge-entrypoint.sh /usr/local/bin/gray-bridge
ENTRYPOINT ["/bin/sh", "/usr/local/bin/gray-bridge"]
