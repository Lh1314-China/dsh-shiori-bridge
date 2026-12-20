# 会话桥 · dsh-shiori-bridge

跨会话的**桥**。让一个主脑会话看得见别的会话在聊什么，也能把活分出去、收回结果。

不跨工作区，不做远程投递；所有操作只对**同一个 DSH 里的会话**生效。

## 两种对象：会话 ≠ 子代理（v0.9 分清）

桥以前每个工具都只说 session id，可这同一个 id 有时指一个持久的「我」，
有时指 `bridge_dispatch` 拉起来、跑完就 dispose 的「手」。现在先认人，再动手。

| | 会话（session） | 子代理（subagent） |
| --- | --- | --- |
| 是什么 | 持久的「我」，重启后还在 | 一次性的「手」，一次调用生灭 |
| 磁盘 | 有 header，可按 id 寻址 | 有 child session（origin=subagent），只是过程记录 |
| 谁能拉起 | `bridge_wake` / `bridge_plan_run` / send 的冷唤醒 | 只有 `bridge_dispatch` |
| 投递 | `bridge_send` / `bridge_relay` 都收 | `bridge_send` **一律不收**（活着也不收）；`bridge_relay` 收，但只递还活着的——冷掉的会被拒 |
| 在哪看见 | `bridge_list`（默认） | `bridge_list kind="subagent"` |

三条落到行为上的规矩：

1. **桥不猜身份**：投之前先 `bridge_target`，它说清这是会话、子代理、探针，还是根本不存在。
2. **冷掉的手不复活**：send / relay 的冷唤醒路径拒子代理和探针（和 wake / plan_run 一致）——
   以前这条路是漏的，冷掉的手会被 resume 成一个来历不明的「我」。
3. **dispatch 的 childId 只是指针**：跑完就 dispose，之后不可再 send；要能反复对话，用会话。

两条收口（0.9.1，只读复核挖出来的）：

- **探针按配置认，不按名字猜**：`probeSlots` 可以自定义成任何名字，只看 `bridge-probe-` 前缀
  会把自定义槽位当成会话唤醒并投话。现在 `kindOf` 拿 `config.probeSlots` 派生出的集合一起判。
- **归档是三态**：没有归档服务 = 没归档（放行）；服务在但读失败 = **不知道** → 不投、不列入名单。
  以前「读不到」被折成「没归档」，列表在喊读不到、投递却在静默放行。

## 工具（14 个）

### 看

| 工具 | 做什么 |
| --- | --- |
| `bridge_list` | 列出最近的会话：标题、醒着还是睡着、多久前开始。`kind` 选 `session`（默认）/ `subagent` / `all` |
| `bridge_target` | 投前认人：这个 id 是会话、子代理还是探针；活没活、归档没、投不投得进 |
| `bridge_read` | 读某个会话最近几段对话（有截断，不是全量日志） |
| `bridge_presets` | 列出可用的 agent 预设名（给 dispatch 选人格用） |

### 送 / 读

| 工具 | 做什么 |
| --- | --- |
| `bridge_send` | 给**一个空闲会话**递一句话并等它答（忙则**排队**，不打断、不拒绝；闲下来由桥自动投） |
| `bridge_relay` | 把 A 的最新回答转给 B，让两个子会话互相听见；可带 `wait_ms` 等 B 回 |
| `bridge_rename` | 按话题给一个醒着的会话改名（改完不会被自动命名覆盖） |

### 派 / 收

| 工具 | 做什么 |
| --- | --- |
| `bridge_dispatch` | 把任务并行分派给 1–5 个子代理，收齐每条结果 |
| `bridge_synthesis` | 把几个会话的最新回答压成一份对照块（一致 / 分歧） |

### 计划板

| 工具 | 做什么 |
| --- | --- |
| `bridge_plan` | 项目看板：add / update / list / remove / dump / restore（内存里，重启前要 dump） |
| `bridge_plan_run` | 把一个**已关闭**的旧会话叫起来，交给它一件事，等它做完 |

### 名单 / 唤醒 / 探针

