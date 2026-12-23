# GPUQ 当前入口

GPUQ 源码来自现役 a314 型协调器。节点使用系统 Python 3.10；任务环境来自 OCI 镜像。发布包由 `scripts/build-node-release.py` 读取当前源码构建，所有机器用同一份代码。

| 功能 | 入口 | 回归 |
|---|---|---|
| 调度、优先级/FIFO、抢占、指定 GPU、弹性、资源收尾 | `gpuq/coordinator.py`、`policy.py`、`sharing.py`、`hami.py` | `tests/gpuq-priority.test.py`、`gpuq-preempt-draining.test.py`、`gpuq-cancel-draining.test.py`、`gpuq-cgroup-descendants.test.py` |
| 归还后再次用卡、资源保护与日志 | `gpu_guard.py`、`gpu_idle.py`、`coordinator.py` | `tests/gpuq-idle-guard.test.py` |
| 运行中整组显卡使用观察 | `gpu_idle.py`、`coordinator.py`、`mig.py` | `tests/gpuq-idle-observe.test.py` |
| 闲置释放开关与整组租约归还 | `config.py`、`gpu_release.py`、`store.py`、`coordinator.py`、`mig_auto.py`、`gpu_metrics.py` | `tests/gpuq-idle-release.test.py` |
| 原 key 提交、SQLite 事务、日志与分配历史 | `store.py`、`submission.py` | `tests/gpuq-allocation-history.test.py`、`gpuq-friction.test.py` |
| 标签与显示名、状态/日志查询、取消/重试 | `cli.py`、`job_display.py`、`protocol.py`、`rpc.py` | `tests/gpuq-job-display.test.py`、`gpuq-protocol.test.py` |
| SDK 进度、epoch checkpoint、重跑路径、batch 计算 | `progress.py`、`checkpoint.py`、`elastic.py` | `tests/gpuq-friction.test.py`、`gpuq-priority.test.py` |
| 多机队列、原编号等待与重试 | `cluster.py`、`cluster_node.py`、`fleet.py` | `tests/gpuq-friction.test.py`、`gpuq-generic.test.py` |
| 显式普通文件传输、dry-run、部分文件续传 | `sync.py`；平台目录传输仍为 `node/transfer-jobs.py` | `tests/gpuq-generic.test.py`、`gpuq-friction.test.py` |

## 立即让位时主进程先退出

任务选择立即让位（`now`），且调度器已送达 TERM 后，启动进程退出不代表整个容器已退出。控制组里还有子进程时，调度器等原宽限期结束，复查原服务实例和剩余进程，再对该服务执行 KILL。重启后遇到已经进入 `DRAINING` 的同类任务也沿用原期限，旧清理动作等进程退出后再执行。

若原动作因主进程已退出、服务暂时找不到或先进入 `DRAINING` 而跳过，重新确认原实例和子进程后，沿用原动作编号重试。已记下 KILL 送达时间的动作只补记完成。借卡收回已经直接发送 KILL，不因主进程退出再发一次。

控制组清空、显卡通过原有释放检查后，才归还租约。子目录读不到，或进程表已空但内核的 `cgroup.events` 仍显示有进程时，保留租约。任务沿用原重排策略，`on-preempt` 按原编号重新排队，可能从头运行。未送达 TERM 的立即让位、普通退出和等待保存进度的任务不触发这项补救。

## 运行中的显卡观察

调度器按本次运行和整组租约计时。任一卡或切片上有本次运行的进程就清零，利用率和显存读数不参与判断。每轮使用已有的计算进程快照。没有看到自己计算进程的整卡任务还要核对图形等进程，全节点每 5 秒最多发起一次后台补查，上一轮未完成就不再提交。切片复用原有 MIG 查询。进程表缺失、归属不明、隔离冲突和过期采样均中断观察。默认关闭闲置释放，连续 30 分钟没有自己的进程时只记录到期，任务、租约和队列不变。

临时计时保存在 SQLite `settings` 的 `gpu-idle-observation`，状态切换时保存，稳定时约每 5 秒合并写一次。同次开机短暂重启只保留已保存的连续秒数，恢复扫描期间不增加。等候补查时不增加秒数，已知用卡立即清零。空表只消费一次，计时只到发起补查的时点。补查超时、任务或分配变化即丢弃旧结果。采样间隔或采样耗时超过 `max(3 × tick_seconds, tick_seconds + 2 × nvidia_timeout_seconds, tick_seconds + 5 + nvidia_timeout_seconds)`（默认 11 秒）要重新计时。只在两次采样之间运行的极短进程可能看不到。

只有节点配置 `gpuq.release_idle_gpus` 为布尔值 `true` 且调度器不在 `observe_only` 模式时，才启用闲置释放。改变有效开关会丢弃旧窗口和未完成的补查结果，存量运行从下一次可信采样起计。开关不变时，短暂重启仍可延续计时。无单独的 CLI 或 RPC 释放命令。

