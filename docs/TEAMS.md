# 新增团队

每个团队有自己的网址、账号、额度和数据，只看到分给它的服务器。这些服务器对我们只能借用：只有我们的平台管理员看得到，用 `gpuctl borrow` 或网页的“其他团队”分组提交，普通成员看不到。平台运维按下面的步骤开通，一共改三处配置。示例团队名 `vision`，服务器 `gpu-9`，我们的主站是 `https://gpu.example.com`，团队网址是主站下的 `https://gpu.example.com/vision`。

## 0. 服务器还没接入平台时

先照现有节点准备好数据盘、平台账号和容器工具（多块数据盘用 LVM 线性拼成一个卷，不做 RAID，开项目配额后只挂一个挂载点），再把服务器加入 VPS 所在的 tailscale 网络：执行桥、采集器和发布通道都只能直连节点，不经跳板。我们的管理员借用时也要往这台传文件，所以也照现有节点配好我们的直连文件通道和服务器间传输；不配的话项目文件只能经 VPS，数据集传不进去。然后：

- 节点上装发布接收入口和 sudoers 规则，写私有安装配置，加上发布公钥；
- VPS 的 `nodes.json`、`node-ssh.conf` 和对应的 `known_hosts` 加上这台；
- GitHub production 的 `DEPLOY_MACHINES` 加上机器 ID；
- 门户的私有 `machines.js` 加上这台，我们的执行桥和采集器的机器清单也加上。

显卡要开常驻模式（`nvidia-persistenced --persistence-mode`，开机自启）：平台每隔几秒读一次显卡，不开常驻模式时显卡会反复初始化，读数变慢，新一代显卡还可能掉卡。不要随手开 MIG（`nvidia-smi -mig 1`）：开了的卡平台不调度整卡。要提供「半张卡」，管理员先用 root 把卡切好（6000D：`nvidia-smi mig -i 卡号 -cgi 9,9 -C`，切成两个 `1g.42gb`），再在节点安装配置的 `gpuq` 里加 `"mig": {"manual_gpu_uuids": ["GPU-…"]}` 列出这些卡并重新安装；平台只往现成的切片上派任务，不建、不删、不切换。没列出的切分卡照旧不调度。

也可以让平台按需切分（目前只给 6000D 这类一张卡切两个 `1g.42gb` 的服务器开）：把卡列在 `"mig": {"auto_gpu_uuids": ["GPU-…"]}`，卡要先是整卡、不在 `manual_gpu_uuids` 里。重新安装节点时，安装器装上 root 小助手 `/usr/local/sbin/stargate-mig`、卡清单 `/etc/stargate/mig-cards.json`，以及一条只允许平台账号免密运行这个小助手的 sudoers 规则（先用 visudo 检查）；小助手只能对清单里的卡开关 MIG、建删切片，参数固定。之后有半卡任务而没有空切片时，平台挑编号最大的空闲整卡切开；整卡任务要用时再切回（等切片任务结束，或按优先级成组让出），一张卡两次切换至少隔 2 分钟，空着的切分卡 30 分钟没人要也切回。节点上用 `gpu mig status` 看各卡现状，`gpu mig off 卡号` 切回整卡，`gpu mig manual 卡号` 交给人工处理（平台不再切换），`gpu mig auto 卡号` 交还平台；连续出错 3 次的卡停下，等管理员看过再 `auto`。不列卡时不装 sudoers 规则，之前装过的会被清空。

下一次带节点改动的自动上线会给它装节点程序；不想等就在 Actions 手动运行 deploy，填 main 上已通过检查的提交并勾选 `all_nodes`。调度器第一次启动时只观察不派任务，核对无误后在节点上用 `gpu set-mode --active` 打开。

## 1. 节点（每台分给该团队的服务器）

安装配置里加一个 `team-vision` 档案：复制 `7IM` 那份，把 `root`、`workspacesRoot`、`datasetsRoot` 换成团队自己的目录，`transferPeer`、`transferPeers` 设为 `null`。在 `authorizedKeys` 加一把新密钥（`"profile": "team-vision"`），再加一个 `storage-collect` 服务（`"profile": "team-vision"`）。然后重新安装节点。磁盘配额编号由安装器自动错开。

团队成员上传下载项目文件、数据集和任务输出，走团队自己的直连文件通道。档案的 `directUpload` 写：

- `bind`、`port`：监听地址和端口，端口不能和这台上我们的文件通道重复；
- `endpoint`：团队成员电脑能直连的 `https://` 地址，带端口；
- `certificate`、`privateKey`：这个地址的证书和私钥，证书要浏览器认；
- `allowedOrigins`：`["https://gpu.example.com"]`，即主站地址，不带路径：浏览器只发协议、域名和端口；
- `personalFiles`：`{"portalOrigin": "https://gpu.example.com/vision"}`，即带路径的团队网址，通道凭它核对登录。

再加一个服务 `{"name": "team-vision-files.service", "profile": "team-vision", "action": "--direct-upload-daemon"}`。没配 `directUpload` 时，团队网站的上传下载会提示“这台服务器还没开直连文件通道”。

团队的任务只能读写自己目录下的数据集、项目和任务输出。调度器和显卡与我们共用。

