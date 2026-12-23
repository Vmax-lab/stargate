# 新增团队

每个团队有自己的域名、账号、额度和数据，只看到分给它的服务器。所有团队和我们的主站由同一个门户进程提供，浏览器按域名把它们完全分开（登录、存储和页面互不相通）；主站只属于我们自己。分给团队的服务器对我们只能借用：只有我们的平台管理员能在网页服务器选择的“其他团队”分组里看到它们，用 `gpuctl borrow` 或在那里提交；主站算力页不显示这些服务器，普通成员看不到。

示例：我们的主站 `https://gpu.example.com`，团队名 `vision`，团队网址 `https://vision.amax.example.com`，服务器 `node-example`。泛域名和证书只配一次（第 3 节），以后每加一个团队只改节点档案、执行桥和 `teams.json` 一行。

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
- `allowedOrigins`：`["https://vision.amax.example.com"]`，即团队网址；
- `personalFiles`：`{"portalOrigin": "https://vision.amax.example.com"}`，也是团队网址，通道凭它核对登录。

再加一个服务 `{"name": "team-vision-files.service", "profile": "team-vision", "action": "--direct-upload-daemon"}`。没配 `directUpload` 时，团队网站的上传下载会提示“这台服务器还没开直连文件通道”。

团队的任务只能读写自己目录下的数据集、项目和任务输出。调度器和显卡与我们共用。

装了团队档案的服务器归那个团队优先：安装器自动把我们自己的档案标为借用。节点只接受标明借用的新任务和终端，调度器把借用任务固定为最低优先级、随时给他们让卡，借用任务之间可以共用一张卡，但不和团队的任务共用。团队站的算力页、卡位详情、任务页「全部」、新建任务的选卡区和 `gpuctl queue` 会标出「借用」。仅限已开通该服务器的成员和管理员查看。借用人只显示名字，取不到时显示「平台管理员」。不提供主站账号、命令、日志、项目、文件、输出、终端或任务操作。未开通成员的匿名忙碌或指标视图保持不变。

蓝色标出借用中的卡，计入使用中，同一张卡上的两项借用只算一张。已开通的服务器上，空闲卡也显示实测读数。半卡按切片列出，读不到的利用率显示未知。让位收尾仍占着的卡继续显示借用。交还后或只在排队时，借用任务不显示，也不计入团队排队数。团队可照常指定或自动选卡，可收回的卡仍参与选机，额度和队列只按团队自己的任务计算。

## 2. VPS 执行桥

团队用自己的密钥连节点，所以要多一个执行桥：复制 `/etc/stargate/vps.json` 为 `/etc/stargate/team-vision.json`，改成新密钥的凭据目录、只列该团队的服务器，socket 换成 `/run/amax-console-executor/team-vision.sock`；再复制 `stargate-direct-node.service`，换名并加 `Environment=STARGATE_VPS_CONFIG=/etc/stargate/team-vision.json`，私有运行目录也换名。状态采集沿用现有的采集器。

## 3. 域名与证书（只做一次）

- DNS 加一条泛域名 `*.amax.example.com`，指向主站所在的反向代理（和主站同一个地址）。团队域名要和主站在同一个主域名下（都在 `example.com` 下）：团队的登录 cookie 只在同一主域名内跳转时带上，否则「进入团队」后第一次打开会像没登录。
- Caddy 按需签证书：有人第一次打开某个团队域名时才申请，申请前先问门户这个名字是不是主站或 `teams.json` 里的团队，不是就不签。在全局配置加 `on_demand_tls`，再把泛域名加进主站现有的站点块，块里加 `tls { on_demand }`，原有的 `reverse_proxy` 不动：

```caddyfile
{
	on_demand_tls {
		ask http://<portal-container>:8080/internal/tls-ask
	}
}

gpu.example.com, *.amax.example.com {
	tls {
		on_demand
	}
	reverse_proxy …   # 主站原有的这一行，不改
}
```

