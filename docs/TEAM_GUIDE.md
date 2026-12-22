# 使用指南

团队网站的精简指南。网页和命令行用同一个账号，项目、任务和数据两边都看得到。

## 开始使用 {#start}

### 注册与登录

打开团队网址，用团队管理员给的邀请码注册并登录。能同时用几张卡由团队管理员设置，还不能提交时找团队管理员。

团队管理员在头像菜单的「管理台」生成邀请码、给成员设额度。

### 安装命令行客户端

只用网页不用安装。命令行客户端 gpuctl 需要 Node.js 22.13 或更高版本；安装只写用户目录，不需要管理员权限，更新时再运行一次同样的命令。

Windows（PowerShell）：

```powershell local
$installer = Invoke-WebRequest 'https://gpu.example.com/install.ps1' -UseBasicParsing -MaximumRedirection 0
& ([scriptblock]::Create($installer.Content))
```

Linux、macOS 或 WSL：

```sh local
curl -fsSL https://gpu.example.com/install.sh | sh
```

### 登录并选服务器

```sh local
gpuctl login USERNAME
gpuctl use SERVER
```

`SERVER` 是网页算力页上的服务器名。

### 跑完一次训练

1. [项目与代码](/guide/development)：建项目、上传代码、装依赖。
2. [提交训练](/guide/training)：整卡或半张卡。
3. [数据集](/guide/data)：上传训练数据。
4. [日志与结果](/guide/results)：看日志、下载结果。

## 项目与代码 {#development}

### 建项目

```sh local
gpuctl project create my-project --repo https://github.com/ORG/REPO.git
gpuctl project use my-project
```

`--repo` 可以不写。代码在容器里的 `/workspace`。

### 上传代码、装依赖

在本机代码目录上传：

```sh local
gpuctl push .
```

打开项目终端装依赖：

```sh local
gpuctl ssh
```

```sh project
python -m pip install -r requirements.txt
exit
```

工作区只放代码和小文件，训练数据放[数据集](/guide/data)。终端断开后用 `gpuctl ssh --reconnect 会话ID --machine SERVER` 连回，`exit` 才结束。

## 提交训练 {#training}

在网页新建任务或用项目训练配置提交时，先选「仅 CPU」、半张卡或整卡数量。卡数初始留空，0 表示仅 CPU。点「用这张卡新建任务」会直接带上卡号和数量。

### 整卡

```sh local
gpuctl run -g 1 --name baseline -- python train.py --data /datasets/images --output /outputs
gpuctl jobs
```

每次 `gpuctl run` 都要写明卡数，漏写会报错。`-g 0` 只用 CPU，`-g 1` 用一张显卡，`-g 1 --gpu 0` 指定 0 号卡。`--` 后面是你的命令。结果写到 `/outputs`，每个任务单独一份。

### 半张卡

```sh local
gpuctl run SERVER -g 1 --slice -- python train.py
```

网页提交时选「半张卡」。半张卡约 41 GiB 显存，和同卡另一半互不影响，算 0.5 张额度。平台自动挑：先用已经切开的卡空着的另一半；没有时切开一张空卡，任务先显示「正在切出半张卡，稍后开始」。一个任务只用半张卡，要多卡请用整卡。

算力页上蓝色的卡标着「借用中」：平台管理员的任务正借用它，对你来说可用，照常提交即可，借用任务会让出。直接在服务器上跑 `nvidia-smi` 仍能看到它占着的显存。

### GPU 终端的闲置提醒

闲置释放默认关闭。启用后，带显卡的终端连续 25 分钟没有自己的用卡进程会提示一次。满 30 分钟释放整组卡，保留终端和 CPU 进程。断开连接照常计时。闲置释放后需要新开带显卡的终端，只有借用卡被原团队临时索回时才会自动接回。

### 仅 CPU

整理数据或做不用显卡的评测，网页选「仅 CPU」，命令行写 `-g 0` 或 `--cpu-only`。任务不占卡、不计入卡数额度，仍可查看日志、取消任务和取回结果。不要同时指定卡号、半张卡、共享、弹性、显存或带显卡的终端。

先准备、再训练时，在同一台服务器的同一个项目里分别提交。让准备程序把结果写到 `/outputs/ready`。

```sh local
gpuctl run SERVER -g 0 -- python prepare.py --output /outputs/ready
gpuctl jobs
```

把下面两处 `PREP_JOB_ID` 换成准备任务的完整编号，按程序需要调整参数。准备成功后才给训练分配显卡，已派发到节点的训练在等待时计入卡数额度。

```sh local
gpuctl run SERVER -g 1 --after PREP_JOB_ID -- python train.py --data /job-outputs/PREP_JOB_ID/ready
```

### 交互调试

```sh local
gpuctl run -g 1 --interactive
gpuctl ssh --job JOB_ID
```

`JOB_ID` 在 `gpuctl jobs` 里看，任务变成 RUNNING 后再连。里面可以反复跑脚本，`exit` 结束并释放卡。

### 优先级

默认是 normal。`--priority high` 排在前面；`--priority idle` 只用空闲的卡，别人要用时会被中断，自动重新排队从头跑。

### 停止

```sh local
gpuctl cancel JOB_ID
```

## 数据集 {#data}

数据集放在 `/datasets`，团队成员共用，训练时直接读，不要复制进工作区。

```sh local
gpuctl data upload ./images --name images
gpuctl data list
gpuctl data download images ./images
```

上传中断时，重新运行原命令会接着传。网页「数据」页也能上传、浏览、下载，或点「本机导入」从数据盘「数据集入口」和只读 U 盘入库（并入时不覆盖已有文件，同路径不同大小另存为 `.conflict-1`）。

## 日志与结果 {#results}

```sh local
gpuctl watch JOB_ID
gpuctl logs JOB_ID
gpuctl files --job JOB_ID
gpuctl pull --job JOB_ID results ./results
```

`watch` 按 Ctrl+C 只停止查看，不会停任务。失败或取消的任务也能下载已经写出的文件。网页「任务」页也能看日志、下载结果。

## 常见问题 {#troubleshooting}

### 装完找不到 gpuctl

重新打开终端再试；还不行就运行：

```sh local
node "$HOME/.local/share/gpuq-console/gpuctl.mjs" --version
```

### 登录过期或换账号

运行 `gpuctl login USERNAME` 重新登录，不影响正在跑的训练。

### 提示没有额度或不能提交

找团队管理员。