| 工具 | 做什么 |
| --- | --- |
| `bridge_roster` | 主脑名单：哪些会话归这个主脑调用（list / add / remove / clear / main / main-set） |
| `bridge_wake` | 探一个已关闭会话能不能被叫醒（只验证恢复路径，不发消息） |
| `bridge_probe_turn` | 在固定探针槽位投一句话，看它会不会自己跑一轮 |

## bridge_dispatch 两种用法

**各领一条不同任务（v0.3 主路）**：

```json
{ "tasks": ["从安全性看…", "从性能看…", "从成本看…"] }
```

→ 三个子代理各拿一条，并行跑完一起回来。返回里每条会标上任务摘要和子代理状态。

**同一任务分多份（v0.2 兼容）**：

```json
{ "task": "同一个问题", "count": 3 }
```

→ 同一任务问三遍，适合要对照不同自发回答的场合。

共同点：

- `provider` 不填就自动挑（优先 `spawn`，其次 `codex`、`fork`）
- `timeout_ms` 默认 180 秒，到点收掉所有已启动的子代理，不无限等
- 无论成功、失败、超时、抛出，起过的子代理都会在收尾里 `dispose`
- ⚠️ 子代理是**一次性的手**：返回里的 `subagent=<childId>` 只是过程记录的指针，
  这一轮结束就 dispose 了，**之后不可再 send**（会被 `bridge_send` 直接拒）。
  要能反复对话的对象，用 `bridge_list` 找会话、`bridge_send` 递话。

## 账本

桥在 `~/.dsh/shiori-bridge/` 下留四本账（复核 2026-12-10 指出以前漏了一本、两处口径也不对）：

| 文件 | 什么时候写 |
| --- | --- |
| `delivered.jsonl` | 每次**尝试**投递一条（含 requestId、目标、队列号、重试次数）。⚠️ 成功写、失败也写——失败那条的 `preview` 以 `[失败]` 开头，别把它当成「送出去了」 |
| `dead.jsonl` | 死信——队列项重试 3 次仍失败 / TTL 30 分钟过期 / 排队后复查没过（归档、变探针、认不出），记一条 |
| `wake.jsonl` | 冷唤醒——把一个睡着的会话叫起来时记一条；**拒绝唤醒时也会写一条**（`ok:false` + 原因） |
| `dispatch-abort.jsonl` | `bridge_dispatch` 没跑完就退出时，落一份「每个子代理跑到哪」（中断后能捞） |

> ⚠️ `wake.jsonl` 记的是「试过唤醒」，**不是投递账**：成功、失败（子代理 / 探针 / 读不到 header /
> 没记 preset / resume 抛错）都各写一条，看的时候先看 `ok` 和 `detail`。
> 真投出去了看 `delivered.jsonl`（但记得失败行也在里面），投不下去看 `dead.jsonl`。
> **「对方忙」不进死信**——忙是排队，不是失败，只有排到 TTL 过期或重试三次才进死信。

出错时先看这三本账，比看源码快。

## 忙态排队

目标正忙（`running=true`）时，`bridge_send` / `bridge_relay` 不插队也不丢：进内存队列，
等 `agent/status → idle` 再自动投出去（漏事件时自己 2 秒后摸一次）。

| 规矩 | 值 |
| --- | --- |
| 排队 TTL | **30 分钟**（挂超时 → 进死信，不静默丢）。⚠️ 过期检查在每次 drain 时跑，**没有单独的定时器**——没新事件时，过期项会等到下一次有人碰这个会话才被判死 |
| 重试 | 队列内投失败最多 **3 次**，第 3 次进死信。（直投失败那一次不计入这个计数：它落账后入队，队列里从 `attempts: 0` 开始，所以最坏是 1 次直投 + 3 次队列投） |
| 死信内存 | 只留最近 **50** 条（给 `bridge_list` 快查；启动时从 `dead.jsonl` 回读最近 50 条） |
| `dead.jsonl` | **不设条数上限**——被挤出内存的也在文件里，发送方永远查得到 |

