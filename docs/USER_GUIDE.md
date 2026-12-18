# 使用指南

登录 → 创建或选择项目 → 上传代码和数据 → 提交训练 → 查看日志与结果。完整功能以[功能清单](https://github.com/Jarv1sP/stargate/blob/main/docs/FEATURES.md)为准。

项目工作区在 `/workspace`，共用数据集在 `/datasets`，每个任务写入独立的 `/outputs`；通过可读写 `/job-outputs/任务ID` 直接复用本机任务输出。代码用 git 管理，训练直接使用当前工作区；网页与 CLI 共用账号、项目、任务和数据。

## 首次使用 {#start}

### 在统一门户登录

在 [www.j4rv1s.xyz](https://www.j4rv1s.xyz) 注册并登录，点击 AMAX 图标直接进入算力页。网页依次提供算力、项目、任务、数据和协作；头像菜单顶部是你的名字、用户名和你在本站的身份（已开通几台服务器），下面依次是回到门户、我的额度、指南、账号与安全和「退出 STARGATE」，管理员还可打开管理台。「退出 STARGATE」只退出本站，门户和 mission 的登录不受影响；要退出全部网站，到门户账号页操作。

### 安装与更新客户端

仅用网页无需安装。命令行客户端需要 Node.js 22.13 或更高版本；Windows 可直接使用 PowerShell：

```powershell local
node --version
$installer = Invoke-WebRequest 'https://gpu.example.com/install.ps1' -UseBasicParsing -MaximumRedirection 0
& ([scriptblock]::Create($installer.Content))
```

Linux、macOS 或 WSL：

```sh local
node --version
curl -fsSL https://gpu.example.com/install.sh | sh
```

将示例地址换成平台地址。安装只写用户目录，无需管理员权限；更新运行同一安装命令。Windows 与 WSL 分别安装和登录。

安装后运行 `gpuctl --version`（也可用 `-V`）查看本机客户端版本和发布构建编号，无需登录。直接运行源码时，构建一栏显示 `source`。

校园直传助手随客户端内置，支持 Linux、Windows 和 macOS 的 x64/arm64（Mac 包括 Intel 与 Apple Silicon），无需另装 Go 或配置 SSH。macOS 的数据集传输同样需要校园入口可达；项目文件和任务输出仍按现有规则在直连失败时改走门户。

### 研究工具包装器

通过研究工具包装器启动时，包装器由其维护者修改，转调官方启动器并保留参数和退出码。Linux、macOS、WSL 的脚本末尾用 `exec "$HOME/.local/bin/gpuctl" "$@"`；PowerShell 用 `& "$env:LOCALAPPDATA\GPUQConsole\bin\gpuctl.cmd" @args`，紧接 `exit $LASTEXITCODE`。为什么：更新官方入口不会更新包装器另存的旧副本，丢掉退出码还会把失败当成功。

出现 `CLIENT_UPGRADE_REQUIRED` 时先更新官方客户端；仍提示升级，就检查包装器是否启动[官方客户端](https://gpu.example.com/gpuctl.mjs)。

### 注册、登录与选服务器

注册、登录、邀请码和密码在统一门户管理。新成员由计算平台管理员分配用卡额度后即可训练。CLI 仍用 `gpuctl login 用户名`，账号密码与统一门户相同。已登录后的普通查询和传输不按共享出口 IP 限流；登录、注册、找回密码的限制及请求体大小上限保留。

```sh local
gpuctl login USERNAME --url https://gpu.example.com
gpuctl state
gpuctl use MACHINE_ID
gpuctl profile --display-name "张三"
```

`MACHINE_ID` 使用平台列出的服务器 ID，密码按提示输入。无需 Tailscale 或服务器 SSH 密钥；`use` 记住服务器，切换不会搬运文件、环境或结果。

成员只能在已开通的服务器上新建项目、终端、任务和上传数据，也只能读取、操作这些服务器上的项目、文件和输出；在已开通的服务器内仍可协作使用所有人的项目和数据。`gpuctl profile` 查看「可用服务器」，只开通一台且尚未选择时默认使用这一台，多台时用 `gpuctl use MACHINE_ID` 选择。未开通时按报错联系管理员审批额度；管理员可使用全部服务器。CLI 操作别人的同名项目时用 `--owner USERNAME`；账号管理与平台维护仅管理员可用。

### 跑完一次训练

1. [项目开发](/guide/development)：创建或选择项目，上传代码，在容器里安装依赖。
2. [数据集](/guide/data)：查看本机数据，或上传、导入、从另一台服务器复制。
3. [提交训练](/guide/training)：运行当前工作区，或申请 GPU 交互终端。
4. [日志与结果](/guide/results)：查看日志和进度、下载结果；需要停止时单独取消。

网页入口是算力、项目、任务、数据和协作。算力页页首有四个读数：空闲、使用中、读数未知和排队。合计只算已开通服务器上读数已确认的卡；读不到的卡算进「读数未知」，不算空闲；未开通的服务器和维护中服务器上的空闲卡不计入，旁边一行写明未计入什么和采样时间；排队只加读到队列的服务器。下面每台服务器一行卡位，可切换显存或利用率，每张卡写着读数和单位；白色表示我的任务，灰色表示其他进程，斜纹表示未知，虚线框是未开通的服务器，维护中服务器上的空闲卡标「暂停」；标「半卡」的卡已用 MIG 切分，不参与整卡调度，开了切分还没切好的暂时用不了；管理员交给平台的切分卡显示「切片 1/2 在用」，页首另写空闲的半卡个数。点一张卡，读数在这台服务器下方展开：型号、利用率、显存、温度、功率（节点没上报时写「未知」）、进程和提交者，以及这台的数据盘和排队任务；点服务器名展开或收起，按 Esc 或「收起」回到原来那张卡。手机上页首下方有一排服务器可以直接跳过去，卡位每行四张。完整任务记录在「任务」页。只有一块数据盘时显示一块共用盘；总容量为零、读数缺失或过期时显示未知，不显示空间不足。

未开通的服务器默认显示匿名忙碌数据。本站管理员关闭这项展示后，未开通成员看到本站已开通成员也能看到的显卡读数和 MIG 状态，采集失败时显示未知。进程只显示「使用中」和显存，查看任务、提交训练和读写服务器仍需开通。

卡上暂时没看到进程时，还要看调度器是否能分配这张卡。已分给任务的卡仍显示在用，无法确认时显示未知。

闲置释放默认关闭。若任务显示「已释放显卡」，表示这次运行分到的所有卡连续 30 分钟没有自己的用卡进程。任务继续用 CPU 运行，显卡不再占额度，也不会自动接回。详情保留释放时间和原申请，后续任务仍须等待前置任务成功。

任务日志和平台操作记录会说明释放原因。已配置 Telegram 的提交人会收到释放通知，无需订阅普通进度。收卡不会重启容器，容器里还可能看到原来的设备。平台在后续采样时停止本次运行里再次用卡的程序。两次采样之间的短暂使用可能看不到，采样中断时处置也会延后。如果主程序后来开始用卡，它停止时任务也可能结束。需要显卡请另提任务。

显卡详情里的平台任务会显示训练进度和预计剩余时间，需要训练代码用 SDK 上报进度，没接 SDK 的显示「进度未上报」；剩余时间优先用上报值，没报时按已用时间估算并标明，断点重跑时不估算，进度停滞或过期时只显示说明。

任务页默认列出我提交的任务，「本项目」「全部」切换范围，页首小字随之变化；页首一排是能看到的全部任务按状态的计数，不随范围和搜索变化。每行最右一列是状态和时间：运行中写已用时间（T+时:分:秒），结束的写结束时刻（今天以前写月-日），斜纹的「状态待核对」表示节点暂时没有回报。进度列写训练上报的轮次或步数和百分比；没接 SDK 的写「未上报」，待核对的写「未知」，排队和已结束的写「—」；进度不再前进时变灰并写「N 分前停住」，时间按节点记下的最后一次前进；训练还在上报但轮次或步数不动，也算停住。平台超过一分钟没拿到节点的进度快照时也变灰，写「N 分前核验」，这时进度是否还在前进未知。详情顶部是四格读数（已运行、GPU 利用率、显存、进度）和「航迹」（提交、排队、启动、运行、结束各一站）。键盘上用 Tab 选中任务、回车打开详情，Esc 关闭后回到原来那一行。打开详情时地址栏变成 `#jobs/<任务编号>`，点详情抬头的链接按钮就复制这个地址，发给同事，对方打开（未登录时先登录）就直接看到这个任务；列表里没有这个任务时会提示，可能已移进记录回收站或在对方没开通的服务器上。

网页新建任务时先选资源。只做数据准备可选「仅 CPU」（0 张），训练用一张卡就点一次「＋」，支持切片的服务器也可选「半张卡」。从「用这张卡新建任务」进入会直接选中这张卡。取消最后一张指定卡后需要重新选择。项目训练页也要填卡数，填 0 表示仅 CPU。未选时不能提交，项目页也不会生成可复制的命令。

宽屏分两栏：左边「01 任务」填项目、命令、卡数和放在哪，右边「02 指定 GPU」列出这台服务器的每张卡。每张卡写着现在的情况（空闲、我的、在用、半卡、未知）、谁在用和显存占用，读数和算力页同一来源；读不到的卡画斜线、写「未知」，不当作空闲。手机上面板占满整屏、单栏。点几张卡，卡数就跟着变成几；手动调整正整数卡数会保留已选的卡，两者不一致时提交会提示保持一致。卡数最多到这台服务器的卡数。选「自动选择服务器」「仅 CPU」或「半张卡」时卡位变灰并写明原因。底栏一行写明将提交到哪台、几张卡和优先级；选了在用的卡会写「提交后排队等待」，读数未知的卡会写「可能要排队」；选好资源后，服务器维护中会写「维护中，暂不接新任务」，提交按钮照常可点，由服务器按现在的规则处理。这些都只是告知，不需要再确认。在算力页打开一张空闲卡的详情，点「用这张卡新建任务」，会打开同一个面板并选好这台服务器上的项目和这张卡。

## 项目开发 {#development}

### 创建或选择项目

先选服务器；已有项目用 `project use`，新项目可带 Git 仓库地址：

```sh local
gpuctl project create my-project --repo https://github.com/ORG/REPO.git
gpuctl project status my-project
gpuctl project list
gpuctl project use my-project
gpuctl ssh
```

仓库地址可省略；创建时在容器内克隆到 `/workspace`，`project status` 显示克隆状态、仓库地址、分支和提交。私有仓库凭据在容器里自行配置，地址中不要写密码或令牌。项目名以小写字母开头，可含数字、下划线和连字符，最长 48 字符。

新建时加 `--shared` 标为「共用」，已有项目用 `gpuctl project share NAME` 设置、加 `--off` 取消；只改变归属显示，创建人、路径与团队权限不变，同名项目照常用 `--owner USERNAME` 定位，删除后恢复默认为非共用。

网页项目的「设置」先显示已有信息，Git 状态和跨机项目各自读取，互不等待。磁盘用量显示项目合计及文件、输出、环境三项，与数据页和 `gpuctl project quota` 读同一份门户统计，显示「统计于 X 分钟前」；没有统计时显示未知。同项目 30 秒内重复打开复用已读结果，切换项目或点「刷新」重新读取；刷新用量仍只读统计，不现场扫描目录。

#### 项目文件上限

每个项目的“项目文件”默认上限 100 GB，管理员可在数据页单独调高或调低。该功能按节点由维护负责人打开，默认关闭。上限只算 `/workspace` 和 `/home/gpuq`，所以 pip、conda、Hugging Face 等放在 home 的缓存也算；任务输出单独标出，不设上限。数据页和 `gpuctl project quota` 显示“文件 X / 上限 Y”，达到 90% 与超限会标出；节点未强制时显示“上限未生效”，设定值尚未应用时显示“待生效”。

启用时已超限的项目有固定 7 天宽限，页面显示“超限，宽限至 <日期>”；之后只限制继续写，平台不会自动删除项目文件。文件进入回收站仍算原项目用量，清空后才释放；只在目录间改名也不会释放。不要把数据集复制进工作区，处理结果放到 `/datasets` 下的数据集。

达到上限时，ext4 通常报 `Disk quota exceeded`，XFS 通常报 `No space left on device`，即使数据盘仍有空间也会发生。平台上传或同步会给出中文提示和已用/上限；可在容器内用 `df -h /workspace` 查看，它显示的是项目上限，而非整块盘容量。请清理项目文件和 home 缓存，或联系管理员调整上限。

## git、依赖与文件上传

在项目终端中使用镜像自带的 git，管理代码并安装依赖：

```sh project
git status
git pull
python -m pip install -r requirements.txt
python -m pip check
exit
```

`git commit` 和 `git push` 使用自己的 GitHub 凭据。项目容器内 root 可安装容器依赖，不能操作宿主系统盘。多个终端和训练共用工作区、环境和 HOME；修改依赖可能影响同项目正在运行的程序。

在本机代码目录上传，或下载工作区文件：

```sh local
gpuctl push .
gpuctl files
gpuctl pull train.py ./train.py
```

`push` 会替换同路径文件，保留服务器多出的文件；常见环境和秘密目录会跳过，上传者仍需检查材料。工作区只放代码、配置和小文件；输入权重、tokenizer 和批量数据上传为数据集，从 `/datasets/<名称>` 直接读取，不得把数据集库的数据复制进工作区；新 checkpoint 写本任务 `/outputs`。

传输采用 TLS、大小核对和原子提交。中断保留原文件、路径、大小和原 key，按输出的 `--key UUID` 重复原 `push` 从偏移续传；`gpuctl push-status 本机路径 远端路径 --key UUID --json` 只查原上传。不要用新 key 重投未知操作，也不要在续传期间修改同一路径。

目录上传同时保留 `SESSION_FILE.uploads/UUID.json` 文件清单和跳过目录（`SESSION_FILE` 为登录文件路径）。`push-status` 将已跳过的整棵子树显示为 `SKIPPED`，不再遍历其中的本机文件或链接；清单缺失或其他文件没有原编号时显示 `UNKNOWN`，不新建编号、不改清单。单文件可直接按原 key 查询；再次上传时重新检查服务器目录。

`gpuctl project quota` 查看工作区盘和数据集盘的已用、可用、总量；加 `--project my-project` 查看该项目合计及文件、输出、环境三项，加 `--all` 列出这台服务器全部项目和按人汇总。数字与网页数据页、项目设置来自同一份门户统计，末行显示统计时间。同名项目用 `--owner USERNAME` 定位。“至少”表示部分读不到，“未知”不表示零。包构建可临时设置 `TMPDIR="$HOME/.cache/build-tmp"`，先创建该目录，完成后清理不用的文件。

同一项目首次使用时，镜像拉取和容器创建只执行一次，其他任务等待这次初始化完成；不会因初始化超过两秒就退出 125。已有工作区可直接进入，不等待初始化锁。GPU 初始化在启动阶段短暂排队，同项目训练仍可并发。同步已有目标项目时的执行互斥规则仍按下文处理。

### 跨服务器复制项目

```sh local
gpuctl project copy my-project --from SOURCE --to TARGET
gpuctl project copy my-project --from SOURCE --to TARGET --name my-project-copy --detach
gpuctl project copy my-project --from SOURCE --to SOURCE --name my-project-copy --detach
gpuctl transfer status COPY_ID
gpuctl transfer resume COPY_ID
gpuctl transfer cancel COPY_ID
```

同步当前工作区、HOME 和容器内的依赖文件，保留执行权限及软链接。目标已有同一归属、同名项目的容器就复用并增量合并；只传输大小、修改时间、类型或权限等元数据有变化的文件，目标独有文件保留，源端删除文件也不会删除目标文件。目标没有容器时完整复制环境。`--name` 可选，用于指定另一个目标项目；指定已有项目也会合并，同路径文件以源端为准。源项目、数据集和历史任务输出仍留在原处，不创建发布版本。

同路径文件以源端内容更新，替换前的旧内容在同步完成、取消或安装失败后进入七天回收站。用 `gpuctl project trash list --machine TARGET` 查看备份编号，再用 `gpuctl project trash restore BACKUP_ID --kind output --machine TARGET` 恢复；旧文件包位于目标工作区 `.copy-backups/COPY_ID.tar`，成员按 `rootfs/`、`code/`、`home/` 区分。网络中断时保留传输字节、偏移和工作区中的旧文件包；续传再次覆盖同一路径时，该次旧内容追加在包内 `retries/尝试编号/` 下。安装或逻辑失败后两端临时文件会清理，按原 `COPY_ID` 续传时重新准备，已有回收站备份保留。无需停止或重建已有容器。断线查询原 `COPY_ID`，沿用 `--key COPY_ID` 或 `transfer resume COPY_ID` 续传。增量判断使用文件元数据，手动保持相同大小和修改时间的内容修改可能被跳过；源端仍需导出临时归档，但不将整个归档传过网络。

手动同步遇到目标正在运行的任务、终端或容器 git 命令时，等待它们正常结束后才合并。AUTO 作业无变化就直接执行；有变化且目标空闲就增量合并，目标忙则准备独立任务副本，不等待，也不修改运行中作业的文件。手动复制按目标项目串行；AUTO 遇到另一份复制占用该项目时直接用独立副本。副本使用自己的执行锁，不占用公共项目；作业成功、失败或取消后在后台清理副本容器、镜像、代码和 HOME，终态查询不等磁盘清理，任务输出保留。已交给调度器的副本不会因 `transfer cancel` 被删除；停止作业用 `gpuctl cancel JOB_ID`。所需文件先下载到临时位置，合并只在本地备份和应用期间短暂排他；项目 Git 查询有超时。完成、取消或安装失败后清理本次传输的临时文件和不再使用的镜像，覆盖前备份进七天回收站。源节点暂时断开不会挡住取消，源端临时文件待后续查询或取消时补清理。

等待目标空闲时，查到容器后会先同步运行态；若仍有残留运行记录，仅在确认对应进程已不存在时忽略。仍在运行或暂时无法确认的容器继续等待，不停止任务或终端；未查到容器时不额外同步。

同机复制时，`--from` 和 `--to` 填同一台服务器，`--name` 填另一个项目名；同机复制本地读取，不走跨服务器网络。导出在后台进行，期间可以查询、取消或重复原编号请求，不必等导出结束才能创建传输；不停止源项目中的训练。接收端与导出端分别管理自己的状态，仍沿用同一个复制编号。

`transfer status COPY_ID` 会说明当前在等待其他复制、等待源项目导出、比较文件、传输、等待目标空闲还是合并文件；`--json` 同时返回本次接收进程开始时间 `startedAt` 和最近一次字节增长时间 `lastProgressAt`。首次写入这些记录前时间未知。字节暂时不变可能是在等待或处理本地文件；接收进程已停止时，查询和列表会显示 `PAUSED`，保留已传文件和偏移，用 `transfer resume COPY_ID` 沿原编号继续。进程状态暂时查不到时显示未知，不据此重启；不要为等待中的活动复制另建编号。

续传会直接复用已完成文件和原分片偏移，不重写整份逐文件索引。增量复制会把相邻小文件合并成批次接收，批次先完整落盘再报告进度，断线后复用已完成批次；大文件和已有上传仍沿原偏移继续。源端尚在准备时，阶段说明显示已经生成的临时归档字节；这不是已传到目标的字节。明确执行 `transfer resume COPY_ID` 可以按原编号重新启动接收进程，保留暂存文件、原来源和偏移；状态查询与重复创建请求不重启进程。目标正在合并文件时，续传返回当前阶段，等合并结束后再查，不打断安装，也不停止训练。停止或启动结果未知时先查原编号，不新建复制。

这是文件合并：保留目标独有的依赖文件，同路径依赖及包管理器记录以源端为准，不自动合并两套包管理器数据库。

自动选机若选到项目所在节点以外的服务器，平台先按上述规则准备目标项目或独立任务副本，再提交 GPU 调度。目标代码、依赖和 HOME 的改动不自动回写源项目，新结果仍写本任务 `/outputs`。复制期间继续修改源文件会影响本次同步内容。

### 整理与删除项目

网页「整理项目」可改显示名、分组、归档或取消归档；显示名和分组不搬文件。CLI 对应：

```sh local
gpuctl project label my-project --display-name "实验名称"
gpuctl project group GROUP_UUID --display-name "研究组" --members SERVER_A/my-project,SERVER_B/my-project
gpuctl project catalog --full
gpuctl project archive my-project
gpuctl project unarchive my-project
gpuctl project delete my-project
```

`GROUP_UUID` 自行生成一次，后续使用同一编号；`--members none` 移出该组成员。归档隐藏项目，取消归档可重新显示，文件和历史结果保留。删除返回原 key，项目和本机属于它的已结束任务输出一起移进 7 天回收站；恢复项目会带回这些输出，到期或管理员清空项目条目时一同清掉。排队、运行中和状态未知的任务输出保留；删除项目仍可能影响使用该项目的任务。[恢复方法](/guide/results)对所有登录成员开放。

### 终端断开、重连与接管

每次 `gpuctl ssh` 新建独立终端，使用 HTTPS PTY；VS Code Remote-SSH、SFTP 和 rsync 不能直接连接它。终端不占 GPU，需要 GPU 时见[交互训练](/guide/training)。

```sh local
gpuctl terminal status SESSION_ID --machine SERVER
gpuctl ssh --reconnect SESSION_ID --machine SERVER
gpuctl ssh --reconnect SESSION_ID --takeover --machine SERVER
gpuctl terminal close SESSION_ID --machine SERVER
```

保持原服务器、项目和会话 ID。`Ctrl+]` 只断开，`exit` 或「结束终端」才结束；接管会让另一处失去输入权。输入结果未知时不自动重放，先重连查看输出，再决定下一条命令。为什么：终端命令没有幂等性，重放可能执行两遍。

提示「原终端未创建」时，可以直接新建终端；由你点击新建或重新运行新建命令，不会自动重开。

每个项目在每个节点最多保留 20 个未结束终端；达到上限会列出较早的会话编号和关闭命令，重连或接管原会话不受影响。网页点「重新连接」，输入会话编号（会话忙时需要接管），再点「结束终端」。

普通终端在没有有效客户端租约、24 小时没有交互或输出、且容器里只剩初始 shell 时，由每小时的定时清理自动关闭。有其他进程或属于 GPU 交互任务的终端不会被自动关闭。自动关闭后保留历史输出，可用原编号重连只读查看；继续工作需明确新建终端。

## 提交训练 {#training}

`gpuctl run` 和 `gpuctl borrow run` 每次都要写明卡数。只用 CPU 写 `-g 0` 或 `--cpu-only`，一张卡写 `-g 1`，两张写 `-g 2`。指定卡号、共享和半张卡也要写数量。漏写时命令会退出，配合 `--sync` 也不会上传文件。

### 当前工作区与 GPU 交互终端

```sh local
gpuctl run -g 1 --name baseline --description "验证新数据集" -- python train.py --data /datasets/images --output /outputs
gpuctl jobs
```

直接使用当前代码和环境，无需关闭开发终端。`--name` 最多 64 个字符，不能含换行或控制字符。`--` 后是程序参数；`--data`、`--output` 按自己的训练程序修改。`-g` 指定卡数，每个任务输出独立；训练结果写本任务 `/outputs`，批量数据存 `/datasets`。

同一容器的后续任务和开发终端可直接读写 `/job-outputs/前序任务ID/相对路径`，支持复制和修改文件，无需下载再上传。例如前序任务写入 `/outputs/maps/map.osa`，后续任务直接以 `/job-outputs/前序任务ID/maps/map.osa` 为输入，也可将它复制到自己的 `/outputs` 后处理；本轮结果默认写自己的 `/outputs`。

跨项目、跨数据集或跨目录移动文件（例如在项目终端中从 `/workspace` 或 `/job-outputs/别的项目的任务ID` 移到 `/datasets/<名称>`）时，`mv`、`shutil.move` 会自动改为复制后删除原文件，用量随之计入新位置；大文件需要更多时间和临时空间。在同一目录里移动不受影响。

需要一次申请 GPU 后连续调试：

```sh local
gpuctl run -g 1 --interactive
gpuctl jobs
# RUNNING 后使用返回的原任务 ID
gpuctl ssh --job JOB_ID
```

同一个 GPU shell 可运行多个脚本。断开后保留进程，可用原 `ssh --job JOB_ID` 重连。`exit` 或 `cancel` 结束任务并释放卡。手动命令不自动恢复或扩卡。

闲置释放默认关闭。启用后，自己的卡和借来的卡都按同一规则处理。分到的整组卡连续 25 分钟没有这个终端的用卡进程，终端会提示一次。满 30 分钟释放显卡，保留 shell 和 CPU 进程。断开连接不会暂停计时，敲命令也不会延长用卡时间。释放后需要显卡，请另开带显卡的终端。

### 依赖前一个作业

```sh local
gpuctl run --machine auto --after MOTHER_JOB_ID --rank P4 -g 8 -- python refine.py
gpuctl run --after CANARY_JOB_ID,SECOND_JOB_ID --after THIRD_JOB_ID -g 1 -- python batch.py
```

`JOB_ID` 用 `gpuctl jobs` 中的完整编号。可以提前提交整条链，全部依赖 `SUCCEEDED` 才运行。后续作业在依赖所在的同一台机器排队；AUTO 在这里直接用该机，不复制项目，显式指定别的机器会报错。依赖尚未取得节点编号时先等编号，取得后且额度足够才进入节点队列；等待依赖成功期间不分配实际显卡，但已派发的作业占额度。节点在发现全部依赖成功的同一轮调度里，按后续作业自己的优先级分配空卡，不等门户刷新。

依赖链、并行分支都可以先提交；超出额度的后续作业留在平台等待，前驱结束释放额度后再派发。已派发到节点排队的作业也计入账号总额度和单机额度，同卡共享只算一张。依赖失败、取消或终态失联时，后续作业自动取消、不运行。`jobs`、`diagnostics` 和网页任务详情显示依赖关系及“等待依赖”；这次网页不增加依赖提交选项。

### 自动选服务器与上传后运行

```sh local
gpuctl run --machine auto --candidates SERVER_A,SERVER_B --project my-project -g 1 -- python train.py
gpuctl run --sync -g 1 -- python train.py --output /outputs
```

AUTO 按资源和队列选机，异机执行前自动同步当前项目代码、HOME 和容器依赖文件：目标无变化直接复用，有变化且空闲时增量更新；目标正被任务或终端使用时用独立任务副本，没有容器才首次完整复制。输入仍由目标节点 `/datasets` 提供。`--sync` 先上传本机代码到当前开发项目，再允许跨节点选机；上传失败不提交，远端多余文件保持原样。数据迁到数据集区后，本机那份可以删除；`gpuctl push`、`run --sync` 和网页项目上传会自动跳过服务器上已改为 `/datasets/<名>` 链接且目标仍是同一数据集盘上真实目录的子树，每个目录提示一次，其余代码照常上传。目标缺失、路径含链接或跨设备时仍报错；旧客户端遇到此类数据集链接提示时，升级 gpuctl 或把对应本机目录移出同步。

Windows 路径用双引号，无需 WSL 或 rsync：

```powershell local
gpuctl run --sync --sync-dir "C:\研究代码\我的项目" --project my-project -g 1 -- python train.py
```

### 多卡、内存与弹性扩卡

```sh local
gpuctl run -g 4 --min-vram 24 -- python -m torch.distributed.run --standalone --nproc-per-node=4 train.py
gpuctl run -g 1 --memory-limit-gib 60 -- python train.py
gpuctl run -g 8 --min-cards 1 --global-batch 256 --micro-batch 8 -- python train.py
```

程序须支持多卡；平台在单台服务器分配，不把显存合并或自动做跨机训练。内存以任务上限和节点共享池为准。

弹性任务的 `-g` 是最大卡数，`--min-cards` 是最小卡数。global batch 须能被实际卡数乘每卡 micro batch 整除；例中的合法卡数为 1、2、4、8。弹性作业从派发到节点起按最大卡数计入额度，为后续扩卡保留空间；留在平台等待额度时不计入。

```sh local
gpuctl run -g 8 --min-cards 1 --global-batch 256 --micro-batch 8 --auto-expand --rank P1 --yield save --checkpointable --restart-policy on-preempt -- python train.py
```

新空卡出现后保存并结束旧尝试，再从 checkpoint 以更大卡数启动。程序按 `GPUQ_WORLD_SIZE` 启动 DDP，用 `gpuq.elastic.plan_elastic_batch()` 算累积；平台不替程序实现保存、恢复或梯度累积，排队任务优先于扩卡。

### 固定 GPU 与共享

```sh local
gpuctl run -g 2 --gpu 0,2 -- python train.py
gpuctl run -g 1 --gpu 3 --share --vram-mib 4096 -- python small.py
gpuctl run -g 1 --gpu 3 --share --vram-mib 4096 --hami -- python small.py
```

物理卡号从算力总览选择。`-g 1 --gpu 0` 申请 0 号卡，`-g 0` 表示不用显卡。共享由新任务选择同卡运行，会受其他程序影响；未启用 HAMi 时显存预算没有硬隔离。HAMi 显存限制与 `--sm-percent 50` 算力比例是不同能力，按节点实际支持使用，不能保证性能比例。

共享准入和状态中的剩余显存使用同一口径：每个共享任务按“预留与实际用量的较大值”计算，其他进程和独占任务仍按实际用量计算。任务的进程归属或显存采样读不到时保留“预留＋实际”的保守计法，不把未知当空闲。

共享任务不做平台自动让位、自动恢复或扩卡。长共享训练用 `--yield never --restart-policy never`，自行周期保存；需要平台保存让位和恢复则使用整卡任务并接入 checkpoint。整卡、普通共享、HAMi 共享的恢复约定不能混用。

### 半张卡（MIG 切片）

```sh local
gpuctl run SERVER -g 1 --slice -- python small.py
gpuctl run SERVER -g 1 --slice --min-vram 40 -- python small.py
```

管理员把卡用 MIG 切好并交给平台的服务器，网页提交时多一项「半张卡（约 41 GiB）」，gpuctl 用 `-g 1 --slice`。半张卡是一个 MIG 切片：显存和算力与同卡另一半硬件隔离，任务里看到的是一张 `cuda:0`，`CUDA_VISIBLE_DEVICES` 是切片的 UUID。一个 CUDA 进程只能用一个切片，所以一个任务只用一个切片，不能和 `-g` 大于 1、弹性、`--gpu`、`--share` 一起用；要多卡请用整卡。

半张卡算 0.5 张额度，同一个人在同一张卡上的两个半卡合计 1 张。切片任务按优先级排队，只会抢占更低优先级、允许让位的切片任务，不抢整卡任务。借用其他团队的服务器时也可以用 `gpuctl borrow run SERVER -g 1 --slice -- python small.py`，团队要用切片时借用的切片先让出；借用的带显卡终端只用整卡。切片的利用率读不到，显示「未知」。开了按需切分的服务器没有现成切片时，平台先把一张空闲整卡切开，任务显示「正在切出半张卡，稍后开始」；有同等或更高优先级的整卡任务在等时先不切。

### 仅 CPU 任务

整理数据、打包或做不需要显卡的评测时，网页选「仅 CPU」，命令行写 `-g 0` 或 `--cpu-only`。这两种写法选一种即可。仅 CPU 任务不占显卡，不计入个人卡数额度，仍需服务器授权。任务列表显示「仅 CPU」，日志、取消和结果用法不变。不要同时指定卡号、最低显存、半张卡、共享、HAMi、弹性参数或带显卡的终端。

**先准备数据，再训练。** 在同一台服务器的同一个项目里，把准备和训练分成两个任务。例如让准备程序把数据写进自己的 `/outputs/ready`。

```sh local
gpuctl run SERVER -g 0 -- python prepare.py --output /outputs/ready
gpuctl jobs
```

把下方两处 `PREP_JOB_ID` 都换成准备任务的完整编号，再提交训练。按你的程序调整 `--output` 和 `--data` 参数。

```sh local
gpuctl run SERVER -g 1 --after PREP_JOB_ID -- python train.py --data /job-outputs/PREP_JOB_ID/ready
```

可以提前提交第二条任务。准备成功后才会分配显卡，准备失败或取消时训练不会启动。等待中的训练一旦派发到节点就占卡数额度。

### 停止训练

```sh local
gpuctl cancel JOB_ID
```

取消不保存 checkpoint、不自动重跑，也不删除已有结果；`watch` 按 Ctrl+C 只停止查看。状态未知时查询原任务，不用新编号重复提交。训练与数据传输独立，取消训练不会取消另一个传输。

派发尚未确认时也可按原任务编号取消；节点确认取消后，同一提交编号不会再启动训练。通信中断时仍查询原编号，不把未确认当作已取消。

## 数据集 {#data}

### 存储页与容量

网页“数据”按你已开通的服务器列卡片（管理员为全部服务器）：每台服务器依次显示各数据盘的空间构成、数据集（目录名字、大小、上传人和修改时间）、团队项目和按人汇总。盘介质由节点实测，SSD、HDD、混合盘分别显示，检测不到则写“数据盘”；工作区和数据集在同一文件系统时只计一块盘，标为“<介质> · 工作区与数据集共用”。读不到的容量或项目大小显示未知。成员与管理员共用同一页；“打开”进入相应项目，数据集的上传、浏览、下载、删除及回收站入口都在。

“空间构成”每块数据盘一张，按项目记账把已用空间拆开，各项相加等于已用：项目（按创建人分组）、每人的镜像与容器引擎、数据集、数据集入口、平台运行数据、外部目录（数据盘上不归平台管理的目录，逐条列路径）、未归属输出、未登记（还没有记账的文件）和文件系统开销，最后是可用空间。回收站里的内容在清空前仍计入原项目，卡片注明其中回收站占多少。没有开启项目记账的盘显示“未开启项目记账，用量未知”。

项目列表按合计排序，显示所有人（共用项目显示“共用 · 创建人”）、合计及三项：文件是项目目录（代码、HOME 等），输出是它在这台服务器上的任务输出，环境是它自己的容器层。按人汇总是每人名下的项目（按创建人，含回收站里尚未清空的项目）加上镜像与容器引擎；有盘未开启项目记账时标“至少”。

数据页只读门户保存的最新统计，重启后仍保留，不在打开页面时扫描服务器。盘容量、数据集和项目用量每 5 分钟错开逐台读取节点的用量统计；标题显示节点的“统计于 X 分钟前”，刷新期间显示“更新中”。点击服务器的“刷新”会安排后台更新，1 分钟内已读过就直接使用缓存；上传完成、创建、删除或恢复后自动安排更新，连续操作合并等待约 30 秒。

部分读不到显示“至少 X”，完全读不到显示“未知”，完整空目录才显示 0；容量未知用斜纹空条，可用不足 64GiB 显示“空间不足”。

点服务器卡片选择上传、文件浏览、回收站及“云盘与链接导入”的目标。跨服务器复制和传输记录仍在“传输与导入”。 点击数据集“浏览”，或在全局命令面板搜索并打开数据集，会选中相应服务器并展开文件列表；打开文件列表不重新扫描容量与目录大小。

### 电脑上有一个文件夹，怎么上传？

1. 打开「数据」，选中训练要用的服务器，点「上传数据集」。校内有线通常更稳，校园无线、宿舍网和实验室也可以尝试。校外不支持电脑直传。网络不通、文件太多或数据已经在移动硬盘上，可点「机房硬盘或数据集入口」。
2. 点「选择文件夹」或拖入文件夹。选一个文件夹时，默认以文件夹名命名数据集，保留内部相对路径。例如选中含有 `train/a.jpg` 的 `images`，上传后可读 `/datasets/images/train/a.jpg`。需要连外层一起存，在「子目录」下勾选「保留最外层文件夹」。也可只选文件。空目录不会上传。
3. 核对目标路径。同名数据集是团队共用的，同路径文件会被替换，想保留两份请换名字。点「开始直传」，按浏览器提示允许本站访问本地网络。开始前按假设的 300 Mbps 估时（10 GB 约 4 分半），实际剩余时间按已确认的上传速度更新，小文件多时会更久。
4. 保持页面打开。关闭弹窗仍会上传，可重新打开查看进度或暂停。续传用原选择和路径，整批完成前保留各文件编号。上传完成后，在目标服务器的数据集列表里点「浏览」，同服务器的训练任务可直接读上面的路径。

### 浏览、上传与直接读取

数据集列表的“大小”表示占用空间（按文件系统块计算，可能大于文件内容字节数）；最新样本尚未覆盖时回退为现场测量的逻辑字节。

数据集是数据盘上的普通目录，团队共用；普通批处理任务中 `/datasets` 只读，项目终端和 `run --interactive` 交互式任务中可写。批量数据只能导入为数据集，数据集库的数据不得复制进项目工作区；代码和小文件照常上传到工作区。上传直接更新数据集目录，训练直接读取文件。

```sh local
gpuctl data list
gpuctl data files images
gpuctl data upload ./images --name images
gpuctl data put ./labels.json images labels.json
gpuctl run -g 1 -- python train.py --data /datasets/images --output /outputs
```

目录上传可新建数据集，也可向已有目录添加文件。网页直传使用本站的校园入口，校外不支持。短暂断网时，保持页面打开，恢复连接后会尝试查询进度并续传。若提示重试，在原浏览器、同一站点、同一账号下选回原服务器、数据集和子目录，重新选择未改动的原文件或文件夹。中断沿原 key、相对路径、大小和偏移续传，传完原子提交。文件名相同会影响共用内容，处理前与团队协调。

先在数据页或用 `data put/upload` 创建新数据集（例如 `processed`），再在项目终端里将处理后的数据写入它：

```sh project
ls /datasets
python preprocess.py --input /datasets/images --output /datasets/processed
```

在终端里直接删除 `/datasets` 中的文件不会进平台回收站；需要 7 天恢复入口时，请使用网页或 CLI 的删除操作。

### 下载与跨服务器复制

```sh local
gpuctl data get images labels.json ./labels.json
gpuctl data download images ./images
gpuctl transfer copy images --from SERVER_A --to SERVER_B --name images
gpuctl transfer list
gpuctl transfer status TRANSFER_ID
gpuctl transfer watch TRANSFER_ID
gpuctl transfer cancel TRANSFER_ID
gpuctl transfer resume TRANSFER_ID
```

取消目录上传会先停止接收新文件，等待在途文件登记结束，再取消原文件编号。未确认时保持“取消中／未知”，沿原传输编号查询或继续取消；已经完成的文件保留。

本机下载目标首次须不存在，续传保留原目标和本地断点记录。复制在后台运行，关闭客户端不停止；状态查询用原编号，恢复沿原路线和偏移。完成前到目标服务器查传输状态，再运行读取该目录的训练；不删除源文件。

数据集只走校园网直连，连不上请连上校园网再用原命令续传，不支持 `--via relay/portal`。项目文件和任务输出默认直连，暂时断线先退避重试约一分钟，仍失败就沿原 key 和已确认的偏移改经 VPS；上传 `--via relay`、下载 `--via portal` 可直接走 VPS，`--via direct` 固定直连。任务提交、查询和终端一直走门户。

只读查询和下载遇到“暂时无法读取”、429、502、503、504、连接重置或超时时，保留原请求及下载偏移，按指数退避重试，共用约一分钟的总时限；权限、路径或文件不存在的错误立即报告。`pull --job` 只读取该任务的寻址信息，不拉取完整状态。

Windows 和 WSL 的原生传输助手按 CLI 构建版本保存在用户临时目录 `stargate-campus/<版本>/`；Linux 使用 `stargate-campus-<uid>/<版本>/` 区分本机用户。后续命令直接复用，新版本首次写入时尽力清理旧版本与旧临时助手目录；删不掉不影响命令。 Windows 临时目录和架构保存在 `~/.config/gpuq-console/windows-bootstrap.json`，后续命令不再启动 PowerShell；缓存失效或助手解压失败时自动重新读取一次。只有这一步 PowerShell 最多等待 30 秒，其余本机命令仍为 8 秒。

### 机房硬盘导入（移动硬盘、U 盘或数据集入口）

先确认网页选中的服务器和插盘的机器一致。插移动硬盘或 U 盘后，在服务器桌面的文件管理器中打开盘符。也可把整个文件夹拷进桌面「数据集入口」快捷方式，等拷完再导入。不要直接放在桌面上。

**桌面没有快捷方式时**，在网页点「复制入口路径」，到这台服务器的文件管理器按 Ctrl+L，粘贴路径并按回车。若入口不可用或无权打开，请联系管理员核对桌面账号和入口权限，也可从网页列出的移动硬盘直接导入。

1. **到机房怎么用入口或 U 盘**：每台服务器都在数据集库所在的同一块数据盘上建了「数据集入口」（默认与数据集库同级，如 `/data1/数据集入口`），工作站桌面里有指向它的快捷方式「数据集入口」。在平台使用独立节点账号的服务器上，快捷方式放在机房桌面用户的桌面上，U 盘也会自动读取该桌面用户的挂载位置，用法相同。把整个数据集文件夹直接放进这个「数据集入口」里；也可以直接把 U 盘插到服务器上，等系统自动挂载到 `/media/<用户>/*` 或 `/run/media/<用户>/*`（平台对 U 盘只读，不会改动 U 盘文件）。如果某台服务器的入口未配置在与数据集库同一块数据盘上或入口权限未就绪，页面会说明原因并停用入口，U 盘仍可单独使用。
2. **在网页怎么确认**：登录网页进入「数据」页，选中已开通的服务器，点「上传数据集 → 机房硬盘或数据集入口」，也可点数据集栏的「机房硬盘导入」。刚插盘时点「刷新来源」。页面会列出入口里的顶层文件夹（显示名字、大小、修改时间；最近 2 分钟内仍有文件变化时标「可能还在拷贝」，提醒等拷完再确认，但不阻止导入）和已挂载的 U 盘（点「浏览目录」可只读进入子文件夹选择，也可导入整盘）。选好来源后，选「新建数据集」（默认沿用文件夹名）或「并入已有数据集」，点「确认导入」即可。
   - **从入口新建数据集**：同盘整体改名移进数据集库，瞬间完成；系统自动为整棵目录树重打该数据集的用量编号，并记录确认人为上传人。
   - **从 U 盘导入**：后台复制到数据集库，复制前检查数据盘至少还剩 64 GiB 余量，显示字节和文件进度，支持取消与沿原编号续传，每个文件复制完都会核对大小后原子落盘。
   - **何时能拔盘**。复制期间请勿拔盘。进度根据已复制的字节估算剩余时间。可以关闭弹窗或切换服务器，保持网页打开即可收到完成或暂停提示。离开网页后，回来在「机房导入记录」核对结果。若断开，接回原盘，保留文件和目录不变，点原记录的「继续」。确认该盘上的所有任务都完成后，在机房操作系统安全弹出再拔盘。到数据集列表点「浏览」核对，训练从 `/datasets/数据集名` 读取。
   - 两种导入都记入导入记录和门户操作记录。网页暂时不能用或网络中断时，保留原导入编号，用现有查询接口核对状态；暂不可查时会返回「未知，请按原编号查询」，不要另建新编号重复导入。
3. **重名和并入怎么处理**：
   - 新建数据集时，若目标数据集名已存在，系统会提示换一个新名字，或改为「并入已有数据集」。
   - 并入已有数据集时，绝不覆盖已有文件，也不会修改原数据集的上传人（门户操作记录和导入记录会写明是谁并入的）：
     - **重复文件**：同一相对路径且文件大小相同，视为重复并跳过。从入口并入时，被跳过的重复文件会同盘原子改名进 7 天回收站（7 天内可在「回收站」恢复），入口里剩下的空目录会自动删除；从 U 盘并入时，U 盘保持只读不删文件。
     - **冲突文件**：同一相对路径但文件大小不同（或与已有目录/文件类型冲突），按 `原文件名.conflict-1.扩展名`（无扩展名为 `原文件名.conflict-1`，已有则依次递增 `.conflict-2`、`.conflict-3`…；若目录与已有文件重名则在目录名后加 `.conflict-N`）换名放进数据集，并在导入结果中逐条列出源路径、新路径和两边大小。

### HTTPS 与阿里云盘分享导入

```sh local
gpuctl data import https://example.com/data.zip incoming/data.zip --dataset images
gpuctl data import https://www.alipan.com/s/SHARE_ID --dataset images
gpuctl data imports
gpuctl data import-status IMPORT_ID
gpuctl data import-resume IMPORT_ID
gpuctl data import-cancel IMPORT_ID
gpuctl data import-discard IMPORT_ID
```

链接导入只接受 `--dataset NAME`，`--project` 会报错。旧的项目目标导入不能续传，请重新导入为数据集；分享有多个文件时按返回列表加 `--file-id FILE_ID`，提取码用 `--password-code`。暂停或取消后用 `import-resume IMPORT_ID` 沿原编号和已传偏移继续，运行中或已完成的导入不会重复启动。过期直链可加 `--source-url HTTPS_LINK` 更新同一文件链接。续传后用 `import-status IMPORT_ID` 查看实际状态和已传字节。导入不自动解压或执行文件；取消保留临时文件供继续，discard 清理记录而保留已完成目标。

支持字节范围的下载源使用最多四路、每块 1 MiB 的并发读取，按原偏移顺序落盘；速度仍取决于源站和网络。连接失败只保留已经连续写入的偏移，按原编号续传；不支持字节范围的源保持单连接读取。

### 云盘文件

管理员在管理台的「云盘连接」扫码连接云盘账号；成员浏览服务器可访问的云文件，只下载到数据集（不支持 `--project`），也可把服务器上的数据集或项目文件上传到云盘：

```sh local
gpuctl data cloud list
gpuctl data cloud download FILE_ID incoming/model.bin --dataset images
gpuctl data cloud upload weights/model.bin --project my-project
gpuctl data cloud status OPERATION_ID
gpuctl data cloud cancel OPERATION_ID
```

查询或取消使用返回的原操作编号；请求断线保留原 key，不新建另一次上传。

### 删除与恢复数据集

```sh local
gpuctl data delete images
```

删除进同盘 7 天回收站，记录操作人和到期时间，可能影响正在读取该目录的任务；所有登录成员都能恢复。[回收站操作](/guide/results)同样适用于项目和输出。立即清空只给管理员。

## 日志与结果 {#results}

### 日志、进度、诊断与完成情况

算力页保留已确认的排队任务，状态未知的记录另列为「待核对」；采集过期或队列读不到时才显示「队列读数未知」。没有排队不代表请求所需显卡已空闲。

已结束任务若仍在收尾，会暂占用额度；节点确认收尾结束后自动释放额度，不改变原成功、失败或取消结果，也不会重跑训练。

任务记录在结束后保留 30 天，再移入「任务 → 记录回收站」保留 7 天。恢复只恢复记录，不重跑训练；恢复后再保留 30 天。运行中、排队、状态未知和资源尚未收尾的任务不自动清理。

```sh local
gpuctl jobs trash
gpuctl jobs restore JOB_ID
```

到期清理的是任务明细，不是文件。输出仍可按原任务 ID 拉取，或在同机容器内读 `/job-outputs/JOB_ID/`；项目和数据集不受影响。已清理明细的任务不能再通过旧任务日志入口查询，原提交 key 也不会因此启动第二次训练。

```sh local
gpuctl jobs
gpuctl queue
gpuctl watch JOB_ID
gpuctl logs JOB_ID
gpuctl logs JOB_ID --output ./job.log
gpuctl diagnostics JOB_ID --json
gpuctl completion JOB_ID --json
gpuctl reconcile-resources JOB_ID --json
```

`watch` 默认每 5 秒查询，`--interval 1` 可调整；Ctrl+C 不取消任务。日志和诊断用于排查 CPU、内存、OOM 和 worker；`completion` 查完成情况，`reconcile-resources` 收尾已结束任务的资源，不重跑训练。进度需要代码接入 `gpuq.progress.ProgressReporter`；未上报不填假进度，上报 100% 也不等于进程已结束。

诊断里的 `state` 表示采集完整性，`schedulerState` 表示任务运行状态；采集不可用不等于节点离线，完成情况用 `completion` 查询。

`logs` 默认查看最后 200 行；加 `--output 本机文件` 经门户 HTTPS 分块下载最近一次运行的完整主日志（stdout/stderr，不附加诊断摘要）。中断后保留本机临时文件和 `.gpuctl-download.json`，重复原命令从原运行、原字节偏移续传，不会混入后来重跑的日志。首次不覆盖已有文件。建议任务结束后导出；日志仍在增长或被改写导致大小变化时会暂停，应等它稳定后下载到新文件。尚未启动的任务没有运行日志，不会生成假成功的空文件。

训练任务和开发终端共享整机可用 CPU、内存，不按 GPU 张数绑核或划分内存。单卡任务也能使用全部可用 CPU 和共享内存池，GPU 仍只可见调度器分配的卡。内存按实际使用，不提前预留；所有任务合计受节点共享池限制，为系统保留余量。需要主动限制某项训练时，用 `gpuctl run -g 1 --memory-limit-gib 64 -- python train.py`。并发任务仍会争用资源，共享池耗尽可能触发 OOM。

`OMP_NUM_THREADS`、`MKL_NUM_THREADS`、`OPENBLAS_NUM_THREADS`、`NUMEXPR_NUM_THREADS`、`VECLIB_MAXIMUM_THREADS` 和 `TORCHINDUCTOR_COMPILE_THREADS` 默认取实际可用 CPU 预算向下取整、至少 1。镜像、命令或脚本显式设置的值保留；主动使用 `gpuq-ray` 时各 worker 的计算线程为 1。可按需要覆盖，例如：

```sh container
OMP_NUM_THREADS=4 OPENBLAS_NUM_THREADS=4 python train.py
python -c 'import os; print(sorted(os.sched_getaffinity(0)))'
env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc
```

部署会放宽运行中任务的 CPU 配额、容器绑核和未主动设置的内存上限，不重启任务。已排队和让位后重排的任务也使用新资源规则，编号、排位和训练命令保留。已有进程的线程池、Ray 逻辑资源和启动时资源快照不会重新初始化；要采用新启动参数，请在自己下一次启动任务或终端时使用。

GNU `nproc` 会受 OMP 环境变量影响；上面的清变量命令查看实际亲和性的核数，`GPUQ_CPU_LIMIT` 查看时间配额。`gpuctl jobs` 和 `gpuctl diagnostics JOB_ID --json` 的 `gpuMetrics` 包含每张分配卡的利用率、当前显存和本次运行采到的显存峰值（MiB）。这些是整张卡的采样，共享卡会包含其他进程；峰值按每次运行重新记录，短于采样间隔的瞬时峰值可能未采到。未采到的为未知；任务结束或采样超过 30 秒后当前值为未知，已采到的峰值保留。

### 浏览、下载与删除输出

```sh local
gpuctl files --job JOB_ID --limit 100
gpuctl files --job JOB_ID --limit 100 --cursor CURSOR
gpuctl pull --job JOB_ID model.pt ./model.pt
gpuctl pull --job JOB_ID results ./results
gpuctl pull-status ./results
gpuctl files rm old-model.pt --job JOB_ID
gpuctl outputs delete --job JOB_ID
```

`CURSOR` 使用上一页返回的 `nextCursor`，每页 1–1000 条，保持原任务和目录。输出在实际执行服务器，每个任务独立；失败或取消后已有文件也可下载，查看完成情况不是下载前置条件。

新任务和新开发终端中的 `/job-outputs/任务ID/相对路径` 提供本机任务输出的可读写入口，沿用团队共享权限，包括失败或取消任务留下的文件；可直接读取、复制和修改，部署时原文件留在原处，不复制或迁移。后续新产生的任务目录也直接可见。部署前已运行的任务和终端保持原有挂载，不因升级重启。

目录下载按首次列出的文件大小逐个核对，全部收齐才显示完成并放到目标目录。大小不符会暂停，保留原编号和下载进度，不把实际收到的字节数当作应收总数。中断重复原命令，保留 `*.gpuctl-directory.json`、`*.gpuctl-download.json` 和临时文件；沿原大小和偏移完成。源文件确实改过时，等它稳定后下载到新的本机目录；首次不覆盖已有目标。`files rm` 删一个文件或目录（目录加 `--recursive`），`outputs delete` 删该任务输出目录，均进回收站。仅这两种命令支持 `--dry-run` 预览；其他命令带该参数会在本地报错，不发送请求。

输出删除加 `--dry-run` 只预览文件或目录大小，不删除；读不到大小时显示“大小未知”，不当作 0。这里的大小不是立即释放的磁盘空间，移入回收站也不会立即腾出空间。

### 共用回收站

```sh local
gpuctl project trash list --machine SERVER
gpuctl project trash restore KEY --kind dataset --machine SERVER
gpuctl project trash purge KEY --kind dataset --machine SERVER
```

从列表复制原 `KEY` 和 `kind`，类型为 `project`、`dataset` 或 `output`。7 天内所有成员可恢复，到期自动清理；管理员可提前 purge，清除后不能恢复。恢复时若原路径已有新内容，先另存该内容再按原编号恢复。

### 改名、通知与留言

从 `queue --json` 取得完整 `nodeJobId`，改展示文本：

```sh local
gpuctl task-label get SERVER NODE_JOB_ID --json
gpuctl task-label set SERVER NODE_JOB_ID --name "中文实验名" --description "本次训练说明"
gpuctl notify JOB_ID on
gpuctl notify JOB_ID status
gpuctl notes
gpuctl note "预计今晚结束" --job JOB_ID
gpuctl note "本周维护安排" --general
gpuctl note-delete NOTE_ID
```

本站启用任务群通知后，网页的「新建任务」和项目「提交训练」可以勾选「结束时在钉钉群通知我」。命令行在训练命令前加 `--dingtalk`，例如 `gpuctl run -g 1 --dingtalk -- python train.py`。默认不选，每次只对当前任务生效。提交结果未知时沿用原提交键和原选择。任务成功、失败或被停止时，群里只显示提交人的显示名和结果。显示名含账号或不适合公开的内容时，改用「一位成员」。重新排队不会发送。

需要 @ 提醒时，在右上角账号菜单打开「钉钉群通知设置」，输入本人钉钉绑定的手机号，点「保存并开启 @」。不填号码仍可选择群通知。只有本人可查看尾号、替换、下载完整号码或「关闭并删除」。下载文件请自行保管。群通知发送时会将号码传给钉钉用于 @，正文不含手机号。删除后尚未发出的通知不再使用该号码，已经发出的请求无法收回。

改名和描述不改变命令或分配。Telegram 通知按管理员配置的收件人发送，默认关闭，关闭用 `notify JOB_ID off`；通知失败不改变训练结果。任务留言关联任务，任务终态后清理正文；非任务留言保留到手动删除，登录成员可见。

## 排队与协作 {#queue}

### 等级、让位与 checkpoint 恢复

P0–P4 越大越优先，团队成员都可使用。低等级不等于同意中断：

网页普通/高/最低预设和 CLI `--priority normal|high|idle` 对应如下；未指定策略时默认 normal。

| 预设 | 排队等级 | 让位方式 |
| --- | --- | --- |
| normal（默认） | P2 | 不自动让位 |
| high | P4 | 不自动让位，可让 idle 任务让位 |
| idle | P0 | 可立即中断，自动重排后从头运行 |

`--rank` 使用显式调度策略；以上预设在首次派发时生效，已有排队或运行作业保持原策略。

同机等待个人额度的任务也按 P4→P0 派发，同等级先来先到。高优先级暂不满足额度时，不阻塞其他可运行任务；已发送给节点的请求不会因此重复提交。

多卡队首暂时凑不齐时，后面能用现有空卡的任务可补位。不可打断任务只放行一批，随后新释放的卡为前序任务保留；`now`/`save` 任务仍可临时借用，凑够前序任务需要的卡时按约定让位，同级也仅回收这次借用。网页和 `gpuctl jobs` 显示「需要 X 张，当前可用 Y 张」或「临时借用空卡」。补位不改变提交时的重排策略；不可打断任务不会被强杀，但补位的一批可能延迟多卡任务启动。

```sh local
gpuctl run --rank P1 --yield never -g 1 -- python train.py
gpuctl run --rank P1 --yield now -g 1 -- python disposable.py
gpuctl run --rank P1 --yield save --checkpointable -g 2 -- python train.py
gpuctl run --rank P1 --yield now --restart-policy never -g 1 -- python disposable.py
gpuctl run --rank P2 --mode preempt1 -g 1 -- python urgent.py
gpuctl run --rank P2 --mode preempt2 -g 1 -- python urgent.py
gpuctl priority JOB_ID P1
```

`never` 不自动让位；`now` 可中断且不保存；`save` 保存成功后整项多卡任务让位。普通训练选择 `now` 或 `save` 默认 `on-preempt`：被抢占后用原任务编号、原优先级及原排位重排；`now` 从头运行，`save` 从 checkpoint 恢复。原输出保留，重复运行可能覆盖程序写入的同名文件；不希望重跑时明确加 `--restart-policy never`，网页选择「结束，不自动重排」。GPU 交互终端即使选择 `--yield now` 或 `--yield save --checkpointable`，默认仍为 `--restart-policy never`；只有明确指定 `on-preempt` 时才拒绝。网页恢复选项的「默认」按同一规则处理。手动取消或普通失败不自动重跑。`priority` 只改待启动任务的排序。

训练每轮结束调用 `gpuq.checkpoint.checkpoint_at_epoch_end`，启动读取 `resume_checkpoint_path()`；保存 model、optimizer、scheduler、进度和各 rank RNG，DDP 所有 rank 协同，保留退出码 75。`--checkpointable` 不替程序实现保存；保存失败或超时不强杀，缺恢复文件不从头冒充恢复。

模式 1 只让可保存的低等级任务让位；模式 2 对 now 任务立即让位，对 save 仍先保存。默认 queue 也遵守被抢占任务的 now/save 约定；普通同等级任务不互抢，仅临时借用的卡可由对应前序任务收回，never、共享和外部进程不被强杀。排队、让位、恢复与本次是否申请抢占是不同设置。

### 额度与协作区

额度是你同时能占用的显卡张数，同一张卡上的多个共享任务只算一张。提交不受额度限制；超出额度的任务先在平台排队，有额度时再派发。每台最多用卡和同时最多用卡（所有服务器加起来）两条同时生效，不同服务器的同编号显卡分别计数；没额度时留在平台排队，显示「已占用 X/Y 张卡」。账本中「等待额度（不占额度）」的任务尚未派发；已派发到节点排队的任务放在「占用额度」一组，标为「已派发，等待显卡」。已上报的分配卡号优先计入，没有上报时用指定卡号合并，没指定卡时按请求卡数保守计入；弹性作业按最大卡数计入，单个作业的卡数仍不能超过授权上限。管理员不受个人额度限制，仍受物理卡数、显存或内存资源限制；身份不改变任务约定的让位方式。

协作区提供帖子、评论、聊天、置顶与任务留言。任务留言在帖子栏最下面，点开后可查看和发布。消息上悬停或用键盘聚焦可编辑、删除有操作权限的消息，手机上这两个入口一直显示。聊天里回车发送、Shift+回车换行；输入 @ 选择成员，对方打开网站时会弹出「有人在聊天室 @ 了你」，列出最新几条：点「去聊天室」直接查看，点「我知道了」清掉提醒，点「稍后再看」本次不再弹、下次打开或有新 @ 时再弹；「协作」入口也会显示 @ 数，看到消息后自动消失；表情按钮可插入表情；图片可粘贴、拖入或点图片按钮选择，发送前在浏览器里压缩，和消息一样保留 30 天。聊天标题下一行按钮切换实验室聊天和私密聊天室，按钮多时可左右滚动。平台管理员点按钮行末尾的「+ 私密聊天室」新建并成为群主，选中私密聊天室后点标题旁的「成员与设置」可查看成员；群主和聊天室管理员可改名、拉人、移出普通成员，只有群主能设管理员、移出管理员或删除聊天室。删除会把聊天室的聊天记录、图片和 @ 提醒一起删除，无法恢复；不在聊天室里的人（包括平台管理员）看不到这个聊天室和其中的消息、图片。CLI 入口为 `gpuctl help community`、`community posts`、`community show ID`、`community post --title TITLE --body-file FILE`、`community comment ID --body TEXT` 和 `community chat --body TEXT`。反馈附机器、任务编号、时间与复现步骤，不贴密码或私密数据。

管理员发布公告可选全部成员、指定成员、管理员或成员，控制置顶、登录弹窗、布局和颜色。接收者点「我知道了」后跨浏览器记住；「稍后再看」只关闭本次提醒，公告更新可重新提醒。

如果本站已接入钉钉群，新发全员公告默认勾选「同时发到钉钉群」。取消勾选或在 `gpuctl community post --kind announcement --title TITLE --body-file FILE` 后加 `--dingtalk off` 即可只发站内，显式开启用 `--dingtalk on`。勾选时会提示「全文将发到钉钉群」。发布前请确认内容适合全群阅读。群消息包含标题、正文（最多 1200 字）和本站链接，命令示例照常显示。标题或正文含私网或 Tailnet IP、带端口的主机地址时，群里只发站内阅读链接，管理员可在同步状态中查看原因。定向公告和每月清理提示不会发到群里。

管理员刷新「全部公告」或运行 `gpuctl community show ID` 查看同步状态。「未知」时请按原编号核对群消息，系统不会自动重发。编辑、置顶或删除会取消尚未发出的版本，无法修改或收回已发出或正在发送的群消息。需要更正时请另发公告。

每月 1 日北京时间 10 点，系统提醒全站成员备份和清理个人文件，七天内重启会补发。请先拉取重要输出，再整理临时文件、旧模型和实验结果。移入回收站仍占空间，七天后自动清理。系统提醒不会扫描个人文件、调用 AI 或删除数据。AI 助手应转达提醒，未经用户明确批准不得删除文件。

同一数据盘连续两次有效采样达到 90%、95%、98% 时，系统分别提醒空间不足、紧张、严重不足。升级立即提醒，同级每 24、12、6 小时最多更新一次。低于 88% 自动解除，失联或过期读数不会解除预警。首页汇总尚未解除的预警，历史记录见协作区「全部公告」。

本站启用钉钉群告警后，服务器持续失联、数据盘空间不足、进入维护及相应恢复都会在群里提醒。单台服务器的提醒会写明算力页上的完整机器 ID。主站不发送借用服务器的提醒。管理员可在对应存储公告上查看群告警发送结果。外部探测器需要单独部署，它报告的是从探测点能否访问主站。

网页和 CLI 分开确认系统存储公告，未确认前会继续提示。CLI 未读重要公告写入 stderr，常规命令使用 `--json` 时，未读系统提醒也会出现在顶层 `storageNotices` 数组里，不改变 `data` 内容。`gpuctl community announcements` 查看，阅读后用 `gpuctl community ack ID --revision N` 确认该版公告。此处 N 选择阅读的公告内容，不是文件上传或训练放行条件。

## 常见问题 {#troubleshooting}

### 安装后找不到 gpuctl 或想确认版本

Linux、macOS 或 WSL 上，如果安装器提示「客户端已保存」但「未创建 gpuctl 命令入口」，说明下载和安装已完成，退出码为 0。可直接运行下列命令，也可以把客户端软链接到 PATH 中可写的目录，命名为 `gpuctl`。下载、语法检查或保存客户端失败仍返回非 0。

```sh local
node "$HOME/.local/share/gpuq-console/gpuctl.mjs" --version
```

若入口已经创建，按安装器提示重新打开终端或在当前终端设置 PATH，再运行 `gpuctl --version`。如果版本仍不对，用 `command -v gpuctl` 核对当前命令指向的文件，或检查研究工具包装器是否仍使用旧副本。

### 请求超时、终端未知或传输中断

保留输出的任务/会话/传输编号，先查原操作。写请求恢复用原 key、原路径、大小及偏移，不把未知当作已失败或未执行；终端输入不重放。已明确结束的失败训练，需要重新运行时由成员显式新建任务，旧失败记录保留。

提交超时且没有任务编号时，用 `gpuctl jobs --key 原提交UUID --json` 查询。该查询直接查当前平台保存的原 key，包含已结束、未出现在普通列表里的任务；返回的 `id` 才是后续 `watch`、`diagnostics` 使用的任务编号。同一个 key 可能被不同成员分别使用，按 `userId`/提交者确认自己的记录。结果为空只表示当前记录未找到，不能据此换 key 重投。

### 容量、模型和网络问题

上传必须容纳本次字节并留下 64GiB 安全余量；工作区、数据集各看实际目标盘。共用数据从 `/datasets` 直接读取，不能复制进工作区；读数未知不填零。模型报错检查 `/workspace` 或 `/datasets` 路径、依赖和文件大小。

在项目开发终端诊断网络，代理地址由管理员提供：

```sh project
gpuq-network show
gpuq-network check https://pypi.org/simple/
gpuq-network exec --proxy http://PROXY_HOST:PORT -- python -m pip install -r requirements.txt
```

容器内可安装 Python 或系统包；不要修改宿主系统盘，也不要把含密码代理写进项目或反馈。

### 维护与管理员操作

维护横幅显示全平台或单机原因，暂停新训练、终端输入和新的文件写入/传输；仍可查状态、历史、日志、取消和关闭终端。开启维护不结束已有训练或后台服务，恢复后已结束任务不自动重跑。

从网页头像菜单进入管理台。成员表将待审批成员放在最前。账号、角色和停用在统一门户管理。

点成员旁的「编辑」。新勾选的服务器默认填入该机的全部卡数，已设置的单机额度保持不变。例如，要让成员能用所有服务器、同时最多用 8 张卡，勾选所有服务器后把「同时最多用卡」填为 8。总上限不能超过所选服务器的单机上限之和。「批准全部额度」会把单机和总上限都设为最大值。

维护表每行对应全平台或一台服务器。开启时填写原因，解除时确认。云盘连接用阿里云盘 App 扫码授权，可重新授权或断开。操作成功后关闭弹层并刷新状态，失败时保留填写内容和错误信息。

在管理台的「服务器展示」可调整「未开通服务器显示匿名忙碌数据」。开关默认打开，主站和每个团队站各自保存。关闭后，未开通成员可看到本站的显卡读数和 MIG 状态，进程只显示「使用中」和显存。设置保存后立即生效，修改记入本站操作记录。

```sh local
gpuctl maintenance status
gpuctl maintenance on all --reason "存储诊断维修"
gpuctl maintenance off all
```

`all` 可换成单台服务器 ID，解除全平台维护不解除单机维护。启用统一身份后，账号、密码、角色和邀请码在统一门户维护；计算平台管理员仍可查看成员和分配卡数额度：

```sh local
gpuctl users
gpuctl grant USERNAME --machine SERVER=2 --total 2
```

其他团队的服务器只有管理员能借用，不能开给成员。算力页不显示这些服务器；网页在新建任务和项目的服务器选择里，从“其他团队”分组直接选；命令行：

```sh local
gpuctl borrow
gpuctl borrow run SERVER -g 1 -- python train.py
gpuctl borrow run auto -g 1 -- python train.py
gpuctl borrow ssh SERVER
```

借用任务固定按最低优先级运行：对方要用卡时立即让出、自动重新排队，并通知提交人；借用任务之间可以共用一张卡，不和对方的任务共用。借用的 GPU 终端（`gpuctl borrow run SERVER -g 1 --interactive`）遇到原团队临时索回时不会断开。终端里用显卡的程序会停止，显卡空出来后自动接回，闲置时间重新计算。因闲置释放的卡不会自动接回。

网页的统一账号入口前往门户个人中心；只有门户所有者能管理全局账号和委派应用负责人，AMAX 管理员不会自动取得这些权限。

### 登录过期或换账号

登录失效时 `gpuctl login USERNAME`，主动退出用 `gpuctl logout`；换账号后重新选服务器和项目。登录失效不停止已有训练，客户端不保存明文密码。管理员改密码、停用或改角色会撤销该账号会话。

网页登录过期后，重新登录会回到原来的页面。如果当时正在填表或写消息，页面不会跳走，顶部出现一条提示：点「在新标签页登录」，登录后回到原标签页，填的内容还在，可以接着提交；点「不保留，直接登录」则放弃这些内容。