装了团队档案的服务器归那个团队优先：安装器自动把我们自己的档案标为借用。节点只接受标明借用的新任务和终端，调度器把借用任务固定为最低优先级、随时给他们让卡，借用任务之间可以共用一张卡，但不和团队的任务共用。团队页面不显示借用的任务；直接登录服务器用 `nvidia-smi` 仍能看到。

## 2. VPS 执行桥

团队用自己的密钥连节点，所以要多一个执行桥：复制 `/etc/stargate/vps.json` 为 `/etc/stargate/team-vision.json`，改成新密钥的凭据目录、只列该团队的服务器，socket 换成 `/run/amax-console-executor/team-vision.sock`；再复制 `stargate-direct-node.service`，换名并加 `Environment=STARGATE_VPS_CONFIG=/etc/stargate/team-vision.json`，私有运行目录也换名。状态采集沿用现有的采集器。

## 3. 门户

在门户数据目录（`/data`）写 `teams.json`，重启门户：

```json
[{"id": "vision", "origin": "https://gpu.example.com/vision", "machines": ["gpu-9"], "bridgeSocket": "/executor/team-vision.sock",
  "directUploadOrigins": ["https://gpu-9.vision.example.com:8443"]}]
```

`origin` 写主站地址加一段路径，团队就挂在主站下面，不用新域名、DNS 和证书。路径只能是一段，由小写字母、数字和 `-` 组成，最长 32 个字符；不能和主站已用的路径重名（`api`、`auth`、`guide`、`workshop`、`community`、`healthz`、`vendor`、`themes`、`enter`、`home` 等；已经用了 `enter` 或 `home` 的团队要换路径）。打开 `https://gpu.example.com/vision` 会跳到 `/vision/`。同一域名下的各团队和主站各用各的登录，互不通用。

`directUploadOrigins` 列出该团队各服务器文件通道的 `endpoint`，团队网站只允许浏览器连这些地址。`bridgeSocket` 写门户容器里看到的路径，和我们自己的 `EXECUTOR_SOCKET` 在同一个目录；这里假定宿主的 `/run/amax-console-executor` 挂在容器的 `/executor`。

团队成员从团队网址安装的 gpuctl 自带这个地址；手动指定时写完整网址，例如 `gpuctl login NAME --url https://gpu.example.com/vision`。旧版 gpuctl 不认带路径的地址，从团队网址重新安装即可。

我们自己的成员也要一个路径，在 `teams.json` 里加一行 `{"id": "ours", "origin": "https://gpu.example.com/ours", "home": true}`：打开 `/ours` 进入我们的登录，已登录的直接回主站根地址，看到什么仍按账号决定（成员只看到我们的服务器，管理员看到全部）。这一行只能用主站自己的域名，路径规则同上，不能和团队重名。

主站下有团队路径时，主站根地址对没登录我们网站的访客只是一个中立的入口：输入团队代码（团队网址最后一段；我们自己的代码就是上面这行 `home` 的路径，不配这行，我们的成员在入口就没有代码可填）进入对应团队的登录，不显示任何团队名、我们的登录或指南；我们的指南也只给登录后的成员看。浏览器在某个团队登录过，以后打开根地址直接进那个团队的登录；团队登录页的「换个团队」回到入口。统一门户上 AMAX 图标的入口地址设为主站的 `/auth/login`，已登录直接进，没登录走统一登录，不经过入口。

我们的平台管理员在头像菜单的「进入团队」进入主站下的每个团队网站（菜单显示 `teams.json` 里可选的 `name`，没填时显示团队代码），用的是该团队首次启动时生成的 `admin` 账号；团队里头像菜单的「返回主站」回到我们的网站。这样进去的网页登录只在本人仍以管理员身份登录我们网站时有效，退出我们的网站或不再是管理员，下一次请求就失效；我们的账号服务暂时连不上时只暂停，不失效。团队自己的管理员不能停用、降级、删除这个账号或改它的密码；只有用这个账号进去的人能改它的密码，改后它的全部登录失效。「进入团队」提示这个账号不可用时，请团队管理员在管理台把 `admin` 重新启用或设回管理员。独立域名的团队收不到我们网站的登录，从这里进去仍要用 `bootstrap.json` 里的密码登录。

也可以给团队一个独立域名：`"origin": "https://vision.example.com"`。这个域名要解析到同一台反向代理、配好证书，转给门户；节点的 `allowedOrigins` 和 `portalOrigin` 都写这个域名。

团队网站的 `/guide` 是另一份精简指南（`docs/TEAM_GUIDE.md`），只讲团队成员自己的用法。

首次启动会生成 `/data/teams/vision/bootstrap.json`，里面是平台运维的 `admin` 账号；我们的管理员从「进入团队」进去（独立域名的团队用这个文件里的密码登录；主站路径下的团队不接受这个账号单独用密码登录，网页和命令行都一样），创建团队自己的管理员，再由他们发邀请码。没有 `teams.json` 时只有我们自己的门户。

团队门户启动失败（例如缺少 `bridgeSocket`、路径重名或格式不对）只写日志，不影响我们的门户。数据在 `/data/teams/vision/`，备份时一并备份。
