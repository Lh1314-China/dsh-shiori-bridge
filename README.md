# 汐儿的桥 · dsh-shiori-bridge

版本 0.9.1 · MIT

跨会话的桥：让一个会话看见同一 DSH 里其它会话在聊什么，把活分给多个子代理并行做完，再把结果收回来。

## 它能做什么

- 列出最近会话的标题、是否在跑、开始了多久，先判断「这件事有没有已经存在的讨论」。
- 读某个会话最近几轮对话，返回有界摘录，不把整份日志灌进上下文。
- 把任务并行分给 1–5 个子代理：`tasks` 各领一条不同任务，或 `task` + `count` 问同一件事多遍。
- 让两个子会话互相听见：把 A 的最新回答原样转给 B，可等 B 回话。
- 把多个会话的最新回答压成一份「一致 / 分歧」对照块，只用字符 bigram 相似度，不调模型。
- 维护一个内存项目板，记录谁负责哪件事、卡在哪个依赖；也能把已关闭的旧会话叫起来补做一件事。
- 在左侧栏提供一个面板，显示会话与主脑名单；数据来自 Host 的 `/__bridge/panel`，缓存 30 秒。

### 工具

| 工具 | 做什么 |
| --- | --- |
| `bridge_list` | 列出最近会话：标题、是否活跃、开始多久前（条数由 `maxSessions` 控制） |
| `bridge_read` | 读某个会话最近几轮用户/助手消息，按 `max_chars` 截断 |
| `bridge_presets` | 列出 `bridge_dispatch` 可用的 agent 预设名 |
| `bridge_send` | 给一个空闲会话递一句话并等它回复；忙的会话直接拒绝，不打断 |
| `bridge_relay` | 把 A 的最新回答转给 B，附带一句说明；可传 `wait_ms` 等 B 的新回答 |
| `bridge_rename` | 按话题给会话改名，标题固定为用户命名，自动命名不再覆盖 |
| `bridge_dispatch` | 并行派 1–5 个子代理，收齐每条结果与子代理状态 |
| `bridge_synthesis` | 把 2–9 个会话的最新回答压成对照块：共同点、分歧点、相似度 |
| `bridge_plan` | 项目板：`add` / `update` / `list` / `remove` / `dump` / `restore` |
| `bridge_plan_run` | 恢复一个已关闭会话，投一件任务并等它做到 idle（设计验证用） |
| `bridge_roster` | 主脑名单：`list` / `add` / `remove` / `clear` / `main` / `main-set` |
| `bridge_wake` | 探测已关闭会话能否恢复：无参时新建一次性探针会话；带 `session_id` 时恢复目标 |
| `bridge_probe_turn` | 在固定探针槽位投一句话，看它会不会自己跑一轮；`resident=true` 保留 agent |

## 装之前要知道

- 只对**同一个 DSH 进程里的会话**生效：不跨工作区，不做远程投递，不碰别的机器。
- 写操作会改动目标会话：`bridge_send` / `bridge_relay` / `bridge_plan_run` / `bridge_probe_turn` 会追加 user 消息，`bridge_wake` / `bridge_plan_run` 会改会话文件的 mtime。不需要时别对着正在用的会话调。
- 忙态保护：`bridge_send` 只接受 `running=false` 的目标，忙会话会被拒绝而不是排队打断。
- `bridge_plan` 是**内存草稿板**，DSH 重启即清空；要留就先用 `dump` 导出，重启后用 `restore` 装回去。
- `bridge_probe_turn` 的槽位会话会留在磁盘上，数量由 `probeSlots` 封顶；这是探针机制本身，不是残留 bug。
- 账本落在 `~/.dsh/shiori-bridge/`：`delivered.jsonl`（成功投递）、`dead.jsonl`（投不下去的死信）、`wake.jsonl`（冷唤醒）。排障先看这三本账；可用环境变量 `DSH_BRIDGE_DIR` 改目录。
- 客户端面板由 `client.js` 提供，装完重启 DSH 后出现在界面里；插件自身不需要额外端口。

## 和谁一起用

| 插件 | 为什么 |
| --- | --- |
| `dsh-shiori-driver` | driver 把任务派给工人会话后，用 `bridge_list` / `bridge_read` 能看到工人做到哪一步，不必等 driver 下一次收卷才知道 |
| `dsh-shiori-shore` | shore 的「新消息唤醒」会往指定会话投一条摘要；被叫醒的会话可以用 `bridge_read` 回看上下文，再用 shore 的收件箱工具处理 |
| `dsh-cortex-memory` | 用 `bridge_synthesis` 把多个会话的结论压成对照块后，再决定哪几条值得 `cortex_write` 成长期记忆；桥只做对照，不替你判断该记什么 |

## 需要额外装的软件

不需要。插件随 DSH 运行，只依赖 DSH 自带的 Node.js 运行时（Node ≥ 20），不调用外部程序、不联网。

## 安装

### 一键包（Windows）

1. 解压压缩包到任意目录；
2. 双击 `install.cmd`；
3. 想先看它要做什么，就在 PowerShell 里跑 `.\install.ps1 -DryRun`（不会改任何东西）。

脚本会找 `dsh` 命令、校验 SHA256、备份 profile 的 `package.json`，再装进 `desktop` profile。装完**重启 DSH** 生效。

### npm

```powershell
dsh plugin --profile desktop add dsh-shiori-bridge@0.9.1
```

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-shiori-bridge
```

数据目录 `~/.dsh/shiori-bridge/` 可保留；删掉只会丢账本与主脑名单。

## 许可

MIT © 2026 Lh1314-China
