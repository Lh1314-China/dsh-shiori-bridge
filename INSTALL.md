# 安装 dsh-shiori-bridge

跨会话通信插件：一个会话能看见别的会话在聊什么，把不同任务派给几个子代理并行去干，
并把持久的「会话」和一次性的「子代理」分清楚。

要求：DeepSeek Harness（Cordis 内核）、Node.js >= 22。只对**同一个 DSH 进程**里的会话生效。兼容范围以 `package.json` 的 `engines` / `dsh.compatibility` 为准。

---

## 三步装好

### 第 1 步：把插件放进 profile

profile 目录默认在 `%USERPROFILE%\.dsh\profiles\<名字>`（Windows 上通常是 `desktop`）。

**方式 A：一键包（推荐）**

解压 `dsh-shiori-bridge-<版本>-oneclick.zip`，运行里面的 `install.ps1`（或 `install.cmd`）。
脚本会把这个包里的 tgz 装进指定 profile，并把它写进 `dsh.profile.bundles`；具体参数和干跑方式见包内 `README.md`。

**方式 B：npm 安装（有 tgz 或已发布）**

在 profile 目录里执行（文件名以实际附带的 tgz 为准）：

```bat
cd %USERPROFILE%\.dsh\profiles\desktop
npm i .\dsh-shiori-bridge-<版本>.tgz
```

或从 npm 装：`npm i dsh-shiori-bridge@latest`。

### 第 2 步：确认它在 profile 的 bundles 里

CLI / 一键包会把它写进 `<profile>\package.json` 的 `dsh.profile.bundles`：
那一行应是 `"dsh-shiori-bridge"`，`dependencies` 里对应一条由 npm 写入的版本。
如果手动安装，就把 `"dsh-shiori-bridge"` 加进 bundles；版本号以 `package.json` 为准，不要手抄。

也可以用 CLI 一条命令代替手改：

```bat
dsh plugin --profile desktop add <插件包路径或包名>
```

### 第 3 步：重启 DSH，自检

完全退出 DSH 再打开。新建一个会话，让 agent 调一次：

```text
bridge_list
```

能列出同一 DSH 里**别的会话**的标题和醒/睡状态，就算通了。

再验一次认人：

```text
bridge_target  <上面列表里的任意一个 session id>
```

会回答它是「会话」「子代理」还是「探针」，活没活、归档没归档、投不投得进。

---

## 装完你会得到什么

14 个工具：`bridge_list` / `bridge_target` / `bridge_read` / `bridge_presets` /
`bridge_send` / `bridge_relay` / `bridge_rename` / `bridge_dispatch` / `bridge_synthesis` /
`bridge_plan` / `bridge_plan_run` / `bridge_roster` / `bridge_wake` / `bridge_probe_turn`，
外加左侧栏的会话面板（`/__bridge/panel`）和只读诊断端点（`/__bridge/diag`）。

数据落在 `~/.dsh/shiori-bridge/`：`delivered.jsonl`（投递尝试）、`dead.jsonl`（死信）、
`wake.jsonl`（冷唤醒）、`dispatch-abort.jsonl`（中断现场）、`roster.json`（主脑名单）。
不需要就整个目录删掉，插件会重建。

---

## 排错

| 现象 | 先看 |
| --- | --- |
| 完全没有 `bridge_*` 工具 | `<profile>\package.json` 的 `dsh.profile.bundles` 有没有加；`node_modules\dsh-shiori-bridge\package.json` 在不在；重启了没有 |
| 工具在，但 `bridge_wake` 报错 | 内核没有 `agents.resume`。`bridge_send` / `bridge_list` 等不受影响，见 README「兼容性」 |
| `bridge_relay` 说「判不了树」 | 老内核没有 `subagents.rootOf`；可以递，但会标 risk。见 README「兼容性」 |
| 列表里没标题 / 很慢 | 没有 `sessionProjectionCache` 时会退回读日志，慢但正确。见 README「兼容性」 |
| 投递一直排队 | 目标在跑（忙态排队，TTL 30 分钟）。`bridge_list` 看队列；超时进 `dead.jsonl` |

---

## 卸载

```bat
dsh plugin --profile desktop remove dsh-shiori-bridge
```

或从 `dsh.profile.bundles` 删掉那一行、删 `node_modules\dsh-shiori-bridge`，然后重启。
`~/.dsh/shiori-bridge/` 可以留着（下次装回来还认得主脑名单），也可以删。

## 注意

- 面板与诊断端点**没有鉴权**，只在本机用，别把 DSH 的端口暴露到局域网。
- 桥不跨工作区、不做远程投递；它只编排**同一个 DSH 里**的会话与子代理。
- 称呼闸（拦截写给外部 agent 的消息）**默认不启用**（名单为空）：要启用，在 profile 的 `cordis.patch.yml` 里给本插件加 `externalAgents: ['外部助手名', ...]`。默认主脑也**未设置**：用 `bridge_roster main-set <会话 id>` 指定。