队列是「这一刻的状态」，**只在内存**：进程重启即清空，**重启前没投出去的那条就没了**（不会自动进死信）。
要跨重启就等 v0.10 第二批的「队列落盘」；在那之前，别拿它当保证送达。

## 配置

`cordis.patch.yml` 里两项：

```yaml
maxSessions: 9    # bridge_list 一次最多列几个
defaultRead: 6    # bridge_read 默认回看几条
```

可选配置：`externalAgents`（称呼闸的外部名单，默认空 = 不启用）、`probeSlots`、`queueTtlMs`、`queueMaxAttempts` 等。主脑默认**不写死**（初始为空，用 `bridge_roster main-set <会话 id>` 设置）。

## 客户端面板

`client.js` 是左侧栏面板（`window.__ModuleLoader__` 加载，不是 Node 模块）：

- 数据来自 Host 的 `/__bridge/panel`
- 和 `bridge_roster` 读同一份 `roster.json`
- 面板缓存 30 秒；`?fresh=1` 绕过缓存
- 失败不缓存（下次还会重试）

## 兼容性（老内核上会怎样）

桥用到的几个能力是**内核内部契约或可选服务**，不是稳定 API。这里逐条写清「没有它时的行为」——
降级的原则是：**慢一点可以，坏掉不行；判不出来宁可拒绝并说清，也不猜着投。**

| 依赖 | 没有它时现在的行为 | 在哪 |
| --- | --- | --- |
| `sessionProjectionCache.cachedSnapshot`（标题零 I/O） | 整体退回 `sessionQuery.readTitleSnapshots()` 批量读日志。慢（R3 实测最坏 12.8 s），但标题正确；缓存有行但没标题也不会回头读日志。单条 `cachedSnapshot` 抛错则整批退回，不把半个缓存和日志掺在一起 | `readTitles`，index.js:496 |
| `sessionController.list()` | 退回逐条 `state()`（N+1 次 RPC）。`list` 不存在、抛错、`items` 形状不对（缺 `sessionId` / `running` 不是 bool）都整体弃用 bulk；`list` 漏报的条目再逐条补查，漏报**不等于**「醒」 | `bridge_list`，index.js:1032 |
| `ctx.subagents.rootOf`（判 subagent 树） | **判不出来 ≠ 跨树**。仍按同树试一次 `subagents.sendMessage`：成功则照常送达，摘要里标「判不了树，若它属于另一棵树这句可能没到」；失败则记死信、明确拒绝，**绝不**转投 `sessionController.prompt`。老内核上 relay 因此仍能递给（大概率同树的）活子代理，只是带着 risk 标注 | `bridge_relay`，index.js:1988 |
| `workspaceRegistry.archivedSessionMetadata` | 服务不存在 / 没有这个方法 → `known:true, ids:null`（视为**没有归档**，放行）。服务在但调用抛错或形状不对 → `known:false`（**不知道**）→ `bridge_send` / `bridge_relay` 拒投，`bridge_list` 在表头标注「归档状态读不到」。这条三态是故意的：不让「读不到」被折成「没归档」 | `readArchivedInfo`，index.js:435 |
| `agents.get / create / resume` | `bridge_wake`、`bridge_plan_run` 直接报错（工具级失败，不影响别的）；`bridge_send` / `bridge_relay` 对冷目标的唤醒失败 → 入队等它自己活过来，TTL 30 分钟后进死信；`bridge_dispatch` 起不了子代理。`bridge_list` / `bridge_read` / `bridge_target` / `bridge_presets` / `bridge_synthesis` / `bridge_plan` 照常 | `tryWake`，index.js:3668 |
| `sessionController` 整体缺失 | `bridge_send`、`bridge_relay`（普通会话路径）直接抛出说明；`bridge_list` 仍能列，只是不标「跑」；同树子代理的 relay 不受影响 | index.js:1398 |
| `agentPresets` | 只有 `bridge_presets` 与冷唤醒失败；其余工具照常（**故意不进 inject**：写进去就是硬依赖，一个 profile 没挂 registry 就整条插件不激活） | index.js:65 |

硬依赖（`inject`）只有 `tools / sessionQuery / sessions / sessionTitle / subagents`——缺其中任何一个，整条插件不激活，这是 Cordis 的加载语义，不是桥的选择。