`<portal-container>` 是门户容器名，Caddy 经容器网络直接问它。泛域名一定写进主站那个站点块，和主站共用同一个 `reverse_proxy`：自动上线要求指向门户的 `reverse_proxy` 只有一处，另开一个站点块会让上线停下。`/internal/tls-ask` 只回答 Caddy 经容器网络直接来问的请求：经 Caddy 转发进来的请求总带着 `X-Forwarded-For`，不论用主站、团队还是泛域名下随便编的名字，都按普通请求处理，得到 403 或 404。所以不要在 `reverse_proxy` 里去掉 `X-Forwarded-*` 头。Caddy 2.7 以后也可以把 `ask` 写成 `permission http { endpoint … }`，意思一样。

## 4. 门户

在门户数据目录（`/data`）的 `teams.json` 加一行，重启门户：

```json
[{"id": "vision", "name": "视觉组", "origin": "https://vision.amax.example.com", "machines": ["node-example"], "bridgeSocket": "/executor/team-vision.sock",
  "directUploadOrigins": ["https://node-example.vision.example.com:8443"]}]
```

- `id`：只用字母、数字、`_` 和 `-`，不能重复；数据放在 `/data/teams/<id>/`，以后不要改。
- `name`：可选。填了以后，团队成员在页头、登录页和账号菜单里看到这个名字；我们的管理员在「进入团队」菜单里也看到它。不填时，团队网站上不显示团队名，退出范围写「只退出这个团队站。」；管理员菜单里显示 `id`。
- `origin`：团队自己的 `https://` 域名，不带路径。不能和主站或别的团队同名，只差端口也算同名（浏览器的登录 cookie 不分端口）。
- `directUploadOrigins`：该团队各服务器文件通道的 `endpoint`，团队网站只允许浏览器连这些地址。
- `bridgeSocket`：门户容器里看到的执行桥路径，和我们自己的 `EXECUTOR_SOCKET` 在同一个目录；这里假定宿主的 `/run/amax-console-executor` 挂在容器的 `/executor`。

主站也可以有一个显示名：在同一个数据目录放 `site.json`，写 `{"name": "示例课题组"}`（1 到 40 个字），重启门户。名字显示在字标旁、登录页和账号菜单的身份行（例如「示例课题组 · 成员 · 已开通 4 台」），以及已退出页的字标行；退出范围的说明不变。没有这个文件时不显示名字。文件读不了或格式不对时，门户照常启动、不显示名字，并在日志里写明原因。

`origin` 不是 `https://`、带路径、和主站或别的团队同名、`id` 不合规定，或者某一行带 `home`，门户直接拒绝启动并在日志里说明是哪一行；自动上线因此停在上一版，改好 `teams.json` 再上线。只缺 `bridgeSocket` 或团队门户自己启动失败时，只跳过这个团队并写日志，不影响我们的门户。

团队网站的 `/guide` 是另一份精简指南（`docs/TEAM_GUIDE.md`），只讲团队成员自己的用法，不提我们的主站。团队成员从团队网址安装的 gpuctl 自带这个地址；手动指定时写 `gpuctl login NAME --url https://vision.amax.example.com`。交互登录时命令行按服务端 `/runtime.js` 配置提示使用该团队站的独立账号（不靠域名猜测）；`gpuctl logout` 只退出当前命令行会话。

主站根地址只给我们自己的成员：没登录就进我们的统一登录；有团队时我们的 `/guide` 也只给登录后的成员看。统一门户上 AMAX 图标的入口地址设为主站的 `/auth/login`，已登录直接进，没登录走统一登录。

### 可选的钉钉群公告

