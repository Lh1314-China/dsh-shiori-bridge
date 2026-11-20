# 汐儿的桥 · dsh-shiori-bridge

跨会话的**桥**：让一个会话看得见别的会话在聊什么，也能把话递过去、把活分出去、
把几件事排成一块板。

> 中文名「汐儿的桥」是这个插件的署名。它做的是**编排**，不是替代你自己判断——
> 桥只认 session id，不校验「谁有资格发话」，发什么由使用者自己负责。

## 装之前

- **DSH** `>=0.2.1-rc.2`（见 `dsh.compatibility`）
- **Node** `>=20`
- **Windows / macOS / Linux 都能跑**：不调用任何平台 API，路径全部走 `path.join`，
  数据目录在 `~/.dsh/shiori-bridge`（可用环境变量 `DSH_HOME` 改根目录）。
- 不需要 Python、不需要 ffmpeg、不需要任何外部程序。

## 安装

```powershell
# npm
dsh plugin --profile desktop add dsh-shiori-bridge

# 或直接装 GitHub 仓库
dsh plugin --profile desktop add github:Lh1314-China/dsh-shiori-bridge
```

装完**重启 DSH**（app 只在启动时读 profile）。

## 13 个工具

### 看
| 工具 | 做什么 |
|---|---|
| `bridge_list` | 列出最近的会话：标题、醒着还是睡着、多久前开始 |
| `bridge_read` | 读某个会话最近几段对话（有截断，不是全量日志） |
| `bridge_rename` | 按话题给会话改名（不会被自动命名覆盖） |
| `bridge_presets` | 看有哪些 agent preset 可以分派给子代理 |

### 递
| 工具 | 做什么 |
|---|---|
| `bridge_send` | 给一个**空闲**会话投一句话，等它回 |
| `bridge_relay` | 把 A 的最新回答转给 B，再把 B 的回答带回来（多轮对话由调用方决定轮数） |
| `bridge_wake` | 探测一个已关闭的会话能不能被叫醒（不投消息，只验证 resume 路径） |
| `bridge_probe_turn` | 往探针槽位投一句话，看它会不会自己跑一轮 |
| `bridge_plan_run` | 把一个已关闭的旧会话叫起来交给它一件事（写操作，谨慎用） |

### 派
| 工具 | 做什么 |
|---|---|
| `bridge_dispatch` | 把任务并行分派给 1–5 个子代理，收齐每条结果 |
| `bridge_synthesis` | 把几个会话的最新回答揉成一段结构化摘要（相同点/分歧） |

### 编排
| 工具 | 做什么 |
|---|---|
| `bridge_plan` | 一块内存项目板：加任务、标依赖、认领、完成 |
| `bridge_roster` | 管理「主脑名单」：哪些会话归这个主脑调用（按 session id 存） |

## 配置

`cordis.patch.yml` 里的 `config`：

```yaml
maxSessions: 9      # bridge_list 一次最多列几个
defaultRead: 6      # bridge_read 默认回看几条
# 探针槽位：默认 3 个（bridge-probe-1..3，最多 9 个）。也可以直接给名字：
# probeSlots: [bridge-probe-1, bridge-probe-2]
# probeCount: 3
```

## 数据与隐私

桥只在自己的数据目录里写东西，位置固定在：

```text
~/.dsh/shiori-bridge/
  roster.json        主脑名单
  delivered.jsonl    投递记录（含 120 字正文预览）
  dead.jsonl         失败/死信
  wake.jsonl         唤醒记录（含 cwd）
```

- 这些都是**本机文件**，不会上传。
- 记录里有对话正文预览和目录路径——介意的话，定期清理这个目录即可（删了只是丢记录）。
- 桥有一个本机 HTTP 面板端点 `/__bridge/panel`（用于左侧栏面板），**没有鉴权**：
  同一台机器上的其它进程可以读它。只在本机用，不要把这个端口暴露到局域网。
- 桥不代替你登录、不读凭据、不发网络请求。

## 已知限制

- **单文件 3000 行**：逻辑集中在 `index.js`，没有拆包；改动时建议先读结构再动手。
- **测试很少**：目前只有一个冒烟测试（导出检查）；复杂行为靠真机验证。
- **roster 写入不是原子的**（`writeFileSync` 全量覆盖），断电可能截断；重要名单建议备份。
- **jsonl 不轮转**：长期高频使用会让 `delivered.jsonl` 变大，需要手动清理。
- **桥不校验发件人**：任何拿到 session id 的会话都能 `bridge_send` / `bridge_relay`；
  「主脑 / 参与者 / 收卷人」是约定，不是代码约束。

## 许可

MIT，见 [LICENSE](./LICENSE)。