## 版本

- **1.1.0**（2026-12-20）：默认图标换成新图（`icon.jpg` 512，侧栏图标同源内嵌）；元数据补齐 `engines` / `dsh.compatibility`；发布卫生清理（公开文件去内部称谓/代号、**默认主脑 id 改为空**、**称呼闸默认名单改为空**）；新增一键包配置 `oneclick.config.json`。称呼闸改为在 `config.externalAgents` 配置后才生效；工具与接口不变。
- **0.1.0**：`bridge_list` / `bridge_read` / `bridge_rename`——先把「看」验出来
- **0.2.x**：加 `bridge_dispatch`——同一任务并行分派，provider 自动挑、超时兜底、收尾清干净
- **0.3.0**：`tasks[]`——从「派出去」到「派出去，而且各干各的活」
- **0.4–0.7**：`bridge_send`（忙态排队）、`bridge_relay`（子会话互听）、`bridge_plan`（看板）
- **0.8.x**：`bridge_roster`（主脑名单）、`bridge_wake`（冷唤醒）、`bridge_probe_turn`（探针）、`bridge_synthesis`（对照）、面板缓存
- **0.9.0**：**会话 / 子代理分清**。`bridge_target` 投前认人；`bridge_list` 加 `kind`；
  send / relay / tryWake 补上「冷掉的手不复活」的闸；dispatch 回报改标 `subagent=`；
  名单不收子代理、探针、抄错的 id；`readArchivedSet` 收成一份（面板和工具不再各写一遍）
- **1.0.1**：**称呼闸**（2026-12-11 事故）——
  写给外部 agent 的话被当成会话消息投了出去。现场：五条「某某，…」的派单走了 `bridge_send`，
  全部投进「修桥」那个会话（`delivered.jsonl` 五条 `kind=send`、`from` 空）。
  对方是另一个程序里的 agent，不是 DSH 会话；桥既解析不到它，也不检查「这段是写给谁的」。
  现在：正文第一行以「某某，」开头且名字在外部名单（**默认不启用**：在 `config.externalAgents` 里配好外部 agent 名字后才生效）
  → **`bridge_send` 和 `bridge_relay` 的 note 都直接拒绝**，且都在 `state`/读 surface/唤醒/入队**之前**，零副作用。
  名单**必填**：不给名单就不判，避免「XX说这个可以，」被误判成称呼。测试 46 条（新增 `addressee-guard` 6 条）。
- **1.0.0**：**收官版**。三条判据（性能强 / 运转顺 / 精准定位）全部达标：
  测试 **40 条全绿**；`bridgeList 905ms` / `bridgeTarget 446ms` / 面板 **0.84s**（基线 19.5s）；
  `dead.jsonl` 连续多轮 **0 新增**。发布卫生：源码不留本机路径、`README*` 备份移入 `_attic/`（npm 无条件打包 `README*`）、
  包内只含 10 个白名单文件；兼容性见「兼容性」一节（`sessionProjectionCache` / `list()` / `rootOf` 缺失时各有降级）。
  老内核上 `rootOf` 缺失会按「同树试投 + 标 risk」处理，失败即拒，不转投 `sc.prompt`。
- **0.11.1**：**给桥装一把量尺**（R6）——
  `GET /__bridge/diag`（只读、不进工具表）分段报 `list.sessions / list.archived / list.titles / list.total / target.resolve / panel.render` 的毫秒，
  附带 `verdict.bridgeListMs` / `verdict.bridgeTargetMs`。实测（三跑中位）：**bridgeList 905 ms、bridgeTarget 446 ms、panel.render ≈890 ms**。
  另：`queueTtlMs` / `queueMaxAttempts` 进 config（默认仍是 30 分钟 / 3 次），补两条直接用例（TTL 过期进死信、到上限进死信），
  旧代码上两条都红。测试 38 条。