每站单独创建[自定义机器人](https://open.dingtalk.com/document/robots/custom-robot-access)，群里显示的机器人名称由钉钉设置，安全设置选[加签](https://open.dingtalk.com/document/robots/customize-robot-security-settings)。在该站数据库旁放 `dingtalk.json`，主站默认在 `/data/dingtalk.json`，团队在 `/data/teams/<id>/dingtalk.json`。文件由门户运行用户持有，权限 `0600`，限 4096 字节的普通文件，不可使用符号链接。不要把文件或真实值放进仓库、截图或日志。

```json
{"origin":"https://gpu.example.com","accessToken":"<Webhook 中 access_token 的值>","secret":"<SEC 开头的加签密钥>","events":{"announcement":true}}
```

`events` 按事件类型开关，本版仅支持公告。只有 `events.announcement` 明确为 `true` 才同步公告。改成 `false` 并重启会取消待发公告，重新开启不会补发。

`origin` 写本站的 HTTPS 入口，不带路径和末尾斜杠。每站使用自己的机器人，团队不继承主站配置。重启门户后生效，管理员打开「发布公告」可查看开关或配置提示。缺少文件、格式或权限有误、入口不匹配时关闭本站同步，取消待发队列，站内发布照常。重新启用只同步新发公告。

队列最多等待 100 条，超过 24 小时不再投递。每站至少间隔 4 秒，遇[限流](https://help.aliyun.com/zh/iot-studio/user-guide/dingtalk-chatbot)暂停 10 分钟。明确拒绝最多尝试 3 次。超时、断线或发送中重启显示「未知」，请核对群消息。请勿在多个站点或其他应用间共用同一个机器人。

## 5. 进入团队和团队的 admin 账号

团队首次启动时生成 `/data/teams/vision/bootstrap.json`，里面是团队的 `admin` 账号。这个账号只给我们的平台管理员进入团队用：

- 平台管理员在主站头像菜单点「进入团队 · 视觉组」，主站给一个一分钟内有效、只能用一次的进入码，浏览器带着它跳到团队域名，就以团队的 `admin` 登录了。团队里点头像，「返回 STARGATE」和「退出」都回到 STARGATE 主站点。
- 团队网站的登录页、左上角和管理台标题都写团队名（如「视觉组」），头像菜单写「视觉组 · 管理员/成员」，以免在错的网站上操作。团队成员退出后回到本团队的登录页。
- 这样进去的登录只在本人仍以管理员身份登录主站时有效：退出主站或不再是管理员，下一次请求就失效；主站账号服务暂时连不上时只暂停，不失效。门户重启后要重新从菜单进入。
- 这个账号不能用密码登录，网页和命令行都一样，谁来都不行；`bootstrap.json` 里的密码平时用不上。
- 团队自己的管理员不能停用、降级、删除它或改它的密码，但可以把它恢复成启用的管理员。进入时提示“admin 账号被停用或取消了管理员”，请团队管理员在管理台恢复它。

我们的管理员进去后先创建团队自己的管理员，再由他们发邀请码、给成员设额度。

## 6. 备份与恢复

- 团队的账号、任务记录和聊天在 `/data/teams/vision/`，和 `/data` 一起备份。
- 门户重启后，我们管理员在团队里的登录全部失效，重新「进入团队」即可；团队成员的登录不受影响。
- 某个团队域名打不开：先确认 DNS 泛域名还在，再看 Caddy 日志里这个名字有没有被 `/internal/tls-ask` 拒绝（`teams.json` 里没有这个域名就会被拒）。
- 团队管理员都不在了：我们的管理员从「进入团队」进去，重新设一个团队管理员。

## 7. 挂在主站路径下的团队搬到独立域名

以前的版本可以把团队挂在主站下的一段路径（`https://gpu.example.com/vision`），现在不再认。已经在用的团队按下面的顺序搬，`id` 不变，`/data/teams/<id>/` 里的账号、任务记录和聊天原样沿用：

1. 照第 3 节加 DNS 泛域名和 Caddy 配置。这一版上线前 Caddy 问不到 `/internal/tls-ask`，团队域名暂时没有证书，上线后第一次打开时自动补上。
2. 这一版上线前改好 `teams.json`：这个团队的 `origin` 改成 `https://vision.amax.example.com`，`id` 不改；删掉带 `home` 的那一行。没改的话新版拒绝启动，自动上线停在上一版。
3. 节点档案 `team-vision` 的 `directUpload.allowedOrigins` 和 `personalFiles.portalOrigin` 都改成团队域名，重新安装节点。没改的话团队网站的上传下载会被拒，节点提示 `portalOrigin` 不能带路径。
4. 把新网址告诉团队成员，旧网址和书签不再能用。命令行从新网址重新安装 gpuctl，或运行 `gpuctl login NAME --url https://vision.amax.example.com`；旧 gpuctl 还连着旧地址，会报 `GET required` 之类的错。
