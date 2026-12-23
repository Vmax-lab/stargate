# 官方镜像从 ECR Public 的 Docker 官方镜像库拉（与 Docker Hub 同一内容、同一 digest）：Docker Hub 对匿名拉取按 IP 限次，CI 共享出口常被 429。
FROM public.ecr.aws/docker/library/python:3.13-bookworm
COPY gpus.json /etc/gray-sim/gpus.json
RUN git --version