- **0.11.0**：**标题改走内核投影缓存**（R3 归因）——
  面板以前为拿 51 个标题要读 **240 MB / 13 万个 zstd 帧 / 12.8 秒**；现在先读 `sessionProjectionCache.cachedSnapshot(header, ['title'])`（零 I/O），
  只有没命中的才批量回落 `readTitleSnapshots`。`bridge_list` 同步走这条。
  **实测面板 `fresh=1`：19.52s → 0.84 / 0.86 / 0.81（中位 0.84s）**，51/51 标题与基线逐条一致、0 差异。
  ⚠️ 投影缓存是内核内部契约：服务缺失/抛错整体退回旧路径（慢但不坏），标题最多落后 ≤1 个 turn。
  测试 36 条（新增 `titles-cache.test.mjs` 5 条：全命中、部分命中、缓存服务缺失、抛错、title=null）。
- **0.10.1**：外部复核 0.10.0 之后的收口（后续修复）——
  ① **跨树 relay 落死**：`!sameTree` 的活子代理不再掉进 `sc.prompt`（以前摘要还谎称「普通会话」）；
  ② `list()` 的 **缺项**逐条补查（不再把没报的当「醒」）、**形状**逐条验（`id` 写错不再被当合法 bulk）；
  ③ 同树 relay 降级入队补幂等键；`drainQueue` 对 `item.requestId` 缺失兜底；
  ④ 账本口径修正：`delivered.jsonl` 失败行、四本账（补 `dispatch-abort.jsonl`）、忙≠死信、重启即丢队列。
  测试 31 条（新增 4：2 条 list 回落、2 条同树/跨树）。三条新用例对 0.10.0 快照 **3 红 1 绿**（绿的是「别过度拦截」）。
- **0.10.0**：v0.10 第一批——
  ① **幂等**：`requestId` 入队时铸一次、重试复用，直投失败入队也把原 id 带过去；内核按 `rpcId` 去重，
  不再出现「已受理但调用端抛错 → 重投成两遍」；
  ② **`bridge_list` 用 `sessionController.list()`** 一次拿 running，替掉 N+1 次 `state()`，
  `list` 缺失/抛错/形状不对自动退回老路；
  ③ README 口径对齐 + 补 TTL（30 分钟）/重试（3 次）/死信（内存 50、档案不设限）三个参数。
  测试 27 条（新增 7：3 条幂等、4 条 list 与降级）。
- **0.9.2**：外部协作者（Goose）补的三处 P2 收尾 —— ① `bridge_synthesis` 用一次 `listSessions()` 建
  id→kind 映射，子代理/探针的回答会标出类型，并单列「其中 N 份来自手」（零额外 RPC）；
  ② `bridge_plan list` 只对读得到的 `owner_kind=session` 标现状（已归档 / 不是会话），读不到静默，
  **故意不做硬校验**（plan 允许记还没创建的 id）；③ `bridge_wake` 补 fail-closed 回归两条、
  修正 probe-reuse 那条 10 秒用例的注释。测试 20 条。
- **0.9.1**：只读复核挖出两条 P1、四条 P2，全修：
  ① 自定义 `probeSlots` 绕过探针判据 → `kindOf` 带配置派生集合；
  ② 归档三态（`readArchivedInfo`：没有服务 / 查得到 / 真的不知道），不知道就拒；
  ③ `bridge_send` 对活着的子代理也拒（代码和 README 口径统一），relay 仍收活的；
  ④ 队列真投之前再认一次人（排队期间被归档/变探针 → 进死信，不闷头投）；
  ⑤ `bridge_wake` 读不到 header 改为 fail-closed，并且拒探针槽位；
  ⑥ relay 删掉一次重复的 `inspectSession`；面板 add 与工具同口径；名单 list 标出过期条目。
  测试 18 条（新增 4 条专打上面这些口子；对 0.8.9 跑时 13 条里 12 条红）

## 验证目标

装好之后：

> 「另外几个我正在聊什么？」——说得准，地基就成了。

> 「这三件事分开看，各派一个人。」——三个子代理各自带回答回来，就算 v0.3 通了。

> 「我为主脑，你们仨分工查。」——`bridge_send` 递出去、`bridge_read` 收回来，就算调度层通了。
