# 新增团队

每个团队有自己的网址、账号、额度和数据，只看到分给它的服务器；我们仍像用普通服务器一样使用这些服务器。平台运维按下面的步骤开通，一共改三处配置。示例团队名 `vision`，服务器 `gpu-9`。

## 1. 节点（每台分给该团队的服务器）

安装配置里加一个 `team-vision` 档案：复制 `7IM` 那份，把 `root`、`workspacesRoot`、`datasetsRoot` 换成团队自己的目录，`directUpload`、`transferPeer`、`transferPeers` 设为 `null`。在 `authorizedKeys` 加一把新密钥（`"profile": "team-vision"`），再加一个 `storage-collect` 服务（`"profile": "team-vision"`）。然后重新安装节点。磁盘配额编号由安装器自动错开。

团队的任务只能读写自己目录下的数据集、项目和任务输出。调度器和显卡与我们共用。

装了团队档案的服务器归那个团队优先：安装器自动把我们自己的档案标为借用，我们的任务随时给他们让卡。团队页面不显示借用的任务；直接登录服务器用 `nvidia-smi` 仍能看到。

## 2. VPS 执行桥

团队用自己的密钥连节点，所以要多一个执行桥：复制 `/etc/stargate/vps.json` 为 `/etc/stargate/team-vision.json`，改成新密钥的凭据目录、只列该团队的服务器，socket 换成 `/run/amax-console-executor/team-vision.sock`；再复制 `stargate-direct-node.service`，换名并加 `Environment=STARGATE_VPS_CONFIG=/etc/stargate/team-vision.json`，私有运行目录也换名。状态采集沿用现有的采集器。

## 3. 门户

在门户数据目录（`/data`）写 `teams.json`，重启门户：

```json
[{"id": "vision", "origin": "https://vision.example.com", "machines": ["gpu-9"], "bridgeSocket": "/run/amax-console-executor/team-vision.sock"}]
```

`origin` 的域名要解析到同一台反向代理，转给门户。首次启动会生成 `/data/teams/vision/bootstrap.json`，里面是平台运维的 `admin` 账号；用它登录，创建团队自己的管理员，再由他们发邀请码。没有 `teams.json` 时只有我们自己的门户。

团队门户启动失败（例如缺少 `bridgeSocket`）只写日志，不影响我们的门户。数据在 `/data/teams/vision/`，备份时一并备份。