启用后，调度器先处理原有动作、扩卡和团队索回。健康正常、本轮有完整空闲样本且整组连续闲置满 30 分钟时，调用 `gpu_release.release_due`，无需有人排队。每次运行在一次 SQLite 事务里归还整组租约、关闭分配历史、清理本次补位和计时，并写入 `GPU_IDLE_RELEASED` 事件及本次运行的释放标记。任务和进程继续运行，原申请与原分配保留。活动期间读取到的有效卡列表为空，不能给同一次运行重新分卡。再次派卡仍须满足现有的空闲确认和隔离规则。运行结束时清除活动标记，历史和事件继续保留。

GPUQ 的 `status`、`show`、`job_watch` 在本次运行已释放显卡时提供 `gpu_release`。节点把它传给门户，门户按运行编号保留 `gpuRelease`。原申请的 `gpu_count` 和 `cards` 不变，当前分配为零。任务结束后从最后一次运行的分配历史读取释放时刻，重新排队和新的运行不沿用。空进程表或空分配本身都不能证明已释放。

已释放且仍运行的任务在下一轮按持久标记进入守护。关闭新释放后继续守护，`observe_only` 下不发信号。整卡沿用唯一的后台 XML 查询，MIG 使用当前 GI/CI 和进程表。首份结果未到、结果不全或仍有进程待处置时，相关资源暂停派发。不撤销新租户的租约，不把永久释放加入临时接回表。

信号在后台发给用卡进程。任务的 systemd 运行编号必须一致，并以 pidfd 固定目标，核对进程启动时刻和 cgroup。映射用户在 Podman 用户命名空间内重新核对。日志追加失败不撤回释放。只要存在已归还卡的活动任务，回滚必须保留守护能力。

GPU 终端沿用借用终端的 PTY 输出。启用闲置释放后，首个确认空闲满 25 分钟的样本会先保存本窗口的提醒标志。同一窗口重启后不重复提示。恢复用卡或观测中断会清除标志。只向终端写提示，不写入批任务的日志或管道。错过整段提醒时间不补发倒计时。原团队临时索回仍优先，永久释放不进入接回表。

## 节点命令的卡数

`gpu submit` 和 `gpu run` 每次都要写明卡数，单机、`--host` 和多机 `--hosts` 一样。仅 CPU 写 `-g 0` 或 `--cpu-only`，不占卡、不抢卡，仍会等待依赖完成。卡数与卡号分开写。

| 需要的资源 | 参数 |
| --- | --- |
| 仅 CPU | `-g 0` |
| 任意一张整卡 | `-g 1` |
| 指定 0 号卡 | `-g 1 --gpu 0` |
| 指定两张卡 | `-g 2 --gpu 0,2` |
| 半张卡（一个 MIG 切片） | `-g 1 --slice` |

弹性任务用 `-g` 写最大卡数。共享同样要写 `-g 1` 和指定卡号。回归见 `tests/gpuq-cpu-only.test.py`、`tests/node-cpu-only.test.py`。

组件忽略不认识的字段；当前操作读取真实 GPU/systemd/cgroup 状态。初始化直接创建当前数据库结构，已有当前格式数据库直接读取，不修改用户数据。

原 key 用于提交去重和传输锁命名；SQLite 事务及 GPU/显存预算维持任务与资源状态。进度只作观察，checkpoint 保存失败仍如实返回失败，不能把未知状态报成完成。`yield=legacy` 是当前可选的调度策略值，`compatible_world_sizes` 是 batch 数学函数，两者均非旧平台适配。

普通文件传输直接执行，支持显式 dry-run 和 partial 续传。任务通知走 Portal `notifications.job`/`job-notifications.mjs`，CLI 入口为 `gpuctl notify`。

## 更新时的运行中任务

`daemon.py` 停止时只关闭 RPC、线程、数据库与 daemon 锁；任务由 `backends.py` 启动为独立 systemd user unit。新 daemon 从同一数据库读取原 attempt 与租约，按当前 unit/cgroup 状态继续观察。

升级时把新 pyz 安装到新的发布目录，既有 `archive_path`/`gpuqArchive` 和启动入口定位新发布；运行中任务继续使用原路径。使用 HAMi 的节点也把既有 `hami/libvgpu.so` 独立复制到新 pyz 相邻目录，不改旧库。Python zipimport 后续导入仍会按路径重开 pyz，因此保留旧发布目录和任务的只读运行时副本，不覆盖其文件。只重启 GPUQ daemon，不停止任务 unit、容器、workload slice 或 user manager；同一数据库/socket 始终只有一个 daemon。所有节点按同样步骤升级，无需等待运行中任务结束；由指定安装者在总控批准后执行，并核对重启前后运行中任务的 unit 与 PID 不变。

本地 SQLite/SDK/字节回归不能代替真实 systemd、NVIDIA/HAMi、跨机网络和灰度安装；发布与回退仍由指定发布者、安装者执行。
