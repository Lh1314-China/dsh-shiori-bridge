/**
 * dsh-shiori-bridge — 汐儿的桥 · 1.0.1
 *
 * 一条把「多个我」接起来的桥。八个工具，七个阶段长出来：
 *
 * v0.1 看：
 *   bridge_list   最近若干会话：标题、醒/睡、多久前创建
 *   bridge_read   读某个会话最近几条对话（有截断）
 *   bridge_rename 给会话改名，主脑按话题命名
 *
 * v0.2 派：bridge_dispatch —— 同一任务并行派给 N 个子代理。
 * v0.3 分：tasks[] —— 每个子代理各拿一条**不同**任务。
 * v0.4 不同：presets[] —— 每个子代理用不同的 agentPreset，同一个问题几个不同的我。
 *   bridge_presets 列出可用预设。
 * v0.5 听：bridge_relay —— 把 A 的最后回答递给 B，让两个我互相听见。
 *   传声筒只能是树根；判定权（几句话够、要不要继续）留给主脑。
 * v0.6 收：bridge_synthesis —— 多份回答去重、标共识、标分歧。
 *   纯字符 bigram Jaccard，不调模型，快、便宜、不会被撑爆。
 *   去标点；组内否定词不一致会挂 ⚠ 交给主脑复核（它看不见语义，但知道自己看不见）。
 * v0.7 统筹：bridge_plan —— 内存里的项目看板。建任务 / 指派 owner / 记依赖 / 改状态 / 列全表。
 *   它只记账，不派活。**owner 字段是给「B：派活给独立顶层会话」留的位置。**
 *   内存存储，重启即清；跨重启持久化等 storage 挂上 form 再说。
 *
 * v0.9 分清：**「会话」和「子代理」是两种对象，别再混着都叫 session。**
 *   会话（session）  = 持久的「我」：磁盘上有 header，能 list / read / send / wake，重启后还在。
 *   子代理（subagent）= 一次性的「手」：bridge_dispatch 拉起来、跑完 dispose；它的 child session
 *     是**过程记录**，不是可寻址的「另一个我」。
 *   于是：bridge_list 默认只列会话（kind=subagent 单看手）；bridge_target 投前认人；
 *   投递类工具一律拒绝「把冷掉的手复活成会话」（wake / plan_run 早就在拒，这版补齐 send / relay / tryWake）。
 *
 * v0.9.1 收口（只读复核「刀」2026-12-10 挖的洞）：
 *   ① 探针按 **config.probeSlots** 认，不只看 `bridge-probe-` 前缀（自定义槽位以前被当会话投）；
 *   ② 归档三态：没有服务=没归档，查得到=正常，**读失败=不知道 → 不投**（以前折成「没归档」放行）；
 *   ③ send 对**活着的子代理**也拒（代码/README 两套口径合成一套），relay 仍收活的（它就是要递话）；
 *   ④ 队列真投之前再认一次人：排队期间被归档 / 变探针 → 进死信，不闷头投；
 *   ⑤ wake 读不到 header 改为 fail-closed，并拒探针槽位；⑥ 删 relay 里一次重复 inspect。
 *
 * v0.9.2 外部手（淬）收尾：synthesis 标类型（一次 listSessions 建映射，不逐条 inspect）、
 *   plan list 只标「读得到的 owner 现状」（step 明写不硬校验）、wake fail-closed 补两条回归。
 *
 * 两条硬规矩（血换来的）：
 *   ① 凡是要等，必须有上限：dispatch 有 timeout_ms + finally dispose。
 *   ② provider 优先 spawn（进程内、不需登录）。codex 要 ~/.codex/auth.json，
 *      没登录时它起得来进程但永远不产出 result —— 上一版就是被这个锁死了 24 分钟。
 *
 * 不做：面板；投递到非子树的会话（sendMessage 只认同一棵 subagent 树）。
 */

// 主脑名单要落盘：只做读写文件，不碰网络、不跑子进程。
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'shiori-bridge';

/**
 * 只用数组形式（文档和现装插件都是这么写的）。
 *
 * ⚠️ 豆包建议把 'agentPresets' 也加进来，保证服务就绪。**没有照做**，理由：
 * agentPresets 在契约里是 optional 服务，写进 inject 就是硬依赖——
 * 万一某个 profile 没挂 registry，整条插件会直接不激活，七个工具全没。
 * 现在用 ctx.get('agentPresets') 取，拿不到时只有 bridge_presets 这一个工具报错，
 * 其余六个照常工作。**降级比硬依赖划算。**
 */
export const inject = ['tools', 'sessionQuery', 'sessions', 'sessionTitle', 'subagents'];

// ---------- 小工具 ----------

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(blockText).filter(Boolean).join(' ');
  return '';
}

function ageText(createdAt, now) {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '创建时间未知';
  const minutes = Math.max(0, Math.round((now - createdAt) / 60000));
  if (minutes < 1) return '刚刚创建';
  if (minutes < 60) return `${minutes} 分钟前创建`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前创建`;
  return `${Math.round(hours / 24)} 天前创建`;
}

// ── 主脑名单：哪些会话归这个主脑调用 ──────────────────────────────────
// 按 session id 存，不按标题 —— 改名字不会掉出名单。
// 2026-11-29 砚儿：数据根加环境变量覆盖口（照 driver 的 DSH_DRIVER_DIR），
// 测试必须把账本写到临时目录，不能污染生产。只改这一处，下面所有派生路径跟着走。
const DATA_DIR = process.env.DSH_BRIDGE_DIR || join(homedir(), '.dsh', 'shiori-bridge');
// 硬闸门：测试进程（node --test 会给子进程设 NODE_TEST_CONTEXT）没指定目录就直接炸，
// 绝不静默写进生产账本。以后谁新写测试忘了设，import 就失败。
if (process.env.NODE_TEST_CONTEXT && !process.env.DSH_BRIDGE_DIR) {
  throw new Error('测试必须设置 DSH_BRIDGE_DIR，别写生产账本');
}
const ROSTER_DIR = DATA_DIR;
const ROSTER_FILE = join(ROSTER_DIR, 'roster.json');

// roster.json 的形状：
//   { sessions: [id...], mainBrain: id|null, updatedAt: ISO }
// ⚠️ 任何一次写入都必须把别的字段带上，否则会被覆盖掉 —— 这是「工具管字段，
//    别手写文件被下次覆盖」的关键。下面 writeRoster 会先读再写，保住 mainBrain。
const DEFAULT_MAIN_BRAIN = 'session-0fd1ce1c-2e60-47c9-9abf-d0e2c01ef036';

function readRosterFile() {
  const empty = { sessions: [], mainBrain: null, updatedAt: null };
  try {
    if (!existsSync(ROSTER_FILE)) return empty;
    const obj = JSON.parse(readFileSync(ROSTER_FILE, 'utf8'));
    const list = Array.isArray(obj?.sessions) ? obj.sessions : [];
    const brain =
      typeof obj?.mainBrain === 'string' && obj.mainBrain.trim() ? obj.mainBrain.trim() : null;
    return {
      sessions: list.map((s) => String(s ?? '').trim()).filter(Boolean),
      mainBrain: brain,
      updatedAt: obj?.updatedAt ?? null,
    };
  } catch {
    return empty;
  }
}

function writeRosterFile(next) {
  try {
    mkdirSync(ROSTER_DIR, { recursive: true });
    const body = JSON.stringify(
      {
        sessions: Array.isArray(next?.sessions) ? next.sessions : [],
        mainBrain: next?.mainBrain ?? null,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    );
    // 原子写：先写同目录临时文件，再 rename 覆盖。
    // rename 在同一文件系统上是原子的——读者要么看到旧的完整内容，要么看到新的完整内容，
    // 不会读到写了一半的 roster.json（历史上被写坏过一次，主脑配置因此丢过）。
    const tmp = ROSTER_FILE + '.tmp-' + process.pid;
    writeFileSync(tmp, body, 'utf8');
    try {
      renameSync(tmp, ROSTER_FILE);
    } catch (e) {
      // rename 失败时兜底：直接写，并清掉临时文件（不留残渣）
      try {
        unlinkSync(tmp);
      } catch {}
      writeFileSync(ROSTER_FILE, body, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

function readRoster() {
  return readRosterFile().sessions;
}

/** 写会话名单时**保留** mainBrain —— 不然主脑配置会被每次增删会话冲掉 */
function writeRoster(ids) {
  const cur = readRosterFile();
  return writeRosterFile({ sessions: ids, mainBrain: cur.mainBrain });
}

/** 主脑地址：优先配置里的 mainBrain，读不到退回默认值 */
function readMainBrain() {
  const f = readRosterFile();
  return f.mainBrain || DEFAULT_MAIN_BRAIN;
}

function writeMainBrain(sid) {
  const f = readRosterFile();
  return writeRosterFile({ sessions: f.sessions, mainBrain: sid });
}

// ── 忙态排队：target 正在跑时不丢，等它闲下来再自动投 ──────────────────
// 内存队列，进程重启即清空 —— 排队是「这一刻的状态」，不是历史，故意不落盘。
//   · requestId 在**入队那一刻**铸一次，之后每次重试都用同一个 —— 它同时是内核的幂等键
//     （内核按 message.source.rpcId 去重，同 id 重投直接回 { accepted: true }）。
//     以前 drainQueue 每轮新铸一个，于是「第一次已被受理、但调用端抛错」重投永远去重不上，话送两遍。
const PENDING = new Map(); // sessionId -> [{ id, body, kind, requestId, enqueuedAt, attempts }]
/** 正在 drain 的会话 —— 两个 idle 事件挨近时，只让一个进来（防重入双投） */
const DRAINING = new Set();
/** 死信区：重试 3 次仍失败 / TTL 过期的，最多留 50 条，不静默丢弃 */
const DEAD = [];
/** 队列项最多挂 30 分钟，挂太久当死了 */
const QUEUE_TTL_MS = 30 * 60 * 1000;
/** 常驻档案：桥亲手拉起、决定留着的探针 handle（sid -> handle）。
 *  —— 下次 resident=false 时由桥自己放下；进程重启即清空（agent 也随进程没了）。 */
const RESIDENT = new Map();
/** 已投递档案：「真叫醒了」的硬证据（requestId + 前后 cursor） */
const DELIVERED_FILE = join(ROSTER_DIR, 'delivered.jsonl');
/** 死信档案：不设条数上限，被挤出内存的也在这里 —— 这是给发送方查的通知渠道 */
const DEAD_FILE = join(ROSTER_DIR, 'dead.jsonl');
/** 唤醒档案：tryWake 每次动别人都单独记一条，不混进投递账 */
const WAKE_FILE = join(ROSTER_DIR, 'wake.jsonl');
/** 中断档案：dispatch 没跑完就退出时，落一份「每个子代理跑到哪」，下次能捞 */
const DISPATCH_ABORT_FILE = join(ROSTER_DIR, 'dispatch-abort.jsonl');
/** 内存死信上限：启动回读和 bridge_list 都按这个数（文件本身不设限） */
const DEAD_MEMORY_LIMIT = 50;
/** dead.jsonl 当前总行数（启动回读一次 + 每次 append 增量维护） */
let deadFileTotal = 0;
let pendingSeq = 0;

function deadLetter(sid, item, error) {
  const rec = {
    at: new Date().toISOString(),
    sid,
    id: item?.id ?? null,
    kind: item?.kind ?? null,
    attempts: item?.attempts ?? 0,
    error: String(error?.message ?? error ?? '').slice(0, 200),
    preview: String(item?.body ?? '').slice(0, 120),
  };
  DEAD.push(rec);
  if (DEAD.length > DEAD_MEMORY_LIMIT) DEAD.shift(); // 内存只留最近 N 条给 bridge_list 快查
  // 但**落盘不设上限**：被挤出内存的也在这里，sender 能查到自己在哪条死信里
  try {
    mkdirSync(ROSTER_DIR, { recursive: true });
    appendFileSync(DEAD_FILE, JSON.stringify(rec) + '\n', 'utf8');
    deadFileTotal += 1;
  } catch {
    /* 写不进不算投失败 */
  }
}

/** 启动回读：dead.jsonl 最近 N 条恢复进 DEAD —— 重启后 bridge_list 不再归零。 */
function loadDeadFromFile(limit = DEAD_MEMORY_LIMIT) {
  try {
    if (!existsSync(DEAD_FILE)) return;
    const lines = readFileSync(DEAD_FILE, 'utf8').split('\n').filter(Boolean);
    deadFileTotal = lines.length;
    DEAD.length = 0; // 回读是恢复不是追加（插件重载也幂等）
    for (const line of lines.slice(-limit)) {
      try {
        const rec = JSON.parse(line);
        if (rec && rec.sid) DEAD.push(rec);
      } catch {
        /* 坏行跳过，别让一行坏账顶掉整份档案 */
      }
    }
  } catch {
    /* 读不到就空着，不影响启动 */
  }
}

/** 唤醒档案 —— 成功/失败都记，字段固定：sid/ok/preset/cwd/resident/detail。 */
function recordWake({ sid, ok, preset = null, cwd = null, resident = false, detail = '' }) {
  try {
    mkdirSync(ROSTER_DIR, { recursive: true });
    appendFileSync(
      WAKE_FILE,
      JSON.stringify({
        at: new Date().toISOString(),
        sid,
        ok: Boolean(ok),
        preset: preset ?? null,
        cwd: cwd ?? null,
        resident: Boolean(resident),
        detail: String(detail ?? '').slice(0, 200),
      }) + '\n',
      'utf8',
    );
  } catch {
    /* 记不上不算唤醒失败 */
  }
}

/** 清队列里的过期项。ttlMs 由 apply 按 config.queueTtlMs 传进来；不给就用默认值。 */
function sweepExpiredQueues(ttlMs = QUEUE_TTL_MS) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : QUEUE_TTL_MS;
  const now = Date.now();
  for (const [sid, list] of Array.from(PENDING.entries())) {
    const keep = [];
    for (const item of list) {
      if (now - item.enqueuedAt > ttl) deadLetter(sid, item, new Error('TTL 过期'));
      else keep.push(item);
    }
    if (keep.length) PENDING.set(sid, keep);
    else PENDING.delete(sid);
  }
}

/** 记一条「真的投出去了」——直投和队列投都走这里。
 *  kind: send / relay / probe / plan_run / queue
 *  requestId + cursorBefore 是「真叫醒了」的硬证据；直投没有 queueId，传 null。 */
function recordDelivered({
  sid,
  kind,
  requestId,
  cursorBefore,
  queueId = null,
  preview = '',
  attempts = 0,
}) {
  try {
    mkdirSync(ROSTER_DIR, { recursive: true });
    appendFileSync(
      DELIVERED_FILE,
      JSON.stringify({
        at: new Date().toISOString(),
        sid,
        kind: kind ?? null,
        requestId: requestId ?? null,
        queueId,
        attempts,
        cursorBefore: typeof cursorBefore === 'number' ? cursorBefore : null,
        preview: String(preview ?? '').slice(0, 120),
      }) + '\n',
      'utf8',
    );
  } catch {
    /* 记不上不算投失败 */
  }
}
/** 中断档案 —— 用户按停止时工具返回值送不出去，这块是唯一的痕迹。 */
function recordDispatchAbort({ provider, timeoutMs, children }) {
  try {
    mkdirSync(ROSTER_DIR, { recursive: true });
    appendFileSync(
      DISPATCH_ABORT_FILE,
      JSON.stringify({
        at: new Date().toISOString(),
        provider,
        timeoutMs,
        children,
      }) + '\n',
      'utf8',
    );
  } catch {
    /* 记不上不算派活失败 */
  }
}

/** 入队。requestId 在这里**只铸一次**：给了就复用调用方已经用过的那一个，
 *  没给就现在铸 —— 之后 drainQueue 的每次重试都拿 item.requestId，绝不另铸。
 *  调用方传 requestId 的意义：直投已经发出去（可能已被内核受理）但调用端抛错时，
 *  重投用的是同一个幂等键，内核去重能命中，话不会送两遍。 */
function enqueueFor(sid, body, kind, requestId = null) {
  const id = `q-${++pendingSeq}`;
  const rid =
    requestId ||
    `bridge-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const list = PENDING.get(sid) ?? [];
  list.push({ id, body, kind, requestId: rid, enqueuedAt: Date.now(), attempts: 0 });
  PENDING.set(sid, list);
  return { id, position: list.length, kind, requestId: rid };
}

function queueOf(sid) {
  return PENDING.get(sid) ?? [];
}

function shiftQueue(sid) {
  const list = PENDING.get(sid);
  if (!list || !list.length) return null;
  const item = list.shift();
  if (!list.length) PENDING.delete(sid);
  return item;
}

function requeueFront(sid, item) {
  const list = PENDING.get(sid) ?? [];
  list.unshift(item);
  PENDING.set(sid, list);
}

/** 给 bridge_list 用的尾巴：有队列就标出来，没有就空串 */
function queueMark(sid) {
  const n = queueOf(sid).length;
  return n ? ` · 队列 ${n}` : '';
}

/** 会话显示名：优先标题，没有标题就退回去掉 `session-` 前缀的短 id。
 *  直接 slice(0, 8) 会把三个会话全切成 "session-"，认不出是谁。 */
function shortId(id) {
  return String(id ?? '').replace(/^session-/, '').slice(0, 8);
}

function labelOf(answer) {
  const title = String(answer?.title ?? '').trim();
  return title ? `${title}（${shortId(answer.id)}）` : shortId(answer.id);
}

/* ────────────────────────────────────────────────────────────────
 * 两种对象：这是「会话」，还是「子代理」？（v0.9）
 *
 * 血换来的区分（2026-12-10）：桥以前的工具都只说 session id，可这同一个 id
 * 有时指一个持久的「我」，有时指 bridge_dispatch 拉起来、跑完就 dispose 的「手」。
 * 一个名字两处指，于是长出三种错：
 *   ① bridge_list 名字叫「会话」，暗地里只列顶层会话，子代理被静默丢掉；
 *   ② dispatch 回给你 childId，看着能再 send，其实那个 agent 已经收掉了；
 *   ③ bridge_send / relay 的冷路径没有 origin 闸 —— 会把一只冷掉的手
 *      resume 成会话，正是 bridge_wake / bridge_plan_run 早就在拒的事。
 * 现在只认一个判据（header.origin / id 前缀），所有投递前先认人。
 * ──────────────────────────────────────────────────────────────── */
const KIND_LABEL = { session: '会话', subagent: '子代理', probe: '探针', unknown: '认不出' };

/**
 * 判据只有一条，但「探针」有**两个来源**（刀 2026-12-10 P1-1 抓的口子）：
 *   ① 默认命名：id 以 `bridge-probe-` 开头；
 *   ② 配置里的自定义 probeSlots：名字随便起，前缀根本认不出来。
 * 所以 probeIds 必须由 apply 从 config 里派生后传进来 —— 只看前缀的话，
 * 自定义槽位会被当成会话唤醒并投话（刀用 mock 实测过）。
 */
function kindOfSession(header, probeIds = null) {
  if (!header || typeof header !== 'object') return 'unknown';
  const id = String(header.id ?? '');
  if (id.startsWith('bridge-probe-')) return 'probe';
  if (probeIds && typeof probeIds.has === 'function' && probeIds.has(id)) return 'probe';
  if (header.origin === 'subagent') return 'subagent';
  return 'session';
}

/**
 * 归档状态是**三态**，不是两态（刀 2026-12-10 P1-2）：
 *   known=true, ids=null   → 这个 profile 没有归档服务，归档不成立 → 视为「没归档」
 *   known=true, ids=Set    → 正常，查得到
 *   known=false, ids=null  → 服务在、但调用抛错 / 返回形状不对 → **真的不知道**
 * 前两种可以放行，第三种不许悄悄折成「没归档」—— 那等于「列表在喊读不到，投递却在静默放行」。
 * 模块级（不是 ctx.effect 里）：面板路由也要用同一份。
 */
async function readArchivedInfo(ctx) {
  let ws;
  try {
    ws = ctx.get('workspaceRegistry');
  } catch {
    return { known: true, ids: null, why: '取不到 workspaceRegistry（视为无归档）' };
  }
  if (!ws || typeof ws.archivedSessionMetadata !== 'function') {
    return { known: true, ids: null, why: '没有归档服务（视为无归档）' };
  }
  try {
    const res = await ws.archivedSessionMetadata();
    if (!Array.isArray(res?.items)) {
      return { known: false, ids: null, why: 'archivedSessionMetadata 返回形状不对（没有 items 数组）' };
    }
    return {
      known: true,
      ids: new Set(res.items.map((x) => x?.sessionId).filter(Boolean)),
      why: '',
    };
  } catch (e) {
    return { known: false, ids: null, why: `读归档失败：${String(e?.message ?? e).slice(0, 120)}` };
  }
}

/** 只要集合的旧接口（bridge_list 用）；「不知道」时返回 null。 */
async function readArchivedSet(ctx) {
  const info = await readArchivedInfo(ctx);
  return info.ids;
}

/** 从投影缓存的值里取标题字符串。形状来自 R3 harness 实测，不是类型声明
 *  （SessionProjectionMap 是空接口）：落盘行是 rows.title = {ver,seq,val}，
 *  cachedSnapshot 实测给出的就是字符串；多认一层 .title / .val 只为不脆。 */
function titleOfProjection(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v.title === 'string') return v.title;
  if (v && typeof v.val === 'string') return v.val;
  return '';
}

/**
 * R5：读会话标题 —— 先问内核的会话投影缓存（零 I/O 的 listing 面），没命中的才读日志。
 *
 * 契约（dsh-session-projection-cache，optional 服务，必须判空）：
 *   ctx.get('sessionProjectionCache')?.cachedSnapshot(header, ['title'])
 *     → { asOfSeq, values: Partial<SessionProjectionMap> } | undefined
 *   · 返回「最后一次 durable checkpoint 时」的值：可能落后 ≤1 个 turn，但不会错，
 *     也不会来自别的日志。undefined = 没有可用行（新格式 / 没 checkpoint / 不匹配）。
 *   · 有行但没标题 = 这条本来就没标题（不拿它去重读整份日志；那正是 R3 里 16 秒的账）。
 *
 * 降级（行为不能比现在差）：服务不存在 / 任一条 cachedSnapshot 抛错 → 整体退回
 *   readTitleSnapshots(全部 id)，结果与改前同源。
 *
 * ⚠️ values.title 的运行时形状**来自 R3 harness 实测**（49/49 非空标题与日志折叠一致），
 *    不是类型声明 —— SessionProjectionMap 是空接口，类型层面什么都保证不了。
 *
 * @param {object} ctx
 * @param {Array<{ id?: string }>} headers SessionHeader[]（不是 id 数组）
 * @returns {Promise<Map<string, string>>} sessionId → title；拿不到的不进 Map
 */
async function readTitles(ctx, headers) {
  const rows = (Array.isArray(headers) ? headers : []).filter((h) => h && h.id);
  const allIds = rows.map((h) => String(h.id));
  const titles = new Map();
  if (!allIds.length) return titles;

  let cache = null;
  try {
    cache = typeof ctx?.get === 'function' ? ctx.get('sessionProjectionCache') : null;
  } catch {
    cache = null;
  }

  let missing = allIds;
  if (cache && typeof cache.cachedSnapshot === 'function') {
    const hit = new Map();
    const seen = new Set(); // 缓存里有行的 id：有行就不回退读日志
    let broken = false;
    for (const h of rows) {
      const id = String(h.id);
      let snap;
      try {
        snap = cache.cachedSnapshot(h, ['title']);
      } catch {
        // 一条抛错就整体退回：不把半个缓存结果和日志结果掺在一起
        broken = true;
        break;
      }
      if (snap === undefined || snap === null) continue; // 没有可用行 → 后面批量回退
      seen.add(id);
      const t = titleOfProjection(snap?.values?.title);
      if (t) hit.set(id, t);
    }
    if (!broken) {
      for (const [id, t] of hit) titles.set(id, t);
      missing = allIds.filter((id) => !seen.has(id));
      if (!missing.length) return titles;
    }
  }

  // 没命中的一次性批量读（别循环单查）；读不到 = 没有标题，不编占位。
  try {
    const observed = await ctx.sessionQuery.readTitleSnapshots(missing);
    for (const item of observed) {
      const t = item?.status === 'fulfilled' ? item.value?.title?.title : '';
      if (t) titles.set(item.sessionId, t);
    }
  } catch {
    /* 标题读不到就不给标题 */
  }
  return titles;
}

/**
 * 认人：一个 id 到底是会话、子代理还是探针；活着没有；归档没有（还是「不知道」）。
 * 读不到 header 不抛 —— kind 记 'unknown' + error 带原因，让调用方自己决定拒还是放。
 * opts.kindOf / opts.archivedInfo 可传进来复用（relay 要认两个 id，别查两遍归档；
 * 探针槽位要按 config 认，不能只看前缀）。
 */
async function describeTarget(ctx, sid, opts = {}) {
  const id = String(sid ?? '').trim();
  const kindOf =
    typeof opts.kindOf === 'function' ? opts.kindOf : (h) => kindOfSession(h);
  const d = {
    id,
    kind: 'unknown',
    title: '',
    live: false,
    running: null,
    archived: false,
    archivedKnown: true,
    archivedWhy: '',
    preset: null,
    parent: null,
    error: '',
  };
  if (!id) {
    d.error = '空 id';
    return d;
  }

  let header = null;
  try {
    header = await ctx.sessionQuery.inspectSession(id, (s) => s?.header ?? null);
  } catch (e) {
    d.error = String(e?.message ?? e).slice(0, 160);
  }
  d.kind = kindOf(header);
  d.preset = header?.agentPreset ?? null;
  d.parent = header?.parentSession ?? null;

  const info = opts.archivedInfo ?? (await readArchivedInfo(ctx));
  d.archivedKnown = info?.known !== false;
  d.archivedWhy = String(info?.why ?? '');
  d.archived = Boolean(info?.ids?.has?.(id));

  // 活着 = sessions 里在册，或 agents 里有活 agent。两个都查，别因为一个服务缺就判死。
  try {
    d.live = Boolean(ctx.sessions?.get?.(id));
  } catch {
    d.live = false;
  }
  if (!d.live) {
    try {
      d.live = Boolean(ctx.get?.('agents')?.get?.(id));
    } catch {
      /* 没有 agents 服务就当没活 */
    }
  }

  if (d.live) {
    try {
      const sc = ctx.get?.('sessionController');
      if (sc) {
        const st = await sc.state({ sessionId: id }, new AbortController().signal);
        d.running = Boolean(st?.running);
      }
    } catch {
      d.running = null; // 查不到就留「不知道」，别编成 false
    }
  }

  if (d.kind !== 'unknown') {
    try {
      const obs = await ctx.sessionQuery.readTitleSnapshots([id]);
      const t = Array.isArray(obs) && obs[0]?.status === 'fulfilled' ? obs[0].value?.title?.title : '';
      if (t) d.title = String(t);
    } catch {
      /* 没标题不算错，退回短 id */
    }
  }
  return d;
}

/** 轻量认人：只要 kind，不读标题、不查归档、不探状态。
 *  给「读」这种高频只读操作留一个便宜的身份标记。 */
async function quickKind(ctx, sid, kindOf = null) {
  try {
    const header = await ctx.sessionQuery.inspectSession(sid, (s) => s?.header ?? null);
    return typeof kindOf === 'function' ? kindOf(header) : kindOfSession(header);
  } catch {
    return 'unknown';
  }
}

/** 投递用的标签：标题（短id）· 类型。
 *  故意不带「醒 / 睡」—— 那是投完就过时的状态，标签要能在事后当证据读。 */
function labelTarget(d) {
  const name = d?.title ? `${d.title}（${shortId(d.id)}）` : shortId(d?.id ?? '');
  return `${name} · ${KIND_LABEL[d?.kind] ?? d?.kind ?? '认不出'}`;
}

/**
 * 投递前的统一闸。ok=false 时 why 必须写清「它是什么 + 该怎么做」，
 * 因为调用方拿到的只有这句话。
 *
 * mode 决定「活着的子代理」怎么算（刀 P2-1：代码和 README 原本两套口径）：
 *   send  → 手不是会话，**活着也不收**（要给手递话只能同树 relay）
 *   relay → 活着的子代理正是它要递的对象，只挡冷掉的
 */
function deliveryCheck(d, opts = {}) {
  const mode = opts.mode === 'relay' ? 'relay' : 'send';
  if (!d || d.kind === 'unknown') {
    return {
      ok: false,
      why: `读不到这条会话（${d?.error || '不存在 / 已删除 / 不可达'}）—— 桥不猜，id 要 bridge_list 里的整串`,
    };
  }
  // 先判「它根本是什么」：探针和冷掉的手无论归没归档都不该被投，先给最准的那句话。
  // （不然一个归档了的探针会被告知「先 unarchive」，unarchive 完照样不能投 —— 那是假出路。）
  if (d.kind === 'probe') {
    return {
      ok: false,
      why: '它是探针槽位，不是真会话 —— 探针只能由 bridge_probe_turn 自己投',
    };
  }
  if (d.kind === 'subagent' && !d.live) {
    return {
      ok: false,
      why:
        '它是子代理（手），已经 dispose —— 手跑完就收，不能复活成会话；' +
        '要它继续干活请重新 bridge_dispatch，要能反复对话请用会话',
    };
  }
  if (d.archivedKnown === false) {
    return {
      ok: false,
      why: `归档状态读不到（${d.archivedWhy || '原因不明'}）—— 不知道它归没归档，就先不投`,
    };
  }
  if (d.archived) return { ok: false, why: '它已归档 —— 归档会话不投，要先 unarchive' };
  if (d.kind === 'subagent' && mode === 'send') {
    return {
      ok: false,
      why:
        '它是子代理（手），虽然活着 —— send 只对会话；要给它递话用 bridge_relay（同树路径），' +
        '要长期对话的对象请用会话',
    };
  }
  return { ok: true, why: '' };
}

function eventToTurn(event) {
  const data = event?.data;
  if (!data) return null;
  if (event.type === 'user/message') return { role: 'user', text: messageText(data) };
  if (event.type === 'assistant/message') return { role: 'assistant', text: messageText(data.message) };
  return null;
}

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { summary: { type: 'string' } },
  required: ['summary'],
};

const renderSummary = (_args, value) => [{ type: 'text', text: value?.summary ?? '' }];

/**
 * subagent 后端名字从文件里挖不出来（shipped 包压在 asar 里），
 * 所以运行时挨个试。试不到就让工具报清楚，不假装成功。
 */
/**
 * subagent 后端名字从文件里挖不出来（shipped 包压在 asar 里），所以运行时挨个试。
 *
 * ⚠️ 顺序是命换来的（2026-11-18）：
 *   优先 'spawn' —— 进程内后端，不需要登录。
 *   其次 'codex' —— 它要 ~/.codex/auth.json，没登录时会起一个永远不产出 result 的
 *   app-server，上一版没有超时就死等，把整轮锁了 24 分钟。
 */
const CANDIDATE_PROVIDERS = ['spawn', 'codex', 'fork'];

function pickProviderName(ctx, preferred) {
  const want = String(preferred ?? '').trim();
  if (want) {
    if (ctx.subagents.getProvider(want)) return want;
    throw new Error(`没有叫 "${want}" 的 subagent provider。可用候选：${CANDIDATE_PROVIDERS.join(', ')}`);
  }
  for (const name of CANDIDATE_PROVIDERS) {
    try {
      if (ctx.subagents.getProvider(name)) return name;
    } catch {
      /* 某个候选查询抛错，试下一个 */
    }
  }
  return null;
}

/** 给任意 promise 套一个上限；到点就抛，别让调用方无限等。 */
function withTimeout(promise, ms, makeError) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * presets 可选：给了就必须和任务一一对应——第 i 个子代理用 presets[i]。
 * 不传就返回 null，走默认预设（同一个"我"）。
 */
function normalizePresets(args, count) {
  const raw = args?.presets;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new Error('presets 必须是数组');
  const list = raw.map((p) => String(p ?? '').trim());
  if (list.some((p) => !p)) throw new Error('presets 里不能有空项');
  if (list.length !== count) {
    throw new Error(`presets 有 ${list.length} 条，但这次要派 ${count} 个，必须一一对应`);
  }
  return list;
}

/**
 * 字符二元组（bigram）集合。
 * 用来比较两段话"像不像"——纯规则，不调模型，不花 token，不会卡。
 *
 * ⚠️ 只留汉字 / 字母 / 数字，**标点全部丢掉**。
 * 2026-11-18 豆包实测：不去标点的话，「胃、」「、宵」这种标点 bigram 会混进交集，
 * 等于标点在悄悄帮忙抬分。
 */
function bigrams(text) {
  const t = String(text ?? '').replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '');
  const out = new Set();
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
  return out;
}

/** Jaccard 相似度：交集 / 并集。0 到 1。 */
function jaccard(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/**
 * 字面相似度看不见否定。
 *
 * 2026-11-18 豆包实测：「白饭暖胃」vs「白饭不暖胃」的 Jaccard 是 0.40，
 * 越过阈值就会被并成「共识」——**而它们正好相反**。
 * 所以这里补一道粗筛：一句话带否定、另一句不带，就标出来让主脑自己看。
 * 不是理解语义，只是提醒「这组里有人说过『不』」。
 *
 * ⚠️ 但单字命中会误伤（豆包第二轮实测）：
 *   「这道菜不错」——「不错」其实是肯定
 *   「非常推荐」——「非常」不是否定
 *   「别人都说好」——「别人」不是否定
 * 所以先剔掉这些「假否定」，再判断。剔完还可能误判，但误报方向更安全：
 * 宁可多喊一声「请复核」，也别把对头悄悄认成同伙。
 */
const NEGATION = /[不没别无非莫勿休甭]/;

const FALSE_NEGATIONS = [
  '不错', '不但', '不禁', '不断', '不久', '不少', '不同', '不管', '不然', '不过',
  '非常', '非但', '除非', '莫非',
  '别人', '别的', '别处', '特别', '区别', '分别', '告别', '差别', '类别', '性别',
  '级别', '别墅', '个别', '识别', '判别', '派别',
  '无论', '无数', '无疑', '无须', '无奈', '无线',
  '莫大', '休想',
];

function stripFalseNegations(text) {
  let t = String(text ?? '');
  for (const w of FALSE_NEGATIONS) t = t.split(w).join('');
  return t;
}

function hasNegation(text) {
  return NEGATION.test(stripFalseNegations(text));
}

/** 只取最后一句：结论常压在最后一句，长文正文里的「不」会把整体判据稀释掉 */
function lastSentence(text) {
  const t = String(text ?? '').replace(/\s+$/, '');
  const parts = t.split(/[。！？!?；;\n]/).filter((s) => s.trim());
  return parts.length ? parts[parts.length - 1] : t;
}

function negationDiffers(a, b) {
  if (hasNegation(a) !== hasNegation(b)) return true;
  // 2026-11-29 复核：原来只比「全篇有没有否定词」。中文长文几乎必然出现过「不」，
  // 于是两边 hasNegation 都是 true，警告永不触发 —— 两段前缀相同、结论相反的回答
  // 会被并成「共识」且不挂 ⚠（构造对实测：full=0.8806 会并组，neg 两边都 true）。
  // 补一层：全篇都含否定词时，再看最后一句 —— 结论的「应当 / 不应当」在那里。
  // 注意别取「结尾 80 字」，正文里的「不要」会落在同一个窗口里，等于没加。
  return hasNegation(lastSentence(a)) !== hasNegation(lastSentence(b));
}

/* ────────────────────────────────────────────────────────────────
 * 进度看板（v0.7）
 *
 * ⚠️ 内存存储：进程一重启就清空。工程期间够用；
 *    跨重启的持久化要等 storage 挂上 form，或者另找地方。
 *
 * ⚠️ 这里给「B：派活给独立顶层会话」留了位置 ——
 *    plan 里的 owner 字段已经能记「这事归哪个会话」。
 *    等哪天能安全地往非本树的会话投递，再加一个 action:'dispatch'，
 *    把 owner 指向的会话真正唤醒即可。
 *    **在那之前，owner 只是账面上的归属，工具绝不会真的去投递。**
 * ──────────────────────────────────────────────────────────────── */
const PLAN_STATUSES = ['todo', 'doing', 'blocked', 'done'];
/**
 * owner 必须带类型。
 * 豆包 v0.7 复核 D 条：owner 若是无类型字符串，将来真要投递时
 * 代码分不清那是会话 id、子代理名还是 preset 名，容易叫错对象。
 */
const OWNER_KINDS = ['session', 'subagent', 'preset', 'human'];
const PLANS = new Map();
let planSeq = 0;

/**
 * 把 task / tasks 两种入参归一成「每个子代理一条任务」。
 *
 * - tasks：主路。i 号子代理拿 tasks[i]，各干各的。
 * - task + count：兼容 v0.2 的老用法——同一任务分派多份，
 *   适合「同一个问题问多遍」这种对照场景。
 */
function normalizeDispatchTasks(args) {
  const rawTasks = args?.tasks;
  if (Array.isArray(rawTasks) && rawTasks.length > 0) {
    const tasks = rawTasks.map((t) => String(t ?? '').trim()).filter(Boolean);
    if (tasks.length === 0) throw new Error('tasks 里没有有效任务（全是空白）');
    if (tasks.length > 5) throw new Error(`tasks 最多 5 条，收到 ${tasks.length} 条`);
    return tasks;
  }

  const task = String(args?.task ?? '').trim();
  if (!task) {
    throw new Error('要么给 tasks（每条任务分别派给一个子代理），要么给 task（同一任务分派多份）');
  }
  const rawCount = Number(args?.count);
  const count = Number.isFinite(rawCount) ? Math.min(5, Math.max(1, Math.round(rawCount))) : 2;
  return Array.from({ length: count }, () => task);
}

// 称呼闸（2026-12-11 事故）：
//   涵儿写给 Goose agent「淬」的五条派单，被 bridge_send 当成普通会话消息
//   投进了「修桥」那个会话（delivered.jsonl 里五条 kind=send、from 为空），
//   桥当时一句话都没拦 —— 因为淬是**另一个程序里的 agent**，不是 DSH 会话，
//   桥既解析不到它，也没有「这段不是写给目标的」这道检查。
//   所以：正文第一行以「某某，」开头，而那个名字是已知外部 agent 时，拒绝投递。
const DEFAULT_EXTERNAL_ADDRESSEES = ['淬', '刀', '砚', '寒', '允'];

/**
 * 取正文第一行的称呼，**只有在名单里才算**（「淬，…」→「淬」；「淬说…」→ null）。
 * 名单是必需的：不点名名单的话，「XX说这个可以，」这种普通句子会被误判成称呼。
 */
export function leadingAddressee(text, names) {
  const firstLine =
    String(text ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? '';
  const m = firstLine.match(/^(?:@|＠)?([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_-]{0,11})\s*[，,：:]\s*/);
  if (!m) return null;
  return names instanceof Set && names.has(m[1]) ? m[1] : null;
}

// ---------- 插件 ----------

/**
 * @param {import('cordis').Context} ctx
 * @param {{maxSessions?: number, defaultRead?: number}} [config]
 */
export function apply(ctx, config = {}) {
  const maxSessions = Number(config?.maxSessions) || 9;
  const defaultRead = Number(config?.defaultRead) || 6;
  // 队列两道上限做成配置（默认值 = 改前的写死值，行为不变）：
  //   queueTtlMs       排队项最多挂多久（夹 1s–24h）
  //   queueMaxAttempts 一条话最多投几次（夹 1–10；到顶就进死信，不静默丢）
  const clampInt = (v, lo, hi, dflt) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };
  const queueTtlMs = clampInt(config?.queueTtlMs, 1000, 24 * 60 * 60 * 1000, QUEUE_TTL_MS);
  const queueMaxAttempts = clampInt(config?.queueMaxAttempts, 1, 10, 3);
  // 外部 agent 名单（称呼闸用）：这些名字属于**别的程序里的 agent**（Goose 的淬、
  // 桌面的砚/允…），不是 DSH 会话。写给它们的正文不许被 bridge_send 投进会话。
  const externalAddressees = (() => {
    const list = Array.isArray(config?.externalAgents) ? config.externalAgents : DEFAULT_EXTERNAL_ADDRESSEES;
    return new Set(list.map((v) => String(v ?? '').trim()).filter(Boolean));
  })();
  // 探针槽位：bridge_probe_turn 不再每次凭空新建，改成固定槽位复用。
  // 名字与数量都可自定义；不给就默认 3 个 bridge-probe-1..3。
  const probeSlots = (() => {
    const list = Array.isArray(config?.probeSlots)
      ? config.probeSlots.map((s) => String(s ?? '').trim()).filter(Boolean)
      : [];
    if (list.length) return list.slice(0, 9);
    const n = Math.min(9, Math.max(1, Number(config?.probeCount) || 3));
    return Array.from({ length: n }, (_, i) => `bridge-probe-${i + 1}`);
  })();
  // ⚠️ 探针名单以**配置**为准，不以命名前缀为准（刀 P1-1）：
  //    config.probeSlots 可以叫 `my-probe-1`，只看前缀会把它当会话唤醒并投话。
  const probeIds = new Set(probeSlots);
  const kindOf = (header) => kindOfSession(header, probeIds);

  // 启动回读：死信档案恢复进内存（B26）—— 否则重启后 bridge_list 的死信归零
  loadDeadFromFile();

  ctx.effect(() => {
    const disposers = [];

    // 归档三态：known=false 就是「不知道」，不能折成「没归档」（刀 P1-2）。
    // 逻辑在模块级 readArchivedInfo（面板路由也用同一份，别两处各写一遍）。
    const readArchived = () => readArchivedInfo(ctx);

    // ---- bridge_list ----
    disposers.push(ctx.tools.register({
      name: 'bridge_list',
      description: [
        'List the most recent sessions with their titles, whether they are live, and how long ago they started.',
        'Use it to know what other conversations exist before deciding whether a topic already has a home.',
        'kind="session" (default) lists durable sessions only; kind="subagent" lists one-shot subagent child',
        'sessions (hands, disposed after they run — not addressable selves); kind="all" lists both, each tagged.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: `How many entries to list. Defaults to ${maxSessions}.`,
          },
          kind: {
            type: 'string',
            enum: ['session', 'subagent', 'all'],
            description:
              'session = durable sessions (default); subagent = bridge_dispatch child sessions; all = both, tagged.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => true,
      async execute(args) {
        const raw = Number(args?.limit);
        const limit = Number.isFinite(raw) ? Math.min(20, Math.max(1, Math.round(raw))) : maxSessions;

        // 主脑名单：列出来时标个星，一眼知道哪些归这个主脑
        const roster = new Set(readRoster());
        // ⚠️ 这里不许再静默丢子代理了（v0.9）：名字叫 list，就得说清列的是哪一类。
        //   kind=session（默认）＝持久的「我」；kind=subagent ＝一次性的「手」；all ＝两类都列、各自带标记。
        const rawKind = String(args?.kind ?? 'session').trim();
        const kindWant = ['session', 'subagent', 'all'].includes(rawKind) ? rawKind : 'session';
        const everySession = await ctx.sessionQuery.listSessions();
        const isSubRec = (r) => r.header?.origin === 'subagent';
        const all = everySession.filter((r) =>
          kindWant === 'session' ? !isSubRec(r) : kindWant === 'subagent' ? isSubRec(r) : true,
        );
        // 探针槽位按**配置**认，不按前缀认（刀 P1-1：自定义 probeSlots 前缀认不出来）
        const isProbe = (r) => kindOf(r.header) === 'probe';
        const probeCount = all.filter(isProbe).length;
        const plain = all.filter((r) => !isProbe(r));
        // B23：已归档默认不列。归档会话仍在持久化里，但不是可投目标。
        const archInfo = await readArchived();
        const archived = archInfo.ids;
        const archivedCount = archived ? plain.filter((r) => archived.has(r.header.id)).length : 0;
        const records = archived ? plain.filter((r) => !archived.has(r.header.id)) : plain;
        // 提示里的数字要跟「kind=subagent 真能看到几条」对齐：已归档的不算进去
        const subagentTotal = everySession.filter(
          (r) => isSubRec(r) && !(archived && archived.has(r.header.id)),
        ).length;
        const sorted = records.slice().sort((a, b) => {
          if (a.live !== b.live) return a.live ? -1 : 1;
          return (b.header?.createdAt ?? 0) - (a.header?.createdAt ?? 0);
        });
        const picked = sorted.slice(0, limit);
        const kindWord =
          kindWant === 'subagent' ? '子代理会话（手）' : kindWant === 'all' ? '会话（含子代理）' : '会话';
        if (picked.length === 0) {
          const tail = probeCount ? `；另有 ${probeCount} 个探针会话` : '';
          if (archivedCount) {
            return {
              summary: `没有可列的${kindWord}：${archivedCount} 个已归档，默认不列（需要时先 unarchive）${tail}。`,
            };
          }
          if (kindWant === 'subagent') {
            return {
              summary: `没有子代理会话——dispatch 起的那些跑完就 dispose，可能已经收干净了${tail}。`,
            };
          }
          return {
            summary: probeCount
              ? `没有可列的${kindWord}（另有 ${probeCount} 个探针会话，清不掉，不算「另一个我」）`
              : '没有找到任何会话。',
          };
        }

        // R5：标题先走零 I/O 的投影缓存，缺的才批量读日志（最多 9 条，省 2–3 s）。
        const titles = await readTitles(ctx, picked.map((r) => r.header));

        // 醒着的会话补查 running（光有「醒/睡」看不出它是不是正忙着）。
        // v0.10：优先用 sessionController.list() **一次拿全**——以前是每个醒着的会话一次
        //   sc.state() RPC（N+1）。list() 只读、不 resume agent、无副作用。
        //   降级：list 不存在 / 抛错 / items 不是数组 → 原样退回逐条 state()，行为不能变差。
        const runningMap = new Map();
        let bulkState = null; // Map<sessionId, { running, origin }>；null = 降级走逐条 state
        const scSvc = ctx.get('sessionController');
        if (scSvc && typeof scSvc.list === 'function') {
          try {
            const value = await scSvc.list({}, new AbortController().signal);
            // 刀 P2-2：只验 Array.isArray 太浅 —— item 形状不对（key 写错 / running 不是 bool）
            // 会被静默当成「醒」。逐条验形状，有一条不合格就整体弃用 bulk、退回逐条 state。
            const items = value?.items;
            const shapeOk =
              Array.isArray(items) &&
              items.every(
                (it) => typeof it?.sessionId === 'string' && typeof it?.running === 'boolean',
              );
            if (shapeOk) {
              bulkState = new Map();
              for (const it of items) {
                bulkState.set(it.sessionId, {
                  running: it.running,
                  origin: it.origin ?? null,
                });
              }
            }
          } catch {
            bulkState = null; // 读不到就退回老路，别因为优化把列表弄坏
          }
        }
        if (!bulkState && scSvc && typeof scSvc.state === 'function') {
          await Promise.all(
            picked
              .filter((r) => r.live)
              .map(async (r) => {
                try {
                  const st = await scSvc.state(
                    { sessionId: r.header.id },
                    new AbortController().signal,
                  );
                  runningMap.set(r.header.id, Boolean(st?.running));
                } catch {
                  /* 查不到就不标 */
                }
              }),
          );
        }
        // 刀 P2-1：list() 可能**没报**某条（可见性过滤 / 刚建还没进列表）——
        // 缺的不能直接当「醒」，逐条 state() 补一次；只补缺的那几条，别整排重来。
        if (bulkState && scSvc && typeof scSvc.state === 'function') {
          const missing = picked.filter((r) => r.live && !bulkState.has(r.header.id));
          if (missing.length) {
            await Promise.all(
              missing.map(async (r) => {
                try {
                  const st = await scSvc.state(
                    { sessionId: r.header.id },
                    new AbortController().signal,
                  );
                  runningMap.set(r.header.id, Boolean(st?.running));
                } catch {
                  /* 补不到就不标，显示成「醒」—— 至少不比没有 bulk 时更差 */
                }
              }),
            );
          }
        }
        // 跑/醒：bulk 里有这条就以它为准，没有就用逐条补查的结果，再没有按「醒」。
        // 「睡」仍然看 listSessions 的 live：SessionSummary 虽然有 agentAvailable（刀指出的注释错误），
        // 但 list() 是按可见性过滤的，没报不等于没活，所以「睡」不拿它判。
        const isRunning = (id) =>
          bulkState && bulkState.has(id)
            ? Boolean(bulkState.get(id).running)
            : Boolean(runningMap.get(id));

        const now = Date.now();
        const archiveNote =
          archInfo.known === false
            ? `；**归档状态读不到**（${archInfo.why || '原因不明'}）—— 这里列出来的可能混着已归档会话，别当可投目标`
            : archivedCount
              ? `；已归档 ${archivedCount} 个默认不列`
              : '';
        const lines = [
          `共 ${records.length} 个${kindWord}，列 ${picked.length} 个（醒着的优先，新的在前${archiveNote}）：`,
        ];
        picked.forEach((r, index) => {
          const title = titles.get(r.header.id) || '(未命名)';
          const star = roster.has(r.header.id) ? ' ★' : '';
          const state = r.live ? (isRunning(r.header.id) ? '跑' : '醒') : '睡';
          const parent = r.header?.parentSession;
          // 子代理行必须自己说明白：它是「手」，不是「另一个我」（v0.9）
          const subMark = isSubRec(r) ? ' · 子代理（一次性）' : '';
          const originMark = parent ? ` · ${isSubRec(r) ? '派自' : '分叉自'} ${shortId(parent)}` : '';
          lines.push(
            `${index + 1}. [${state}] ${title}${star}${subMark} · ${ageText(r.header?.createdAt, now)}${queueMark(r.header.id)} · id=${r.header.id}${originMark}`,
          );
        });
        if (kindWant === 'session' && subagentTotal) {
          lines.push(
            '',
            `（另有 ${subagentTotal} 个子代理会话没列——用 kind="subagent" 单看；它们是手，不是会话，跑完就收。）`,
          );
        }
        if (probeCount) {
          lines.push('', `（另有 ${probeCount} 个探针会话已折叠——它们清不掉，不算「另一个我」）`);
        }
        if (DEAD.length || deadFileTotal) {
          lines.push(
            '',
            `（死信 内存 ${DEAD.length} 条 / 档案 ${deadFileTotal} 条 —— ${DEAD_FILE}）`,
          );
          for (const d of DEAD.slice(-3)) {
            lines.push(
              `  · [${d.kind ?? '?'}] ${shortId(d.sid ?? '')}「${clip(d.preview, 40)}」→ ${clip(d.error, 40)}`,
            );
          }
        }
        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'List sessions', kind: 'other' }),
    }));

    // ---- bridge_target ----
    // 投前认人：这个 id 到底是会话、子代理、探针，还是根本不存在。
    // 存在的意义：send / relay 都只吃 id，抄错一位就是「投给另一个人」这种静默事故；
    // 先问一句再投。只读：不唤醒、不排队、不写任何账。
    disposers.push(ctx.tools.register({
      name: 'bridge_target',
      description: [
        'Resolve one session id BEFORE delivering anything: is it a durable session, a one-shot subagent child, or a probe slot?',
        'Reports title, kind, live/running, archived, preset, parent, queue length, and a delivery verdict.',
        'Read-only: it never wakes, never queues, never writes.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['session_id'],
        properties: {
          session_id: { type: 'string', description: 'Exact session id (from bridge_list).' },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => true,
      async execute(args) {
        const sid = String(args?.session_id ?? '').trim();
        if (!sid) throw new Error('session_id 必填');

        const d = await describeTarget(ctx, sid, { kindOf });
        if (d.kind === 'unknown') {
          return {
            summary:
              `✗ 认不出 ${sid}\n` +
              `  ${d.error || '没有这条会话'}\n` +
              '  桥不猜：id 要用 bridge_list 里的整串，别手打。',
          };
        }
        const roster = new Set(readRoster());
        // 两种投递方式各问一次：send 和 relay 对「活着的子代理」口径不同（刀 P2-1）
        const checkSend = deliveryCheck(d, { mode: 'send' });
        const checkRelay = deliveryCheck(d, { mode: 'relay' });
        const kindNote =
          d.kind === 'subagent'
            ? '一次性的手（dispatch 拉起来、跑完 dispose）—— 不是可寻址的「另一个我」'
            : d.kind === 'probe'
              ? '探针槽位 —— 只给 bridge_probe_turn 用'
              : '持久的「我」—— 可以 list / read / send / relay / wake';
        const sendVerdict = checkSend.ok
          ? d.live
            ? d.running
              ? '可以投，但会排队（它正在跑）'
              : '可以现在投'
            : '可以投，但会先唤醒它（冷会话）'
          : checkSend.why;
        const relayVerdict =
          checkRelay.ok === checkSend.ok && checkRelay.why === checkSend.why
            ? '同上'
            : checkRelay.ok
              ? '可以（relay 只递最后一答，不唤醒）'
              : checkRelay.why;
        const archiveText = !d.archivedKnown
          ? `不知道（${d.archivedWhy}）—— 不知道就不投`
          : d.archived
            ? '是（不可投；先 unarchive）'
            : '否';
        const lines = [
          `目标：${labelTarget(d)}`,
          `  id：${d.id}`,
          `  类型：${KIND_LABEL[d.kind]} — ${kindNote}`,
          `  状态：${d.live ? (d.running ? '醒着、正在跑' : '醒着、空闲') : '睡着（冷）'}`,
          `  归档：${archiveText}`,
          `  preset：${d.preset ?? '(没有记录)'}`,
          d.parent
            ? `  父/来源：${d.parent}${d.kind === 'subagent' ? '（派它的那个会话）' : '（分叉自它）'}`
            : '',
          `  主脑名单：${roster.has(d.id) ? '★ 在名单里' : '不在名单里'}`,
          `  队列：${queueOf(d.id).length} 条`,
          '',
          `  bridge_send：${sendVerdict}`,
          `  bridge_relay：${relayVerdict}`,
        ].filter((x) => x !== '');
        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Resolve a target', kind: 'other' }),
    }));

    // ---- bridge_roster ----
    disposers.push(ctx.tools.register({
      name: 'bridge_roster',
      description: [
        '管理「主脑名单」：哪些会话归这个主脑调用。',
        '按 session id 存，重命名不影响。list 看名单；add / remove 加减；clear 清空。',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'add', 'remove', 'clear', 'main', 'main-set'],
            description: 'main = 读主脑地址；main-set = 设主脑（必须带 session_id）',
          },
          session_id: { type: 'string', description: 'add / remove 必填。' },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = String(args?.action ?? '').trim();
        const sid = String(args?.session_id ?? '').trim();
        let ids = readRoster();

        if (action === 'list') {
          const brain = readMainBrain();
          if (!ids.length) {
            return { summary: `主脑名单是空的。\n  主脑：${brain}\n  文件：${ROSTER_FILE}` };
          }
          const titles = new Map();
          try {
            const observed = await ctx.sessionQuery.readTitleSnapshots(ids);
            for (const item of observed) {
              const t = item?.status === 'fulfilled' ? item.value?.title?.title : '';
              if (t) titles.set(item.sessionId, t);
            }
          } catch { /* 标题读不到就只报 id */ }
          const lines = [`主脑名单（${ids.length} 个）：`, `  主脑：${brain}`];
          for (let i = 0; i < ids.length; i += 1) {
            const id = ids[i];
            const t = titles.get(id);
            // 名单里混进过期条目（手 / 探针 / 已归档的会话）时要看得见，别让人以为都能叫（刀 P2-3）
            let mark = '';
            try {
              const d = await describeTarget(ctx, id, { kindOf });
              if (d.kind !== 'session') mark = `  ⚠ 它是${KIND_LABEL[d.kind] ?? d.kind}，不是会话，建议 remove`;
              else if (!d.archivedKnown) mark = '  ⚠ 归档状态读不到';
              else if (d.archived) mark = '  ⚠ 已归档，建议 remove';
            } catch {
              mark = '';
            }
            lines.push(
              `${i + 1}. ${t ? `${t}（${shortId(id)}）` : shortId(id)}  id=${id}${mark}`,
            );
          }
          lines.push('', `文件：${ROSTER_FILE}`);
          return { summary: lines.join('\n') };
        }

        if (action === 'add') {
          if (!sid) throw new Error('add 需要 session_id');
          if (ids.includes(sid)) return { summary: `已经在名单里了：${sid}` };
          // 名单装的是「可长期调用的会话」：子代理是一次性的手、探针是槽位、
          // 抄错的 id 更不该进名单（以前任何字符串都能塞进来，攒出一堆假条目）。
          const d = await describeTarget(ctx, sid, { kindOf });
          if (d.kind !== 'session') {
            const why =
              d.kind === 'subagent'
                ? '它是子代理（手），跑完就 dispose —— 名单只收会话'
                : d.kind === 'probe'
                  ? '它是探针槽位，不是会话'
                  : `认不出这条会话（${d.error || '没有这条'}）—— id 要用 bridge_list 里的整串`;
            return { summary: `✗ 不加入：${why}\n  收到：${sid}` };
          }
          if (!d.archivedKnown) {
            return {
              summary: `✗ 不加入：归档状态读不到（${d.archivedWhy || '原因不明'}）—— 不知道它归没归档，先进名单就不安全\n  收到：${sid}`,
            };
          }
          if (d.archived) return { summary: `✗ 不加入：它已归档 —— 先 unarchive 再进名单\n  收到：${sid}` };
          ids.push(sid);
          if (!writeRoster(ids)) throw new Error(`写不进 ${ROSTER_FILE}`);
          return { summary: `已加入：${labelTarget(d)}\n现在名单 ${ids.length} 个。` };
        }

        if (action === 'remove') {
          if (!sid) throw new Error('remove 需要 session_id');
          const before = ids.length;
          ids = ids.filter((x) => x !== sid);
          if (ids.length === before) return { summary: `名单里没有：${sid}` };
          if (!writeRoster(ids)) throw new Error(`写不进 ${ROSTER_FILE}`);
          return { summary: `已移出：${sid}\n现在名单 ${ids.length} 个。` };
        }

        if (action === 'clear') {
          if (!writeRoster([])) throw new Error(`写不进 ${ROSTER_FILE}`);
          return { summary: '名单已清空。' };
        }

        if (action === 'main') {
          const file = readRosterFile();
          return {
            summary:
              `主脑：${readMainBrain()}\n` +
              `  来源：${file.mainBrain ? 'roster.json 的 mainBrain' : '默认值（配置里没写）'}\n` +
              `  文件：${ROSTER_FILE}`,
          };
        }

        if (action === 'main-set') {
          if (!sid) throw new Error('main-set 需要 session_id');
          // 主脑只能是会话：子代理会散、探针会重置，设上去等于把回执投进一个不存在的人
          const d = await describeTarget(ctx, sid, { kindOf });
          if (d.kind !== 'session') {
            return {
              summary: `✗ 不设：主脑必须是会话（收到的是${KIND_LABEL[d.kind] ?? '认不出的东西'}）\n  收到：${sid}`,
            };
          }
          if (!d.archivedKnown) {
            return {
              summary: `✗ 不设：归档状态读不到（${d.archivedWhy || '原因不明'}）—— 读不准就不设\n  收到：${sid}`,
            };
          }
          if (d.archived) return { summary: `✗ 不设：它已归档 —— 主脑不能是归档会话\n  收到：${sid}` };
          if (!writeMainBrain(sid)) throw new Error(`写不进 ${ROSTER_FILE}`);
          return { summary: `主脑已设为：${labelTarget(d)}` };
        }

        throw new Error(`不认识的 action：${action}`);
      },
      presentCall: () => ({ card: 'generic', title: 'Master roster', kind: 'other' }),
    }));

    // ---- bridge_send ----
    // 往「闲着的」会话投一句话，等它回。
    // 底层走 sessionController（不认子代理树，只认 sessionId），
    // 和 bridge_probe_turn 同一条路 —— 所以它能碰到独立顶层会话。
    // 闸只有一条：**只投会话**（子代理活着也不收，要用 relay）；忙不忙不拦——
    // running=true 的进队列等它闲下来（0.4 起就是排队，不是拒绝；旧注释写错了，刀 2026-12-10 指出）。
    disposers.push(ctx.tools.register({
      name: 'bridge_send',
      description: [
        'Send one message to an idle session and wait for its reply.',
        'Only durable sessions are accepted: a subagent child (hand) is refused even while alive — use bridge_relay for that.',
        'Only targets with running=false are accepted; a busy session is queued, never interrupted.',
        '⚠️ Write: appends one user/message to the target session.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['session_id', 'text'],
        properties: {
          session_id: { type: 'string', description: 'Exact session id from bridge_list.' },
          text: { type: 'string', description: 'What to say to it.' },
          timeout_ms: {
            type: 'number',
            description: 'How long to wait for it to reach idle. Default 60000, clamped 10000-180000.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        const sc = ctx.get('sessionController');
        if (!sc) throw new Error('没有 sessionController —— bridge_send 用不了，其余照常');

        const sid = String(args?.session_id ?? '').trim();
        const text = String(args?.text ?? '').trim();
        if (!sid) throw new Error('session_id 必填');
        if (!text) throw new Error('text 必填');

        // ⚠️ sessionController 每个方法的第二参都是 AbortSignal。
        // 不传的话它内部 signal.throwIfAborted() 会直接崩
        // （表现是 "Cannot read properties of undefined (reading 'throwIfAborted')"）。
        const ac = new AbortController();

        // ① 认人 + 闸：这一步同时回答「它是不是会话」「读不读得到」「归没归档」。
        //    以前只问「读不读得到」，于是冷掉的子代理（手）会被 tryWake 复活成会话。
        //    ⚠️ send 对**活着的子代理**也拒（刀 P2-1：代码和 README 原本两套口径）——
        //    手不是会话；要给手递话只有同树 relay 一条路。
        const target = await describeTarget(ctx, sid, { kindOf });
        const check = deliveryCheck(target, { mode: 'send' });
        if (!check.ok) {
          return {
            summary:
              `✗ 不投：${check.why}\n` +
              `  目标：${labelTarget(target)}\n` +
              `  ${sid}${target.error ? `\n  ${target.error}` : ''}`,
          };
        }

        // ② 称呼闸：写给外部 agent（淬/砚/允…）的正文，不许落进 DSH 会话。
        //    依据 2026-12-11 事故：五条「淬，…」的派单被投进了修桥会话。
        //    这道闸在 state/唤醒/入队**之前**，拒绝时零副作用。
        const addressee = leadingAddressee(text, externalAddressees);
        if (addressee) {
          return {
            summary:
              `✗ 不投：这段是写给「${addressee}」的，而 ${addressee} 是外部 agent（不在 DSH 里），桥没有通往它的通道。\n` +
              `  目标会话：${labelTarget(target)}（${sid.slice(0, 8)}）\n` +
              `  要派活给它：用它自己的命令行（例如 goose run -n <会话名> -i <任务书>）\n` +
              `  要发给会话：确认正文不是写给别人的，再调一次。`,
          };
        }

        let state0;
        try {
          state0 = await sc.state({ sessionId: sid }, ac.signal);        } catch (e0) {
          // 目标可能是冷的（重启后所有会话都冷）：先试一次唤醒，不行就入队兜底，绝不裸抛
          const wakeErr = await tryWake(sid, ac.signal);
          if (wakeErr) {
            const q = enqueueFor(sid, text, 'send');
            setTimeout(() => {
              void drainQueue(sid);
            }, 2000);
            return {
              summary:
                `⚠ ${labelTarget(target)} 读不到状态（${String(e0?.message ?? e0).slice(0, 100)}），唤醒也失败：${wakeErr}\n` +
                `  这一条已入队（${q.id}），等它活过来再投；用 bridge_list 看队列。`,
            };
          }
          try {
            state0 = await sc.state({ sessionId: sid }, ac.signal);
          } catch (e1) {
            const q = enqueueFor(sid, text, 'send');
            setTimeout(() => {
              void drainQueue(sid);
            }, 2000); // 唤醒后仍读不到：也自己摸一次，别只等 idle 事件干耗到 TTL
            return {
              summary:
                `⚠ ${labelTarget(target)} 唤醒后仍读不到状态（${String(e1?.message ?? e1).slice(0, 100)}）\n` +
                `  这一条已入队（${q.id}），等它活过来再投。`,
            };
          }
        }
        if (state0?.running) {
          // 不丢：进队列，等它闲下来自动投（agent/status → idle 时推出去）
          const q = enqueueFor(sid, text, 'send');
          // 漏事件兜底：万一 idle 事件没来，自己先摸一次
          setTimeout(() => {
            void drainQueue(sid);
          }, 2000);
          return {
            summary:
              `⏳ ${labelTarget(target)} 正在跑（running=true）—— 不插队，已排队。\n` +
              `  排队号：${q.id}（第 ${q.position} 位）\n` +
              `  它一闲下来桥会自动投出去；用 bridge_list 看队列。`,
          };
        }

        const before = typeof state0?.cursor === 'number' ? state0.cursor : 0;
        const rawTimeout = Number(args?.timeout_ms);
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(180000, Math.max(10000, Math.round(rawTimeout)))
          : 60000;

        // ② 投
        const requestId = `bridge-send-${Date.now().toString(36)}-${Math.random()
          .toString(36)
          .slice(2, 6)}`;
        try {
          await sc.prompt(
            {
              requestId,
              sessionId: sid,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
            ac.signal,
          );
          // 直投也要落账 —— 不然只有排队投有记录，B16 就是这么露出来的
          recordDelivered({ sid, kind: 'send', requestId, cursorBefore: before, preview: text });
        } catch (e) {
          // 直投抛错 = 话没送到。不能无声丢：入队重试 + 落账 + 告诉调用方。
          // ⚠️ 重试用**同一个 requestId**（幂等键）：这次可能其实已被内核受理、只是调用端抛错，
          //    同 id 重投会被内核去重成 { accepted: true }，不会变成两遍。
          const q = enqueueFor(sid, text, 'send', requestId);
          recordDelivered({
            sid,
            kind: 'send',
            requestId,
            cursorBefore: before,
            preview: `[失败] ${String(e?.message ?? e).slice(0, 120)}`,
          });
          setTimeout(() => {
            void drainQueue(sid);
          }, 2000);
          return {
            summary:
              `⚠ 投给 ${labelTarget(target)} 失败：${String(e?.message ?? e).slice(0, 160)}\n` +
              `  这一条已入队（${q.id}）会重试；用 bridge_list 看队列。`,
          };
        }

        // ③ 等
        let waited;
        try {
          waited = await sc.wait(
            { sessionId: sid, timeoutMs, afterSeq: before, maxMessages: 6 },
            ac.signal,
          );
        } catch (e) {
          return { summary: `已投出，但等它回复时出错：${e?.message ?? e}\n  （话已经送进去了）` };
        }

        const records = Array.isArray(waited?.output?.records) ? waited.output.records : [];
        const fresh = records.filter(
          (r) => r?.event && typeof r.event.seq === 'number' && r.event.seq > before,
        );
        const assistant = fresh.filter((r) => r?.event?.type === 'assistant/message');

        const texts = [];
        for (const r of assistant) {
          const blocks = r?.event?.data?.message?.content;
          if (!Array.isArray(blocks)) continue;
          for (const b of blocks) {
            if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
              texts.push(b.text.trim());
            }
          }
        }

        const lines = [
          `已投给 ${labelTarget(target)}`,
          `  原话：「${clip(text, 120)}」`,
          `  结果：reason=${waited?.reason ?? '?'}  新 assistant/message=${assistant.length}`,
        ];
        if (texts.length) {
          lines.push(`  它回：「${clip(texts.join(' / '), 500)}」`);
        } else if (waited?.reason === 'timeout') {
          lines.push('  （到点没等到回复——不重试）');
        } else {
          lines.push('  （它跑完了，但没摘到正文）');
        }
        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Send to a session', kind: 'other' }),
    }));

    // ---- bridge_read ----
    disposers.push(ctx.tools.register({
      name: 'bridge_read',
      description: [
        'Read the most recent user and assistant turns from one session.',
        'Returns bounded excerpts, not the full log.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['session_id'],
        properties: {
          session_id: { type: 'string', description: 'Exact session id from bridge_list.' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: `How many recent turns to read. Defaults to ${defaultRead}.`,
          },
          max_chars: {
            type: 'integer',
            minimum: 80,
            maximum: 1200,
            description: 'Per-turn character cap. Defaults to 400.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => true,
      async execute(args) {
        const sessionId = String(args?.session_id ?? '').trim();
        if (!sessionId) throw new Error('session_id is required');

        const raw = Number(args?.limit);
        const limit = Number.isFinite(raw) ? Math.min(20, Math.max(1, Math.round(raw))) : defaultRead;
        const rawChars = Number(args?.max_chars);
        const maxChars = Number.isFinite(rawChars) ? Math.min(1200, Math.max(80, Math.round(rawChars))) : 400;

        const surface = await ctx.sessionQuery.readSurface(sessionId);
        const turns = (surface?.events ?? []).map(eventToTurn).filter((t) => t && t.text);
        if (turns.length === 0) return { summary: `会话 ${sessionId} 里没有可读的对话。` };

        // 读也要说清在读什么：读一个散掉的子代理是正当的（收它的产出），
        // 但得知道自己读的是「手的过程记录」，不是「另一个我」说的话。
        const kind = await quickKind(ctx, sessionId, kindOf);
        const kindMark = kind === 'session' || kind === 'unknown' ? '' : ` · ${KIND_LABEL[kind]}`;

        const tail = turns.slice(-limit);
        const lines = [`会话 ${sessionId} · 最近 ${tail.length} 段${kindMark}：`];
        for (const turn of tail) {
          lines.push(`${turn.role === 'user' ? 'user' : 'assistant'}：${clip(turn.text, maxChars)}`);
        }
        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Read a session', kind: 'other' }),
    }));

    // ---- bridge_rename ----
    disposers.push(ctx.tools.register({
      name: 'bridge_rename',
      description: [
        'Rename a live session by topic. The title is pinned as user-authored,',
        'so automatic title generation stops overwriting it.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['session_id', 'title'],
        properties: {
          session_id: { type: 'string', description: 'Exact session id.' },
          title: { type: 'string', description: 'Short topic name, ideally 2-8 characters.' },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        const sessionId = String(args?.session_id ?? '').trim();
        const title = String(args?.title ?? '').trim();
        if (!sessionId) throw new Error('session_id is required');
        if (!title) throw new Error('title is required');

        const session = ctx.sessions.get(sessionId);
        if (!session) throw new Error(`会话 ${sessionId} 不是醒着的（只有 live 会话能改名）`);

        const snapshot = ctx.sessionTitle.rename(session, title);
        return { summary: `已改名：${snapshot?.title ?? title}` };
      },
      presentCall: () => ({ card: 'generic', title: 'Rename a session', kind: 'other' }),
    }));

    // ---- bridge_dispatch ----
    disposers.push(ctx.tools.register({
      name: 'bridge_dispatch',
      description: [
        'Dispatch tasks to several subagents in parallel and return their answers together with per-child status.',
        'Pass `tasks` when each child should get a different angle (the i-th child gets tasks[i]);',
        'pass `task` + `count` to ask the same question several times.',
        'For a single delegation use the regular subagent tool instead.',
        '⚠️ Children are SUBAGENTS (one-shot hands): each is disposed when this call returns, so its childId is a',
        'process pointer, not an addressable session. Do not bridge_send to it later — send to a real session instead.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tasks: {
            type: 'array',
            minItems: 1,
            maxItems: 5,
            items: { type: 'string' },
            description:
              'One task per subagent, in order: the i-th child receives tasks[i]. Wins over task/count.',
          },
          task: {
            type: 'string',
            description:
              'A single task to ask several times (pair it with count). Ignored when tasks is given.',
          },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 5,
            description: 'How many copies of task to dispatch. Defaults to 2. Ignored when tasks is given.',
          },
          provider: {
            type: 'string',
            description: 'Subagent backend name. Omit to auto-detect from the registered providers.',
          },
          timeout_ms: {
            type: 'integer',
            minimum: 10000,
            maximum: 600000,
            description:
              'How long to wait for all children before giving up and disposing them. Defaults to 180000 (3 minutes).',
          },
          presets: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 5,
            description:
              'One agent preset per child, in the same order as tasks — this is what gives each child a different persona. Call bridge_presets to see the available names. Omit to let every child run the default preset.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const tasks = normalizeDispatchTasks(args);
        const presets = normalizePresets(args, tasks.length);

        const rawTimeout = Number(args?.timeout_ms);
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(600000, Math.max(10000, Math.round(rawTimeout)))
          : 180000;

        const parent = exec?.agent;
        if (!parent) throw new Error('当前没有 agent 上下文，分派不出去');

        const provider = pickProviderName(ctx, args?.provider);
        if (!provider) {
          throw new Error(`找不到可用的 subagent provider（试过：${CANDIDATE_PROVIDERS.join(', ')}）`);
        }

        const signal = exec?.signal ?? new AbortController().signal;
        /** 已经起来的，无论走哪条路都要收掉 */
        const started = [];
        /** 正常跑完才置 true —— finally 靠它判断「要不要落中断账」 */
        let done = false;

        try {
          for (let i = 0; i < tasks.length; i += 1) {
            const spec = {
              provider,
              label: `bridge-${i + 1}/${tasks.length}`,
              prompt: [{ type: 'text', text: `[桥 · 分派 ${i + 1}/${tasks.length}] ${tasks[i]}` }],
              parent,
              signal,
              delivery: 'caller',
            };
            // 有 preset 就带上——这是「同一个问题，几个不同的我各自回答」的唯一开关
            if (presets) spec.agentPreset = presets[i];
            started.push(await ctx.subagents.startActivation(spec));
          }

          const settled = await withTimeout(
            Promise.allSettled(started.map((r) => r.result)),
            timeoutMs,
            () => new Error(
              `等待 ${started.length} 个子代理超时（${timeoutMs}ms，provider=${provider}）。` +
              `已启动 ${started.length} 个，现在收掉。` +
              `若 provider 是 codex，多半是没登录：先在 ~/.codex 里放好 auth.json，或改用 spawn 后端。`,
            ),
          );

          const lines = [`分派 ${started.length} 个 → ${provider}（各领一条任务）`];
          settled.forEach((s, i) => {
            const who = presets ? `[${presets[i]}] ` : '';
            const label = `「${clip(tasks[i], 40)}」`;
            // 带上 childId —— 但它是**子代理**，跑完就 dispose，只作过程记录。
            // 以前这里写的是 session=，看着像「以后还能给它递话」，那是个坑（v0.9 改掉）。
            const sid = started[i]?.childId;
            const tag = sid ? ` subagent=${sid}` : '';
            if (s.status === 'fulfilled') {
              const out = (s.value?.output ?? [])
                .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
                .filter(Boolean)
                .join('\n');
              lines.push(`[${i + 1}] ${who}${label}${tag} ${s.value?.stopReason ?? 'unknown'}：${clip(out, 400) || '(空)'}`);
            } else {
              lines.push(`[${i + 1}] ${who}${label}${tag} 失败：${s.reason?.message ?? String(s.reason)}`);
            }
          });
          done = true;
          lines.push(
            '',
            '以上都是**子代理（手）**：这次调用结束就 dispose 了，childId 只是过程记录的指针，**之后不可再寻址**；',
            '  要能反复对话的对象，请用 bridge_list（kind=session）找会话、bridge_send 递话 —— 别拿 subagent 的 id 去 send。',
          );
          return { summary: lines.join('\n') };
        } catch (err) {
          // 中断或超时：别只把错抛出去 —— 每个子代理做到哪一步，捞回来写进返回里。
          // 用户按停止时内核可能直接收掉工具调用（这条返回就送不出去了），
          // 但只要送得出去，就让人看见「它跑到哪、产物可能已经落盘」。
          const lines = [`分派 ${started.length} 个 → ${provider}（**没跑完**）`];
          lines.push(`  ✗ ${err?.message ?? String(err)}`);
          if (err?.name === 'AbortError' || signal?.aborted) {
            lines.push('  · 触发源：外部中止（用户按停止 / 上层 abort）');
          }
          const sc = ctx.get('sessionController');
          for (let i = 0; i < started.length; i += 1) {
            const sid = started[i]?.childId;
            if (!sid) {
              lines.push(`  [${i + 1}] 没拿到 childId（可能没起成）`);
              continue;
            }
            let st = null;
            try {
              if (sc) st = await sc.state({ sessionId: sid }, new AbortController().signal);
            } catch {
              /* 状态读不到就报未知，不在这里再抛 */
            }
            let lastText = '';
            try {
              const surface = await ctx.sessionQuery.readSurface(sid);
              const evs = (surface?.events ?? []).filter((e) => e?.type === 'assistant/message');
              const blocks = evs[evs.length - 1]?.data?.message?.content;
              if (Array.isArray(blocks)) {
                lastText = blocks
                  .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
                  .map((b) => b.text.trim())
                  .join(' ');
              }
            } catch {
              /* 会话表读不到就算了 */
            }
            lines.push(
              `  [${i + 1}] subagent=${sid} cursor=${st?.cursor ?? '?'} running=${st?.running ?? '?'}` +
                (lastText ? `\n      最后一句：「${clip(lastText, 140)}」` : ''),
            );
          }
          lines.push('  → 子代理的产物可能已经落盘（它自己写的报告/文件）；用 bridge_read 或直接看文件。');
          return { summary: lines.join('\n') };
        } finally {
          // 中断时工具返回值可能送不出去（用户按停止），这里再落一份账 —— 下次能捞。
          if (!done) {
            const snap = [];
            const stateSvc = ctx.get('sessionController');
            for (let i = 0; i < started.length; i += 1) {
              const sid = started[i]?.childId;
              if (!sid) {
                snap.push({ index: i + 1, childId: null, cursor: null });
                continue;
              }
              let cursor = null;
              try {
                if (stateSvc) {
                  const st = await stateSvc.state({ sessionId: sid }, new AbortController().signal);
                  cursor = typeof st?.cursor === 'number' ? st.cursor : null;
                }
              } catch {
                /* 读不到就叫 null，不在这里抛 */
              }
              snap.push({ index: i + 1, childId: sid, cursor });
            }
            recordDispatchAbort({ provider, timeoutMs, children: snap });
          }
          // 成功、失败、超时、抛出——都要把起过的收干净
          for (const run of started) {
            try {
              await run.dispose();
            } catch {
              /* 收不掉的不能掩盖真正的错 */
            }
          }
        }
      },
      presentCall: () => ({ card: 'generic', title: 'Dispatch to subagents', kind: 'other' }),
    }));

    // ---- bridge_presets ----
    disposers.push(ctx.tools.register({
      name: 'bridge_presets',
      description: [
        'List the agent presets that bridge_dispatch can hand to each child.',
        'Pass the names you want through the `presets` array to make each child answer as a different persona.',
      ].join(' '),
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => true,
      async execute() {
        const svc = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined;
        if (!svc || typeof svc.list !== 'function') {
          throw new Error('这个 profile 没有 agentPresets 服务，列不了预设');
        }
        const list = await svc.list();
        if (!Array.isArray(list) || list.length === 0) {
          return { summary: '没有任何可用预设。' };
        }
        const lines = [`共 ${list.length} 个预设（dispatch 时用 presets 数组按顺序指定）：`];
        for (const p of list) {
          const id = p?.id ?? p?.name ?? '?';
          const order = Number.isFinite(p?.order) ? ` [order ${p.order}]` : '';
          const desc = p?.description ? ` — ${clip(p.description, 80)}` : '';
          lines.push(`· ${id}${order}${desc}`);
        }
        lines.push('', '注意：列表只说明「登记过」，不代表能跑；真派到坏预设时会当场报错。');
        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'List agent presets', kind: 'other' }),
    }));

    // ---- bridge_relay ----
    disposers.push(ctx.tools.register({
      name: 'bridge_relay',
      description: [
        "Pass one session's latest assistant answer to another session as a new turn coming from a sibling.",
        'This is how two children hear each other: relay A to B, read B, then decide whether to relay B back.',
        'The tool only delivers. Use bridge_read to see the reply, or pass wait_ms to poll briefly.',
        'The caller keeps the judgement: how many rounds, whether the question is settled, when to stop.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to'],
        properties: {
          from: { type: 'string', description: 'Session id whose latest assistant answer gets quoted.' },
          to: { type: 'string', description: 'Session id that receives that answer as a new turn.' },
          note: { type: 'string', description: 'Optional line placed before the quoted answer.' },
          wait_ms: {
            type: 'integer',
            minimum: 0,
            maximum: 120000,
            description:
              'Poll the target for a new answer up to this many milliseconds. 0 = deliver only. Defaults to 0.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const fromId = String(args?.from ?? '').trim();
        const toId = String(args?.to ?? '').trim();
        if (!fromId || !toId) throw new Error('from 和 to 都必须给');
        if (fromId === toId) throw new Error('from 和 to 不能是同一个会话');

        const parent = exec?.agent;
        if (!parent) throw new Error('当前没有 agent 上下文，投递不出去');

        const signal = exec?.signal ?? new AbortController().signal;

        // 认人：from 只读（读它落盘的最后一答，子代理散了也照样读得到），to 才走投递闸。
        // 两个都先认——relay 最贵的错是「以为在递给 A，其实递给了 B」。
        // relay 的口径和 send 不同：**活着的子代理正是它要递的对象**（同树递话），只挡冷掉的。
        const archInfo = await readArchived();
        const fromTarget = await describeTarget(ctx, fromId, { archivedInfo: archInfo, kindOf });
        const toTarget = await describeTarget(ctx, toId, { archivedInfo: archInfo, kindOf });
        const check = deliveryCheck(toTarget, { mode: 'relay' });
        if (!check.ok) {
          return {
            summary:
              `✗ 不 relay：${check.why}\n` +
              `  目标：${labelTarget(toTarget)}\n  ${toId}${toTarget.error ? `\n  ${toTarget.error}` : ''}`,
          };
        }
        if (fromTarget.kind === 'unknown') {
          return {
            summary:
              `✗ 不 relay：读不到来源会话 ${fromId}\n` +
              `  ${fromTarget.error || '没有这条会话'}\n` +
              '  来源读不到，就不知道要递的是谁的哪句话 —— 不猜。',
          };
        }

        // 称呼闸（和 bridge_send 同一把）：`note` 是「我写的话」，
        // 写给外部 agent 的不许借 relay 溜进别的会话。
        // 放在读 surface **之前**：拒绝时一个字节都不读、不投。
        const relayAddressee = leadingAddressee(String(args?.note ?? ''), externalAddressees);
        if (relayAddressee) {
          return {
            summary:
              `✗ 不 relay：note 是写给「${relayAddressee}」的，而 ${relayAddressee} 是外部 agent（不在 DSH 里）。\n` +
              `  目标：${labelTarget(toTarget)}（${toId.slice(0, 8)}）\n` +
              `  relay 只转发它给的回答；写给外部 agent 的话请走它自己的命令行。`,
          };
        }

        const assistantOf = (surface) =>
          (surface?.events ?? [])
            .map(eventToTurn)
            .filter((t) => t && t.text && t.role === 'assistant')
            .map((t) => t.text);

        // 1) 取 from 最后一条回答
        const fromTurns = assistantOf(await ctx.sessionQuery.readSurface(fromId));
        const last = fromTurns[fromTurns.length - 1];
        if (!last) throw new Error(`会话 ${fromId} 里没有 assistant 的回答可转`);

        // 2) 记下 to 现在有几条回答
        const beforeCount = assistantOf(await ctx.sessionQuery.readSurface(toId)).length;

        // 3) 投递
        const note = String(args?.note ?? '').trim();
        const body = `${note ? `${note}\n\n` : ''}[另一个汐儿的回答]\n${clip(last, 1200)}`;

        // ⚠️ 先判路，别硬走续体：
        //   · 目标与我在同一棵 subagent 树 → sendMessage（续体路径）
        //   · 否则（普通顶层会话）没有 continuation state，走它会直接报
        //     "has no supported continuation state and cannot be resumed"
        //     这时改用 sessionController 的 queue 路径（跟 bridge_send 同一条）。
        let sameTree = false;
        // R7 降级：老内核的 subagents 服务没有 rootOf，树**判不出来**。
        // 判不出来 ≠ 跨树 —— 以前一律折成 sameTree=false，结果同树的活子代理也递不了。
        let treeUnknown = false;
        try {
          const agentsSvc = ctx.get('agents');
          const targetAgent = typeof agentsSvc?.get === 'function' ? agentsSvc.get(toId) : null;
          if (typeof agentsSvc?.get !== 'function') {
            treeUnknown = true; // 连 agents 服务都没有：同样判不了树
          } else if (targetAgent) {
            if (typeof ctx.subagents?.rootOf === 'function') {
              const rootHere = ctx.subagents.rootOf(parent);
              const rootThere = ctx.subagents.rootOf(targetAgent);
              sameTree = Boolean(rootHere && rootThere && rootHere.id === rootThere.id);
            } else {
              treeUnknown = true;
            }
          }
        } catch {
          sameTree = false; // 判不出来就当普通会话，走安全的那条
        }

        // ⚠️ 刀 2026-12-10 P1-1：README 与工具描述都写着「子代理只有同树能递」，
        //    但代码以前没落这条 —— 跨树的活子代理会掉进 sc.prompt，摘要还谎称「普通会话」。
        //    现在落死：跨树的子代理不 relay。同树的走上面 sendMessage；
        //    跨树的要么让它自己 relay，要么递给人（会话）。
        //    treeUnknown（没有 rootOf）**不走这条**：先按同树试一次续体，失败就报清楚，
        //    绝不回头落进 sc.prompt（那正是 P1 的洞）。
        if (!sameTree && !treeUnknown && toTarget.kind === 'subagent') {
          return {
            summary:
              '✗ 不 relay：它是**跨树的子代理（手）**，不是同一棵 subagent 树里的同伴。\n' +
              '  桥只给同树的子代理递话；跨树的话，要么让它自己 relay，要么递给人（会话）。\n' +
              `  目标：${labelTarget(toTarget)}`,
          };
        }

        let delivered;
        let treeRisk = '';
        if (sameTree || (treeUnknown && toTarget.kind === 'subagent')) {
          try {
            const messageId = await ctx.subagents.sendMessage(
              parent,
              toId,
              [{ type: 'text', text: body }],
              { signal },
            );
            delivered = `messageId=${messageId}`;
            if (treeUnknown) {
              treeRisk =
                '\n  ⚠ 这个内核没有 subagents.rootOf，判不了它和我在不在同一棵树；' +
                '我按同树递了。若它其实属于另一棵树，这句可能没到（不会伪造送达）。';
            }
            recordDelivered({
              sid: toId,
              kind: 'relay',
              requestId: `sendMessage:${messageId}`,
              cursorBefore: null, // 同树路径没读 state，没有 cursor 可记
              preview: body,
            });
          } catch (e) {
            // 老内核判不了树：**不许**降级入队 —— 队列最终走 sc.prompt，
            // 正是 P1-1 那个「跨树的话掉进普通会话路径」的洞。记死信，报清楚。
            if (treeUnknown) {
              deadLetter(
                toId,
                { id: `unknown-tree-${Date.now().toString(36)}`, kind: 'relay', attempts: 0, body },
                e,
              );
              return {
                summary:
                  '✗ 不 relay：判不了它和我在不在同一棵 subagent 树（内核没有 subagents.rootOf），\n' +
                  `  按同树续体试了一次也失败：${String(e?.message ?? e).slice(0, 120)}\n` +
                  '  已记 dead.jsonl，没有转投普通会话路径（宁可没送到，也不塞错地方）。\n' +
                  `  目标：${labelTarget(toTarget)}`,
              };
            }
            // 同树投递失败（目标状态变了 / 受限）→ 降级入队，别让这半句凭空消失。
            // 刀 P2-3：降级这条路以前没有 requestId（sendMessage 的落账用的是常量）。
            // 这里铸一个**属于这条 queue item 的**幂等键：它自己的重试可以复用。
            const fallbackRid = `bridge-relay-fb-${Date.now().toString(36)}-${Math.random()
              .toString(36)
              .slice(2, 6)}`;
            const q = enqueueFor(toId, body, 'relay', fallbackRid);
            recordDelivered({
              sid: toId,
              kind: 'relay',
              requestId: 'sendMessage:failed',
              cursorBefore: null,
              preview: `[失败] ${String(e?.message ?? e).slice(0, 120)}`,
            });
            delivered = `同树投递失败（${String(e?.message ?? e).slice(0, 80)}），已降级入队 ${q.id}`;
            setTimeout(() => {
              void drainQueue(toId);
            }, 2000);
          }
        } else {
          const sc = ctx.get('sessionController');
          if (!sc) throw new Error('没有 sessionController —— 普通会话这条路投不出去');

          // 「读不读得到」上面 describeTarget(toTarget) 已经查过了（kind 能认出来就说明 header 读到了），
          // 这里不再重查一遍 —— 多一次 RPC，而且拿的是另一套判据（刀 P2-4）。

          let st;
          try {
            st = await sc.state({ sessionId: toId }, signal);
          } catch (e0) {
            // 目标可能是冷的：先唤醒再读，不行就入队兜底
            const wakeErr = await tryWake(toId, signal);
            if (wakeErr) {
              const q = enqueueFor(toId, body, 'relay');
              setTimeout(() => {
                void drainQueue(toId);
              }, 2000);
              return {
                summary:
                  `⚠ ${toId} 读不到状态（${String(e0?.message ?? e0).slice(0, 100)}），唤醒也失败：${wakeErr}\n` +
                  `  这条 relay 已入队（${q.id}），等它活过来再投；用 bridge_list 看队列。`,
              };
            }
            // 第二层：唤醒成功但状态还没就绪时，再抛也不能裸抛
            try {
              st = await sc.state({ sessionId: toId }, signal);
            } catch (e1) {
              const q1 = enqueueFor(toId, body, 'relay');
              setTimeout(() => {
                void drainQueue(toId);
              }, 2000);
              return {
                summary:
                  `⚠ ${toId} 唤醒后仍读不到状态（${String(e1?.message ?? e1).slice(0, 100)}）\n` +
                  `  这条 relay 已入队（${q1.id}），等它活过来再投。`,
              };
            }
          }
          if (st?.running) {
            // 不丢：这条 relay 进队列，等它闲下来再投
            const q = enqueueFor(toId, body, 'relay');
            setTimeout(() => {
              void drainQueue(toId);
            }, 2000); // 漏事件兜底
            return {
              summary:
                `⏳ ${toId} 正在跑（running=true）—— 不插队，已排队。\n` +
                `  排队号：${q.id}（第 ${q.position} 位）\n` +
                `  它一闲下来桥会自动投出去；用 bridge_list 看队列。`,
            };
          }
          const requestId = `bridge-relay-${Date.now().toString(36)}-${Math.random()
            .toString(36)
            .slice(2, 6)}`;
          try {
            await sc.prompt(
              {
                requestId,
                sessionId: toId,
                mode: 'queue',
                content: [{ type: 'text', text: body }],
              },
              signal,
            );
            // relay 普通路径的 cursorBefore 从 st.cursor 取（原来只记了 beforeCount）
            recordDelivered({
              sid: toId,
              kind: 'relay',
              requestId,
              cursorBefore: typeof st?.cursor === 'number' ? st.cursor : null,
              preview: body,
            });
            delivered = '经 sessionController 投递（普通会话，非续体）';
          } catch (e) {
            // 直投抛错 = 话没送到。入队重试 + 落账，别无声丢。
            // 同一个 requestId 进队列（幂等键）：内核已受理但调用端抛错时，重投不会变成两遍。
            const q = enqueueFor(toId, body, 'relay', requestId);
            recordDelivered({
              sid: toId,
              kind: 'relay',
              requestId,
              cursorBefore: typeof st?.cursor === 'number' ? st.cursor : null,
              preview: `[失败] ${String(e?.message ?? e).slice(0, 120)}`,
            });
            setTimeout(() => {
              void drainQueue(toId);
            }, 2000);
            delivered = `投递失败（${String(e?.message ?? e).slice(0, 80)}），已入队 ${q.id}`;
          }
        }

        // 4) 可选：等回音
        const rawWait = Number(args?.wait_ms);
        const waitMs = Number.isFinite(rawWait) ? Math.min(120000, Math.max(0, Math.round(rawWait))) : 0;
        if (waitMs <= 0) {
          return {
            summary: `已把「${labelTarget(fromTarget)}」的最后回答投给「${labelTarget(toTarget)}」（${delivered}）。用 bridge_read 看回音。${treeRisk}`,
          };
        }

        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          if (signal?.aborted) throw new Error('调用已取消');
          await new Promise((resolve) => setTimeout(resolve, 800));
          const turns = assistantOf(await ctx.sessionQuery.readSurface(toId));
          if (turns.length > beforeCount) {
            return {
              summary: `已投递，并收到「${labelTarget(toTarget)}」的回音：\n${clip(turns[turns.length - 1], 600)}${treeRisk}`,
            };
          }
        }
        return {
          summary: `已投给「${labelTarget(toTarget)}」（${delivered}），但 ${waitMs}ms 内没等到新回答。用 bridge_read 再看。${treeRisk}`,
        };
      },
      presentCall: () => ({ card: 'generic', title: 'Relay between sessions', kind: 'other' }),
    }));

    // ---- bridge_synthesis ----
    disposers.push(ctx.tools.register({
      name: 'bridge_synthesis',
      description: [
        'Digest the latest answer from several sessions into one compact structured block:',
        'what they agree on and where they differ, so the caller keeps the whole field in view without being flooded.',
        'Comparison is plain character-bigram similarity — no model call, no meaning, just overlap.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['sessions'],
        properties: {
          sessions: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
            maxItems: 9,
            description: 'Session ids to digest, numbered in the order you give them.',
          },
          max_chars: {
            type: 'integer',
            minimum: 60,
            maximum: 600,
            description: 'Cap per answer in the digest. Defaults to 200.',
          },
          threshold: {
            type: 'number',
            minimum: 0.1,
            maximum: 0.9,
            description: 'Similarity at or above which two answers count as the same opinion. Defaults to 0.35.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => true,
      async execute(args) {
        const rawIds = (Array.isArray(args?.sessions) ? args.sessions : [])
          .map((s) => String(s ?? '').trim())
          .filter(Boolean);
        // 同一个 id 传两遍，会拿它跟自己比（Jaccard=1），凭空造出一条「2 份共识」——
        // 2026-11-28 审计实测确认过这条输出。去重，并把去重记进结果里。
        const ids = [...new Set(rawIds)];
        const dupCount = rawIds.length - ids.length;
        if (ids.length < 2) {
          throw new Error(
            `至少要给两个**不同**的会话 id（收到 ${rawIds.length} 个，去重后 ${ids.length} 个）`,
          );
        }
        if (ids.length > 9) throw new Error('最多 9 个会话');

        const rawMax = Number(args?.max_chars);
        const maxChars = Number.isFinite(rawMax) ? Math.min(600, Math.max(60, Math.round(rawMax))) : 200;
        const rawTh = Number(args?.threshold);
        const threshold = Number.isFinite(rawTh) ? Math.min(0.9, Math.max(0.1, rawTh)) : 0.35;

        // 标题读不到不算失败，退回短 id
        const titles = new Map();
        try {
          const observed = await ctx.sessionQuery.readTitleSnapshots(ids);
          for (const item of observed) {
            const t = item?.status === 'fulfilled' ? item.value?.title?.title : '';
            if (t) titles.set(item.sessionId, t);
          }
        } catch { /* 退回短 id */ }

        // 类型标记（P2）：子代理也是「会话」，光列「标题（短id）」会让人以为这是 N 个「我」。
        // 为什么用**一次 listSessions** 建 id→kind 映射，而不是每个 id 各打一次 inspectSession：
        //   · inspect 是逐条 RPC，最多 9 个 id 就是 9 次；listSessions 一次就够。
        //   · listSessions 返回的 header 正是 kindOfSession 的判据（origin==='subagent'、
        //     bridge-probe- 前缀 / 配置里的 probeSlots），判据一条没变，只是拿来复用。
        // 读不到就整张映射留空 → 下面不标类型；类型是装饰，不该把整份汇总拖死。
        const kindById = new Map();
        try {
          if (typeof ctx.sessionQuery?.listSessions === 'function') {
            for (const rec of (await ctx.sessionQuery.listSessions()) ?? []) {
              const hid = rec?.header?.id;
              if (hid) kindById.set(String(hid), kindOf(rec.header));
            }
          }
        } catch { /* 读不到就不标类型 */ }
        /** 「标题（短id）· 子代理」——只有手和探针才加尾巴，会话保持原样。 */
        const labelWithKind = (a) => {
          const k = kindById.get(String(a?.id ?? ''));
          return k === 'subagent' || k === 'probe' ? `${labelOf(a)} · ${KIND_LABEL[k]}` : labelOf(a);
        };

        const answers = [];
        // 读不到的会话（已删除 / 不可投）记成「缺席」，不让它把整份汇总拖死。
        // DISCUSS 协议里缺席是正常结局，主脑要的正是「谁没交卷」。
        const unreadable = [];
        for (const id of ids) {
          let surface;
          try {
            surface = await ctx.sessionQuery.readSurface(id);
          } catch (e) {
            unreadable.push({ id, reason: String(e?.message ?? e).slice(0, 80) });
            answers.push({ id, title: titles.get(id) || '', text: '', chars: 0 });
            continue;
          }
          const turns = (surface?.events ?? [])
            .map(eventToTurn)
            .filter((t) => t && t.text && t.role === 'assistant');
          const last = turns[turns.length - 1];
          // chars 记原文长度（去掉连续空白后的真实字数），不是截断后的长度——
          // 否则 max_chars=100 时 300 字的回答会被报成「100 字」，读的人以为它就这么短。
          const raw = String(last?.text ?? '').replace(/\s+/g, ' ').trim();
          answers.push({
            id,
            title: titles.get(id) || '',
            // full 只用于比对，text 只用于显示。
            // 2026-11-28 审计实测：拿截断后的 text 去比，「前缀相同、结论相反」的两份长回答
            // Jaccard 会从 0.947 变成 1.000；而且结论那句（带「不」）在 200 字外被切掉，
            // 否定词兜底也一起失效——于是它们被当成完全一致的「共识」。比对一律用 full。
            full: raw,
            text: raw ? clip(raw, maxChars) : '',
            chars: raw.length,
          });
        }

        const usable = answers.filter((a) => a.text);
        if (usable.length < 2) {
          const missing = unreadable.length
            ? `（读不到：${unreadable.map((u) => `${shortId(u.id)}：${u.reason}`).join('、')}）`
            : '';
          throw new Error(`有回答的会话不足两个，没法比${missing}`);
        }

        // 贪心分组：和组里任意一份够像，就并进那一组
        // ⚠ 判「像」用 full（全文），不用 text（截断后）——见上面 answers.push 处的实测。
        const groups = [];
        for (const a of usable) {
          let placed = false;
          for (const g of groups) {
            if (g.some((m) => jaccard(m.full, a.full) >= threshold)) {
              g.push(a);
              placed = true;
              break;
            }
          }
          if (!placed) groups.push([a]);
        }

        /** 组里只要出现「有人说『不』、有人没说」，就标出来交给主脑复核 */
        const risky = (g) => g.some((m, i) => g.slice(i + 1).some((n) => negationDiffers(m.full, n.full)));

        const lines = [`共 ${usable.length} 份（相似度阈值 ${threshold}）：`];
        if (dupCount > 0) lines.push(`（去掉了 ${dupCount} 个重复 id）`);
        // 开头只报清单，正文留给下面的共识/分歧。
        // 不然全分歧时同一段话会重复列两遍，白烧 token —— 跟「别把主脑撑爆」正好相反。
        usable.forEach((a, i) => lines.push(`${i + 1}. ${labelWithKind(a)}（${a.chars} 字）`));
        // 同一张映射顺手给出「几份来自手」——零额外 RPC，主脑一眼能看出这不是 N 个「我」。
        const handCount = usable.filter((a) => kindById.get(String(a.id)) === 'subagent').length;
        if (handCount) {
          lines.push(`（其中 ${handCount} 份来自子代理（手）—— 一次性的手，跑完就收，不是另一个我）`);
        }

        const shared = groups.filter((g) => g.length >= 2);
        const alone = groups.filter((g) => g.length === 1);

        if (shared.length) {
          lines.push('', '共识（说法相近的）：');
          shared.forEach((g) => {
            const isRisky = risky(g);
            const warn = isRisky ? '  ⚠ 组内否定词不一致，可能其实是相反意见，请复核' : '';
            lines.push(`· ${g.length} 份 ${g.map(labelWithKind).join(' / ')}：${clip(g[0].full, maxChars)}${warn}`);
            // 2026-11-28 审计：⚠ 只喊一声没用——分歧常常压在「结论」那句，而正文被
            // max_chars 截掉了，读的人看不见到底哪里相反。
            // 2026-11-29 复核：只在 risky 时补结尾不够——「两边都有『不』」的漏报会连
            // 结尾一起吞掉（正文只剩相同的前缀）。所以**共识组一律**给每份的结尾一句：
            // 结尾 60 字比 ⚠ 更可靠，而且不需要先判定 risky 才生效。
            if (g.length >= 2) {
              g.forEach((m) => lines.push(`    · ${labelWithKind(m)} 结尾：…${String(m.full).slice(-60)}`));
            }
          });
        }
        if (alone.length) {
          lines.push('', '分歧（各自独立）：');
          alone.forEach((g) => {
            const m = g[0];
            lines.push(`· ${labelWithKind(m)}：${m.text}`);
            // 2026-11-29 砚儿复核：结尾 60 字只补给了共识组 —— 分歧组同样会被 max_chars
            // 截掉结论，同一个坑在两处。截断过就补结尾。
            if (String(m.full).length > maxChars) {
              lines.push(`    · ${labelWithKind(m)} 结尾：…${String(m.full).slice(-60)}`);
            }
          });
        }

        const skipped = answers.length - usable.length;
        if (skipped > 0) {
          const why = unreadable.length
            ? `；读不到：${unreadable.map((u) => `${shortId(u.id)}（${u.reason}）`).join('、')}`
            : '';
          lines.push('', `（${skipped} 个会话没有回答，已跳过${why}）`);
        }

        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Synthesize answers', kind: 'other' }),
    }));

    // ---- bridge_plan ----
    disposers.push(ctx.tools.register({
      name: 'bridge_plan',
      description: [
        'A tiny project board for splitting a big job across sessions.',
        'add: create a task — task required; owner must come with owner_kind; optional deps, status, note.',
        'update: change status, task, owner, note or deps; self-dependency and cycles are rejected.',
        'list: show the board grouped by status, what can start right now, and any dependency that no longer exists.',
        'remove: delete a task — refused while another task still depends on it.',
        'dump: print the whole board as JSON. restore: rebuild it from that JSON — it refuses unless the board is empty.',
        'It only records who owns what and how far it got; it never dispatches anything by itself.',
        'It is a SCRATCHPAD: memory only, cleared when DSH restarts (dump before restarting, restore after).',
        'For work that should actually run, use the driver plugin (dsh-shiori-driver, today.json) — that is the only real task board. Never write the same task to both.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'list', 'remove', 'dump', 'restore'] },
          id: { type: 'string', description: 'Task id such as p1. Required for update and remove.' },
          task: { type: 'string', description: 'What needs doing. Required for add.' },
          owner: {
            type: 'string',
            description: 'Who owns it, as an id or name. Must be paired with owner_kind.',
          },
          owner_kind: {
            type: 'string',
            enum: ['session', 'subagent', 'preset', 'human'],
            description:
              'What the owner string refers to. Required whenever owner is given, so a session id can never be mistaken for a preset name.',
          },
          status: {
            type: 'string',
            enum: ['todo', 'doing', 'blocked', 'done'],
            description: 'Task status. Defaults to todo on add.',
          },
          deps: {
            type: 'array',
            items: { type: 'string' },
            description: 'Ids of tasks that must finish before this one starts.',
          },
          note: { type: 'string', description: 'Free-form note, e.g. why it is blocked.' },
          data: {
            type: 'string',
            description:
              'For restore only: the JSON that action:"dump" printed. Restore refuses to run unless the board is empty.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        const action = String(args?.action ?? '').trim();

        if (action === 'add') {
          const task = String(args?.task ?? '').trim();
          if (!task) throw new Error('add 需要 task');

          // owner 必须带类型，不许裸着进来
          // ⚠️ 故意**不校验** owner 存不存在（尤其 owner_kind=session）：plan 是 scratchpad，
          //    允许先记一个还没创建的 id（先排活、后开会话）。现状只在 list 时尽力标注。
          const owner = String(args?.owner ?? '').trim();
          const ownerKind = String(args?.owner_kind ?? '').trim();
          if (owner && !OWNER_KINDS.includes(ownerKind)) {
            throw new Error(
              `给了 owner 就必须同时给 owner_kind（${OWNER_KINDS.join(' / ')}）——` +
              `不然将来分不清这个值是会话 id 还是 preset 名。`,
            );
          }
          if (!owner && ownerKind) throw new Error('给了 owner_kind 却没有 owner');

          // deps 去重（写两遍不该打印两遍）；非数组直接拒绝，不静默当空
          if (args?.deps !== undefined && !Array.isArray(args.deps)) {
            throw new Error('deps 必须是数组（例如 ["p1","p2"]）');
          }
          const deps = [
            ...new Set((Array.isArray(args?.deps) ? args.deps : []).map((d) => String(d).trim()).filter(Boolean)),
          ];
          const missing = deps.filter((d) => !PLANS.has(d));
          if (missing.length) throw new Error(`依赖的任务不存在：${missing.join(', ')}`);

          // status 不再静默吞掉：传了就必须是合法值，并且真的用上
          let status = 'todo';
          if (args?.status !== undefined) {
            const want = String(args.status).trim();
            if (!PLAN_STATUSES.includes(want)) throw new Error(`status 只能是 ${PLAN_STATUSES.join(' / ')}`);
            status = want;
          }

          const id = `p${++planSeq}`;
          PLANS.set(id, {
            id,
            task,
            owner,
            owner_kind: owner ? ownerKind : '',
            status,
            deps,
            note: String(args?.note ?? '').trim(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          // 和 update 用同一条判据：标 done 但前置没完成，要吭声
          const addWarnings = [];
          if (status === 'done') {
            const pending = deps.filter((d) => PLANS.get(d)?.status !== 'done');
            if (pending.length) addWarnings.push(`前置 ${pending.join(', ')} 还没完成就标了 done`);
          }

          return {
            summary:
              `已建 ${id}（${status}）：${clip(task, 60)}` +
              `${deps.length ? `（依赖 ${deps.join(', ')}）` : ''}` +
              `${owner ? ` · ${ownerKind}:${owner}` : ''}` +
              (addWarnings.length ? `\n⚠ ${addWarnings.join('；')}` : ''),
          };
        }

        if (action === 'update') {
          const id = String(args?.id ?? '').trim();
          const item = PLANS.get(id);
          if (!item) throw new Error(`没有 ${id} 这个任务`);

          // ⚠️ 先全部校验，一个不过就一个都不改。
          // 豆包 v0.7.1 复核抓到的「报错了却已经改了一半」就是原来的写法：
          // status / owner / note / task 先落盘了，最后才查 deps 成环，一抛错，前面全白改。
          let nextStatus = item.status;
          let nextOwner = item.owner;
          let nextOwnerKind = item.owner_kind;
          let nextNote = item.note;
          let nextTask = item.task;
          let nextDeps = item.deps;

          if (args?.status !== undefined) {
            const raw = String(args.status).trim();
            if (!PLAN_STATUSES.includes(raw)) throw new Error(`status 只能是 ${PLAN_STATUSES.join(' / ')}`);
            nextStatus = raw;
          }

          // 只给 owner_kind 不给 owner，等于「说了没做」——也拒绝
          if (args?.owner_kind !== undefined && args?.owner === undefined) {
            throw new Error('只给 owner_kind 没给 owner —— 想换类型就得连 owner 一起给');
          }

          if (args?.owner !== undefined) {
            const raw = String(args.owner).trim();
            if (!raw) {
              nextOwner = '';
              nextOwnerKind = '';
            } else {
              const kind = String(args?.owner_kind ?? item.owner_kind ?? '').trim();
              if (!OWNER_KINDS.includes(kind)) {
                throw new Error(`改了 owner 就要给 owner_kind（${OWNER_KINDS.join(' / ')}）`);
              }
              nextOwner = raw;
              nextOwnerKind = kind;
            }
          }

          if (args?.note !== undefined) nextNote = String(args.note).trim();

          if (args?.task !== undefined) {
            const raw = String(args.task).trim();
            if (!raw) throw new Error('task 不能改成空字符串');
            nextTask = raw;
          }

          // deps 现在真的能改（以前 schema 留着它、execute 静默忽略——最坏的一种谎）
          if (args?.deps !== undefined) {
            // 非数组绝不能被当成「空数组」——那会把整张依赖图悄悄抹平。这是静默破坏，比报错坏得多。
            if (!Array.isArray(args.deps)) {
              throw new Error(
                'deps 必须是数组（例如 ["p1","p2"]）；传成别的东西会把原有依赖清空，所以这里直接拒绝',
              );
            }
            const rawDeps = [
              ...new Set(args.deps.map((d) => String(d).trim()).filter(Boolean)),
            ];
            const missing = rawDeps.filter((d) => !PLANS.has(d));
            if (missing.length) throw new Error(`依赖的任务不存在：${missing.join(', ')}`);
            if (rawDeps.includes(id)) throw new Error('任务不能依赖自己');
            // 顺着依赖往下走，能走回自己就是成环。带上路径，报错才看得懂。
            const seen = new Set();
            const stack = rawDeps.map((d) => ({ cur: d, path: [d] }));
            while (stack.length) {
              const { cur, path } = stack.pop();
              if (cur === id) throw new Error(`会形成循环依赖：${[id, ...path].join(' → ')}`);
              if (seen.has(cur)) continue;
              seen.add(cur);
              const node = PLANS.get(cur);
              if (node && Array.isArray(node.deps)) {
                for (const d of node.deps) stack.push({ cur: d, path: [...path, d] });
              }
            }
            nextDeps = rawDeps;
          }

          // ── 全部校验通过，到这里才落盘（要么全改，要么一点都不改）──
          item.status = nextStatus;
          item.owner = nextOwner;
          item.owner_kind = nextOwnerKind;
          item.note = nextNote;
          item.task = nextTask;
          item.deps = nextDeps;
          item.updatedAt = Date.now();

          // done 的警告用落盘后的最终状态算，这样 add 和 update 走同一条判据
          const warnings = [];
          if (item.status === 'done') {
            const pending = item.deps.filter((d) => PLANS.get(d)?.status !== 'done');
            if (pending.length) warnings.push(`前置 ${pending.join(', ')} 还没完成就标了 done`);
          }

          const who = item.owner ? ` · ${item.owner_kind}:${item.owner}` : '';
          return {
            summary:
              `已更新 ${id}：${item.status}${who}${item.deps.length ? ` · 依赖 ${item.deps.join(',')}` : ''}` +
              (warnings.length ? `\n⚠ ${warnings.join('；')}` : ''),
          };
        }

        if (action === 'remove') {
          const id = String(args?.id ?? '').trim();
          if (!PLANS.has(id)) throw new Error(`没有 ${id} 这个任务`);
          // 豆包 v0.7 复核 A3：删掉还在被依赖的任务，依赖方会永久卡死且一声不吭。
          // 宁愿拒绝，也不留一个看不见的死结。
          const dependents = [...PLANS.values()].filter((r) => r.deps.includes(id));
          if (dependents.length) {
            throw new Error(
              `不能删 ${id}：还有 ${dependents.length} 个任务在等它（${dependents.map((d) => d.id).join(', ')}）。` +
              `先把它们的 deps 改掉，或者从叶子往根一个个删。`,
            );
          }
          PLANS.delete(id);
          return { summary: `已删 ${id}` };
        }

        // ---- dump：把看板吐成 JSON，重启后可以贴回来 ----
        if (action === 'dump') {
          if (PLANS.size === 0) return { summary: '{"version":1,"seq":0,"tasks":[]}  ← 看板是空的' };
          const payload = {
            version: 1,
            seq: planSeq,
            tasks: [...PLANS.values()].map((r) => ({
              id: r.id,
              task: r.task,
              owner: r.owner,
              owner_kind: r.owner_kind,
              status: r.status,
              deps: r.deps,
              note: r.note,
              createdAt: r.createdAt,
              updatedAt: r.updatedAt,
            })),
          };
          return { summary: JSON.stringify(payload, null, 2) };
        }

        // ---- restore：只在空看板上恢复，绝不覆盖已有的东西 ----
        if (action === 'restore') {
          if (PLANS.size > 0) {
            throw new Error(
              `看板里还有 ${PLANS.size} 个任务。restore 只在空看板上工作——` +
              `好过把正在用的看板悄悄换掉。要恢复请先 remove 清空。`,
            );
          }
          const raw = String(args?.data ?? '').trim();
          if (!raw) throw new Error('restore 需要 data（dump 打出来的那段 JSON）');

          let payload;
          try {
            payload = JSON.parse(raw);
          } catch (e) {
            throw new Error(`data 不是合法 JSON：${e?.message ?? e}`);
          }
          if (!payload || typeof payload !== 'object') throw new Error('data 必须是个对象');
          if (payload.version !== 1) throw new Error('data.version 必须是 1');
          if (!Array.isArray(payload.tasks)) throw new Error('data.tasks 必须是数组');

          // 先全部校验，一个不对就一个都不写（和 update 同一条规矩）
          const restored = [];
          const ids = new Set();
          for (const t of payload.tasks) {
            const tid = String(t?.id ?? '').trim();
            if (!/^p\d+$/.test(tid)) throw new Error(`任务 id 不合法：${JSON.stringify(t?.id)}`);
            if (ids.has(tid)) throw new Error(`任务 id 重复：${tid}`);
            ids.add(tid);

            const task = String(t?.task ?? '').trim();
            if (!task) throw new Error(`${tid} 的 task 是空的`);

            const status = String(t?.status ?? 'todo').trim();
            if (!PLAN_STATUSES.includes(status)) throw new Error(`${tid} 的 status 不合法：${status}`);

            const owner = String(t?.owner ?? '').trim();
            const ownerKind = String(t?.owner_kind ?? '').trim();
            if (owner && !OWNER_KINDS.includes(ownerKind)) {
              throw new Error(`${tid} 有 owner 但 owner_kind 不合法：${ownerKind || '(空)'}`);
            }

            const deps = [
              ...new Set((Array.isArray(t?.deps) ? t.deps : []).map((d) => String(d).trim()).filter(Boolean)),
            ];

            restored.push({
              id: tid,
              task,
              owner,
              owner_kind: owner ? ownerKind : '',
              status,
              deps,
              note: String(t?.note ?? ''),
              createdAt: Number(t?.createdAt) || Date.now(),
              updatedAt: Number(t?.updatedAt) || Date.now(),
            });
          }

          for (const r of restored) {
            const missing = r.deps.filter((d) => !ids.has(d));
            if (missing.length) throw new Error(`${r.id} 依赖的 ${missing.join(', ')} 不在这次 data 里`);
            if (r.deps.includes(r.id)) throw new Error(`${r.id} 依赖了自己`);
          }

          // 环检测：update 拦得住环，restore 也得拦——否则一段坏 JSON 能把整个看板锁死。
          // 而且要和 update 一样**带路径**报错：只说「p1 → … → p1」等于没说，
          // 得让人看见 p1 → p2 → p3 → p1 到底是哪条链。
          {
            const byId = new Map(restored.map((r) => [r.id, r]));
            for (const r of restored) {
              const seen = new Set();
              const stack = r.deps.map((d) => ({ cur: d, path: [d] }));
              while (stack.length) {
                const { cur, path } = stack.pop();
                if (cur === r.id) {
                  throw new Error(`data 里有循环依赖：${[r.id, ...path].join(' → ')}`);
                }
                if (seen.has(cur)) continue;
                seen.add(cur);
                const node = byId.get(cur);
                if (node && Array.isArray(node.deps)) {
                  for (const d of node.deps) stack.push({ cur: d, path: [...path, d] });
                }
              }
            }
          }

          // 全过了才落盘
          for (const r of restored) PLANS.set(r.id, r);
          const maxSeq = restored.reduce((m, r) => Math.max(m, Number(r.id.slice(1)) || 0), 0);
          planSeq = Math.max(Number(payload.seq) || 0, maxSeq);
          return { summary: `已恢复 ${restored.length} 个任务，下一个编号是 p${planSeq + 1}` };
        }

        if (action !== 'list') throw new Error(`不认识的 action：${action}`);

        if (PLANS.size === 0) return { summary: '看板是空的。用 action:"add" 建第一个任务。' };

        const weight = { doing: 0, todo: 1, blocked: 2, done: 3 };
        const rows = [...PLANS.values()].sort(
          (a, b) => weight[a.status] - weight[b.status] || a.createdAt - b.createdAt,
        );

        // ── owner 现状（只标能读到的，故意不做硬校验）──
        // plan 是 scratchpad：允许先记一个**还没创建**的会话 id（先排活、后开会话是正常用法），
        // 所以 add / update 时绝不校验 owner 存不存在 —— 那会把「记未来」变成写不进去。
        // 这里只在 list 时尽力补一句现状：
        //   · 读得到 header 且已归档      → 「该 owner 现在已归档」
        //   · 读得到 header 但不是会话    → 「该 owner 现在不是会话（子代理/探针）」
        //   · 读不到（还没建 / 服务坏了） → 静默。噪音不该盖过看板本身。
        const ownerNotes = new Map();
        const ownerIds = [
          ...new Set(rows.filter((r) => r.owner && r.owner_kind === 'session').map((r) => r.owner)),
        ];
        if (ownerIds.length) {
          const archInfo = await readArchived();
          await Promise.all(
            ownerIds.map(async (oid) => {
              let header;
              try {
                header = await ctx.sessionQuery.inspectSession(oid, (s) => s?.header ?? null);
              } catch {
                return; // 读不到 → 静默（多半是还没创建）
              }
              if (!header) return;
              if (archInfo.ids?.has?.(oid)) {
                ownerNotes.set(oid, '该 owner 现在已归档');
                return;
              }
              const k = kindOf(header);
              if (k !== 'session' && k !== 'unknown') {
                ownerNotes.set(oid, `该 owner 现在不是会话（${KIND_LABEL[k] ?? k}）`);
              }
            }),
          );
        }

        const lines = [`共 ${rows.length} 个任务：`];
        for (const r of rows) {
          const ownerNow = ownerNotes.get(r.owner);
          const owner = r.owner
            ? ` · ${r.owner_kind}:${r.owner}${ownerNow ? ` ⚠ ${ownerNow}` : ''}`
            : ' · (未指派)';
          const deps = r.deps.length ? ` · 依赖 ${r.deps.join(',')}` : '';
          const note = r.note ? ` · ${clip(r.note, 40)}` : '';
          lines.push(`[${r.status.padEnd(7)}] ${r.id} ${clip(r.task, 50)}${owner}${deps}${note}`);
        }

        const counts = {};
        for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
        lines.push('', `统计：${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join('  ')}`);

        // ready 分三段（豆包 v0.7 复核 B）：
        // 「依赖失效」和「依赖没做完」是两件事，以前都算成「没完成」，会让任务永久卡死还不吭声。
        const ready = [];
        const broken = [];
        for (const r of rows) {
          if (r.status === 'done') continue;
          const gone = r.deps.filter((d) => !PLANS.has(d));
          if (gone.length) {
            broken.push(`${r.id} 等不到 ${gone.join(',')}`);
            continue;
          }
          if (r.status === 'todo' && r.deps.every((d) => PLANS.get(d)?.status === 'done')) ready.push(r.id);
        }
        lines.push(`现在可以开动的：${ready.length ? ready.join(', ') : '(没有)'}`);
        if (broken.length) lines.push(`⚠ 依赖失效（前置已被删除）：${broken.join('；')}`);

        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Project board', kind: 'other' }),
    }));

    // ---- bridge_wake（B 的探针，只探不投）----
    //
    // 目标：验证「能不能把一个已经关掉的常驻会话重新拉起来」。
    // **这一步故意不投任何消息**——拉起和唤醒是两件事，先证明前者。
    //
    // 三条安全线：
    //   ① 给 session_id 时，只要它在 live 列表里就**拒绝**——绝不抢正在用的会话。
    //   ② 不给 session_id 时，自己造一个一次性的探针会话，用完就 dispose。
    //   ③ 无论成功失败，finally 里都要 dispose，不能留一个半死不活的会话。
    disposers.push(ctx.tools.register({
      name: 'bridge_wake',
      description: [
        'Probe whether a closed session can be brought back to life, and report exactly what happens.',
        'With no session_id: it creates a throwaway probe session, disposes it, resumes it, checks it is live, then disposes it again.',
        'With a session_id: it refuses while that session is live (never steal a session someone is using), otherwise resumes it.',
        'It never sends a message — this step only proves the resume path works.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: {
            type: 'string',
            description: 'Optional. Leave it out to run the self-contained probe on a throwaway session.',
          },
        },
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        // ⚠️ 用 agents 服务，不是 agentLoop：
        //   agentLoop.create() 返回的是 Agent（只有 id，**没有 dispose**）——v0.8.0 就栽在这，探针拉起来收不回去。
        //   agents.create() / agents.resume() 返回的是 AgentHandle，**能收走**。
        //   而且走 agents 的 resume 会经过 factory，preset 那层由它负责，不是我裸拉一个 agent 出来。
        const agentsSvc = ctx.get('agents');
        if (!agentsSvc || typeof agentsSvc.resume !== 'function') {
          throw new Error('拿不到 agents 服务，或者它没有 resume 方法');
        }

        const wanted = String(args?.session_id ?? '').trim();
        const target = wanted || `bridge-probe-${Date.now().toString(36)}`;
        const lines = [];

        // 唯一的安全闸：只要已经有活着的 agent，就绝不碰
        if (agentsSvc.get(target)) {
          throw new Error(`会话 ${target} 已经有活着的 agent——不抢正在用的会话。`);
        }

        const ac = new AbortController();
        let aborted = false;
        const timer = setTimeout(() => {
          aborted = true;
          ac.abort(new Error('bridge_wake 超过 30 秒'));
        }, 30000);

        let handle;
        try {
          if (!wanted) {
            lines.push(`目标：一次性探针会话 ${target}`);
            if (typeof agentsSvc.create !== 'function') throw new Error('agents 服务没有 create，造不了探针会话');
            handle = await agentsSvc.create({ sessionId: target, signal: ac.signal });
            lines.push(`  ① create：拿到 handle（agent=${handle?.agent?.id ?? '?'}）`);
            await handle.dispose();
            handle = undefined;
            if (agentsSvc.get(target)) throw new Error('dispose 之后它还在——停下来，这里有漏');
            lines.push('  ② dispose：已放下，并确认它不在 live');
          } else {
            lines.push(`目标：已存在的会话 ${target}（当前没有活 agent）`);
          }

          // resume 只走 factory：不传 setup 拉起来的就是一个**裸 agent**，
          // 没有这个会话原本的 preset（工具集、提示词组合都会缺）。
          //
          // preset 名字在 header 上 —— observeSession 的 observation.header.agentPreset。
          // ⚠️ 不要走 observation.projections：SessionProjectionMap 是个空接口，里面没有这个字段。
          const presetsSvc = ctx.get('agentPresets');
          let presetId = null;
          let presetErr = '';
          let obsHeader = null;
          let obs;

          // ⚠️ observeSession 返回的是 **caller-owned lease** —— 必须释放。
          // 不释放，就是每跑一次 bridge_wake 攒一份 prepared-session。
          // 这和 v0.8.0 那次「探针拉起来收不回去」是同一类错：拿了别人的东西不还。
          try {
            obs = await ctx.sessionQuery.observeSession(target, { signal: ac.signal });
            obsHeader = obs?.header ?? null;
            presetId = obsHeader?.agentPreset ?? null;
          } catch (err) {
            presetErr = err?.message ?? String(err);
          } finally {
            try {
              obs?.[Symbol.dispose]?.();
            } catch {
              /* 释放本身失败，不该盖住主流程的结果 */
            }
          }
          if (!presetsSvc && !presetErr) presetErr = '没有 agentPresets 服务';

          // ⚠️ 刀 P2-5：读不到 header 就是「认不出它是什么」——不许 fail-open 往下 resume。
          //    以前这里只把错记进 presetErr，接着 origin 是空串、origin==='subagent' 不成立，照样拉起来。
          if (!obsHeader) {
            throw new Error(
              `读不到 ${target} 的 header（${presetErr || 'observeSession 没返回 header'}）—— 认不出它是什么，不拉。`,
            );
          }

          // 子代理会话是「手」，不是「另一个我」；探针槽位也不是会话（和 plan_run 齐口径）。
          // 判据用 kindOf：它认得配置里的自定义 probeSlots，不只看前缀（刀 P1-1）。
          // ⚠️ 只对**人点名要拉的那个会话**判：不给 session_id 时下面自己造的临时探针
          //    本来就该叫 bridge-probe-*，不能被自己的判据挡掉。
          if (wanted) {
            const targetKind = kindOf(obsHeader);
            if (targetKind === 'subagent') {
              throw new Error(`${target} 是子代理会话（origin=subagent），不是顶层自我，不拉它。`);
            }
            if (targetKind === 'probe') {
              throw new Error(`${target} 是探针槽位，不是真会话 —— 要投探针请用 bridge_probe_turn。`);
            }
          }

          // 双保险：agents / sessions 两边都查一遍，别留 live 窗口
          if (ctx.sessions.get(target)) {
            throw new Error(`会话 ${target} 在 sessions 里还活着——不抢正在用的。`);
          }

          // setup 里只收集，不直接写 lines —— 否则它会跑到 ③ resume 前面，
          // 读起来像「还没拉起就挂上了」。
          let setupNote = '';
          handle = await agentsSvc.resume({
            resumeSessionId: target,
            signal: ac.signal,
            // 只有真读到 preset、服务也在，才挂 setup；否则保持裸的，但时间线必须说清楚
            setup:
              presetId && presetsSvc
                ? async (agentCtx) => {
                    try {
                      const bound = await presetsSvc.mount(agentCtx, presetId);
                      setupNote = `已挂 preset「${bound?.id ?? presetId}」`;
                    } catch (err) {
                      // mount 失败 = 起得来但没穿衣服，不比「拉不起来」轻
                      setupNote = `**挂载失败：${err?.message ?? err}**`;
                    }
                  }
                : undefined,
          });
          const alive = agentsSvc.get(target);
          lines.push(`  ③ resume：拿到 handle（agent=${handle?.agent?.id ?? '?'}）`);
          lines.push(
            `  · 会话记的 preset：${presetId ?? (presetErr ? `读不到（${presetErr}）` : '(无)')}`,
          );
          lines.push(
            `  · setup：${
              presetId && presetsSvc
                ? setupNote || '已传，但 setup 回调没跑（**不对劲**）'
                : '**没传 → 这是裸 agent**'
            }`,
          );
          lines.push(`  ④ 现在 live：${alive ? '是' : '否'}`);
          if (wanted) {
            // 这条必须写在明处：拉起一个真实会话不是「看一眼」，它会落笔。
            lines.push('  ⚠️ 这是写操作：resume 会给未闭合轮次 append closers，会话 mtime 必变。');
          } else {
            // 无参也不是「无痕」：探针会话会留在持久化里，而且没有 delete 能清掉它。
            lines.push(
              `  ⚠️ 这是写操作：已经在持久化里留下一个 ${target} 空会话——SessionPersistence 没有 delete，清不掉，别频繁跑。`,
            );
          }
          lines.push('');
          lines.push(
            alive
              ? '结论：**拉起这条路通**。下一步才是「投一条话，看它会不会自己动」——那步还没试过。'
              : '结论：resume 返回了，但没进 live。**没通**，得再看。',
          );
        } catch (err) {
          // 不 throw：失败也要把整条时间线交出去，不能一报错就什么都不说
          lines.push(`  ✗ 中断：${err?.message ?? err}`);
          if (aborted) lines.push('  （是那个 30 秒超时触发的 abort）');
        } finally {
          clearTimeout(timer);
          if (handle) {
            try {
              await handle.dispose();
              lines.push('  ⑤ dispose：已放下');
            } catch (err) {
              lines.push(`  ⑤ dispose 失败：${err?.message ?? err}`);
            }
          }
          lines.push(`  ⑥ 回读 live：${agentsSvc.get(target) ? '还在（不对）' : '不在（对）'}`);
        }

        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Wake probe', kind: 'other' }),
    }));

    // ── bridge_probe_turn：投一句话，看它会不会自己动 ────────────────────────────
    // 只在自己造的一次性探针上投；永远 dispose；写操作会留痕，明说。
    //
    // 查到的事实（别再凭印象改）：
    //   · Agent 只有 { id }，没有 send/followup
    //   · agentLoop 只有 create/createAgent/resume，没有投话入口
    //   · sessionController 才是正门：prompt / wait / cancel / state
    //   · sessionController 是 Remote 服务 —— 不进 inject，用 ctx.get
    // ⚠️ 2026-11-28 审计：这两个 register 原先**没进 disposers**，插件重载时
    //    （ctx.effect 重跑）旧工具注销不掉，会留下幽灵工具。补上。
    disposers.push(ctx.tools.register({
      name: 'bridge_probe_turn',
      description:
        '在探针槽位上投一句话，看它会不会自己跑一轮。槽位固定且可配置（probeSlots），同一个槽位反复复用，不再每次凭空新建。resident=true 时跑完保留 agent（常驻，下次直接投，省一次 resume）；默认 false = 跑完放下。⚠️ 写操作：槽位会话会留在磁盘上（清不掉），但总数封顶在槽位数。',
      parameters: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: '要投的话。默认「只回复「收到」，不要调用任何工具、不要读写文件。」',
          },
          timeout_ms: {
            type: 'number',
            description: '等它到 idle 的上限，默认 60000，夹 10000–180000。',
          },
          resident: {
            type: 'boolean',
            description:
              '常驻：跑完不 dispose，agent 留在内存里，下次投这个槽位直接用它（省一次 resume）。默认 false = 跑完放下。要放下常驻，下一次传 resident=false 即可。',
          },
        },
        additionalProperties: false,
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        const sc = ctx.get('sessionController');
        if (!sc) {
          throw new Error('没有 sessionController——bridge_probe_turn 单独失效，其余工具照常。');
        }
        const agentsSvc = ctx.get('agents');
        if (!agentsSvc) throw new Error('没有 agents 服务——bridge_probe_turn 用不了。');

        const msg =
          typeof args?.message === 'string' && args.message.trim()
            ? args.message
            : '只回复「收到」，不要调用任何工具、不要读写文件。';
        const rawTimeout = Number(args?.timeout_ms);
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(180000, Math.max(10000, Math.round(rawTimeout)))
          : 60000;
        /** 常驻：true = 跑完不 dispose，留着下次直接投 */
        const resident = args?.resident === true;

        const rand = Math.random().toString(36).slice(2, 8);
        // 槽位复用：常驻槽位优先（省一次 resume）；其次不 live 的；全在跑就用第一个。
        let liveIds;
        try {
          liveIds = new Set(ctx.sessions.list().map((s) => s.id));
        } catch {
          liveIds = new Set();
        }
        const residentSlot = probeSlots.find((id) => RESIDENT.has(id));
        const target =
          residentSlot ?? probeSlots.find((id) => !liveIds.has(id)) ?? probeSlots[0];

        // ⓪ 这次不要常驻、却还留着上次的 handle → 先放下（桥只放自己拉起的）
        const notice = [];
        if (!resident && RESIDENT.has(target)) {
          const kept = RESIDENT.get(target);
          RESIDENT.delete(target);
          try {
            await kept?.dispose?.();
            notice.push(`  ⓪ 放下上一次的常驻 agent（${target}）`);
          } catch (err) {
            notice.push(`  ⓪ 放下上一次的常驻失败：${err?.message ?? err}`);
          }
        }

        const ac = new AbortController();
        let aborted = false;
        const timer = setTimeout(() => {
          aborted = true;
          ac.abort(new Error('bridge_probe_turn 外层超时'));
        }, timeoutMs + 30000);

        const lines = [...notice];
        let handle;
        let beforeCursor = -1;

        try {
          // ① 造一条一次性的探针。
          //    ⚠️ meta.cwd 必须给：不给的话这条 session 在 workspace 维度上是「无主」的，
          //    sessionController 会直接判 session not found —— v0.8.6 第一跑就死在这。
          const wdSvc = ctx.get('workingDirectory');
          // 兜底用进程 cwd，不写死开发机路径（发布卫生：源码里不留本机路径）。
          const cwd = wdSvc?.defaultDirectory ?? process.cwd();
          const presetsSvc = ctx.get('agentPresets');
          const modelSvc = ctx.get('agentDefaultModel');

          // 模型不传 = 用默认路由；能读到时带上，免得探针落到某条没配的路由
          let agentOptions;
          try {
            const sel = modelSvc?.currentSelection();
            if (sel?.provider && sel?.model) {
              agentOptions = { provider: sel.provider, model: sel.model };
            }
          } catch {
            /* 读不到就让它用默认，不阻塞 */
          }

          // 槽位已经在磁盘上 → 直接复用，不新建（同 id create 会失败）。
          // 只有全新的槽位才走 create。
          const existing = new Set(
            (await ctx.sessionQuery.listSessions()).map((r) => r.header.id),
          );
          if (existing.has(target)) {
            lines.push(`目标：探针槽位 ${target}（复用已有会话，不新建）`);
            // ⚠️ 磁盘上有 ≠ 活着。2026-11-29 实测：只往队列投、不 resume，
            //    turn 会立刻以 blocked 结束，表现成「投了没回、idle 但没新记录」。
            if (agentsSvc.get(target)) {
              lines.push('  ① 复用：槽位已有活 agent，直接投');
            } else {
              if (!presetsSvc) throw new Error('没有 agentPresets，不能挂 preset（fail closed）');
              let presetId = null;
              try {
                presetId =
                  (await ctx.sessionQuery.inspectSession(target, (s) => s.header))?.agentPreset ??
                  null;
              } catch {
                /* 读不到就用默认 preset，别为此不跑 */
              }
              lines.push(
                `  ① 复用：槽位没有活 agent → 先 resume（preset=${presetId ? `「${presetId}」` : '默认'}）`,
              );
              handle = await agentsSvc.resume({
                resumeSessionId: target,
                signal: ac.signal,
                setup: async (agentCtx) => {
                  if (presetId) await presetsSvc.mount(agentCtx, presetId);
                  else await presetsSvc.mount(agentCtx);
                },
              });
              lines.push(
                `  · resume 拿到 handle（agent=${handle?.agent?.id ?? '?'}）  live=${agentsSvc.get(target) ? '是' : '否'}`,
              );
            }
          } else {
            handle = await agentsSvc.create({
              sessionId: target,
              agentOptions,
              meta: { cwd },
              // 默认 preset：不传 id = 用当前默认。
              // ⚠️ 挂不上要 **fail closed**：宁可不跑，也不要一个「看起来拉起、其实没穿衣服」的探针。
              setup: async (agentCtx) => {
                if (!presetsSvc) throw new Error('没有 agentPresets，不能挂 preset（fail closed）');
                await presetsSvc.mount(agentCtx);
              },
              signal: ac.signal,
            });
            const agentId = handle?.agent?.id ?? '?';
            lines.push(`目标：探针槽位 ${target}（新建）`);
            lines.push(`  ① create：拿到 handle（agent=${agentId}）  cwd=${cwd}`);
          }

          // ② 投前状态：记 cursor —— 后面全靠它判断「有没有新东西」。
          //    ⚠️ cursor = -1 是空会话的合法值，不是错误；
          //    只有「根本读不到 cursor」（typeof !== 'number'）才判这一跑不算数。
          const st0 = await sc.state({ sessionId: target }, ac.signal);
          if (typeof st0?.cursor === 'number') {
            beforeCursor = st0.cursor;
            lines.push(`  ② 投前：cursor=${beforeCursor}  running=${st0.running}`);
          } else {
            throw new Error('拿不到 beforeCursor（state.cursor 不是数字），这一跑不算数，不做判定');
          }

          // ③ 投话：queue = 排队下一轮（steer 是插进正在跑的一步改方向，空探针用不上）
          //    requestId 是幂等键，每次必须新造；同一个 id 重投会被吞掉。
          const requestId = `bridge-probe-${Date.now().toString(36)}-${rand}`;
          await sc.prompt(
            {
              requestId,
              sessionId: target,
              mode: 'queue',
              content: [{ type: 'text', text: msg }],
            },
            ac.signal,
          );
          recordDelivered({
            sid: target,
            kind: 'probe',
            requestId,
            cursorBefore: beforeCursor,
            preview: msg,
          });
          lines.push(`  ③ prompt（queue）：已接受  requestId=${requestId}`);
          lines.push(`  · 投的原文：「${msg}」`);

          // ④ 等它到 idle。
          //    afterSeq 只筛 output.records，**不控制 wait 什么时候停** ——
          //    所以 wait 返回 idle 不等于它真跑过，必须再看有没有新记录。
          const waited = await sc.wait(
            { sessionId: target, timeoutMs, afterSeq: beforeCursor, maxMessages: 5 },
            ac.signal,
          );
          const reason = waited?.reason ?? '?';
          const st = waited?.state ?? {};
          const records = Array.isArray(waited?.output?.records) ? waited.output.records : [];
          const fresh = records.filter(
            (r) => r?.event && typeof r.event.seq === 'number' && r.event.seq > beforeCursor,
          );
          const assistantFresh = fresh.filter((r) => r?.event?.type === 'assistant/message');
          const cursorAdvanced = typeof st.cursor === 'number' && st.cursor > beforeCursor;
          lines.push(
            `  ④ wait：reason=${reason}  cursor=${st.cursor}${cursorAdvanced ? '（前进了）' : '（没动）'}  running=${st.running}  ` +
              `新记录=${fresh.length}（其中 assistant/message=${assistantFresh.length}）`,
          );

          // ⑤ 判据：**只认 assistant/message**。
          //    reason === 'idle' 但一条 assistant/message 都没有 = 没证明它跑过。
          //    cursor 前进只说明「有东西被写了」——可能只有 user/message（就是我投进去那句）。
          //    cursorAdvanced / running 都只作旁证，不参与判定。
          if (reason === 'idle' && assistantFresh.length > 0) {
            lines.push('  ⑤ 结论：**它真的跑了一轮**（idle + 有新的 assistant/message）');
          } else if (reason === 'idle') {
            lines.push('  ⑤ 结论：**没证明它跑过**（idle 但没有任何新的 assistant/message）——不算成功');
          } else if (reason === 'input-required') {
            lines.push('  ⑤ 结论：它停在等输入，不是跑完。**不自动答**，直接放下');
          } else if (reason === 'timeout') {
            lines.push(`  ⑤ 结论：**超时**（${timeoutMs}ms 内没到 idle）——不重试`);
          } else {
            lines.push(`  ⑤ 结论：意料外的停止原因 ${reason}`);
          }

          // 它说了什么：只摘 assistant 的 text block，摘不到就只报条数
          if (assistantFresh.length > 0) {
            const texts = [];
            for (const r of assistantFresh) {
              const blocks = r?.event?.data?.message?.content;
              if (!Array.isArray(blocks)) continue;
              for (const b of blocks) {
                if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                  texts.push(b.text.trim());
                }
              }
            }
            if (texts.length > 0) lines.push(`  · 它说：「${clip(texts.join(' / '), 200)}」`);
            else lines.push('  · 有 assistant/message，但正文没摘到（结构跟预期不一样，只报了条数）');
          }
        } catch (err) {
          const code = err?.code ?? '';
          if (code === 'session/wait-timeout') {
            lines.push('  ✗ wait 超时（session/wait-timeout），按 timeout 报，不重试');
          } else {
            lines.push(`  ✗ 中断：${err?.message ?? err}`);
          }
          if (aborted) lines.push('  （外层超时触发的 abort）');
        } finally {
          clearTimeout(timer);
          if (handle) {
            if (resident) {
              // 常驻：不 dispose，记进档案 —— 下次 resident=false 时由桥自己放下
              const stale = RESIDENT.get(target);
              if (stale && stale !== handle) {
                // 档案里那条是更早的 handle（对应 agent 已被外部放下）—— 先收掉，别泄漏
                try {
                  await stale.dispose?.();
                } catch {
                  /* 早就死了，收不掉不算错 */
                }
              }
              RESIDENT.set(target, handle);
              lines.push('  ⑥ 常驻：**不 dispose**（agent 留在内存里，下次投这个槽位直接用它）');
              lines.push('  · 要放下：下一次传 resident=false 再投一次');
            } else {
              try {
                await handle.dispose();
                lines.push('  ⑥ dispose：已放下');
              } catch (err) {
                lines.push(`  ⑥ dispose 失败：${err?.message ?? err}`);
              }
            }
          }
          const stillLive = agentsSvc.get(target);
          if (!stillLive) {
            lines.push('  ⑦ 回读 live：不在（对）');
          } else if (resident) {
            lines.push('  ⑦ 回读 live：在（常驻，符合预期）');
          } else if (handle) {
            // dispose 了却还在 —— 这才是真问题，摆出来查
            lines.push(
              `  ⑦ 回读 live：**⚠ handle 已 dispose 但 agent 还在**  ` +
                `handle.agent.id=${handle?.agent?.id ?? '?'}  agents.get(target).id=${stillLive?.id ?? '?'}`,
            );
          } else {
            // 不是这次拉起的 agent（Agent 接口没有 dispose）—— 桥不碰别人的
            lines.push('  ⑦ 槽位本来就有活 agent —— 不是这次拉起的，桥不碰它');
          }
          lines.push(
            '  ⚠️ 这是写操作：探针留下一条非空 bridge-probe-* 会话，SessionPersistence 没有 delete，清不掉。',
          );
        }

        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Probe turn', kind: 'other' }),
    }));

    // ── bridge_plan_run：把一个已关闭的旧会话叫起来，交给它一件事 ──────────────
    // ⚠️ B 关闭：这个工具写出来，也不驱动真实会话，除非人点名。
    //
    // 设计稿 v0.4 的硬规矩：
    //   · 主脑 = currentInitiator() + agents.get(me.id) === me（initiator 只是归因）
    //   · 六条硬闸 T1–T6
    //   · preset 缺失直接拒（不允许裸跑）；header.cwd 缺失直接拒（不兜底）
    //   · 状态闸只查 running / queue / pendingInput —— **绝不查 active**（live 分支永远是 true）
    //   · IN_FLIGHT 在任何 await 之前 set，在 dispose 之后 delete
    //   · catch-all 也返回 refuse，绝不裸 throw
    //   · prompted 之后任何非正常退出，先 cancel 再 dispose

    // 读 header 后立刻还 lease —— bridge_wake 和 plan_run 共用
    async function observeOnce(sessionId, signal) {
      let obs;
      try {
        obs = await ctx.sessionQuery.observeSession(sessionId, { signal });
        return { header: obs.header, revision: obs.revision, source: obs.source };
      } finally {
        try {
          obs?.[Symbol.dispose]?.();
        } catch {
          /* 释放失败只记日志，不盖主流程 */
        }
      }
    }

    function refuse(reason, options = {}) {
      const { resumed = false, setupFailed = false, extra = {} } = options;
      let writeNote;
      if (setupFailed) {
        writeNote =
          '  ⚠️ 写操作：resume 已开始、**结果未知** —— mtime 可能已变，持久化里可能已有 closers。';
      } else if (resumed) {
        writeNote = '  ⚠️ 写操作：resume 已 append closers，mtime 已变；没有 prompt，没有新增轮次。';
      } else {
        writeNote = '  ⚠️ 这一跑没有任何写操作：没 resume、没 prompt、没改 mtime。';
      }
      return {
        summary: [
          '✗ 拒绝执行（B 保持关闭）',
          `  原因：${reason}`,
          ...Object.entries(extra).map(([k, v]) => `  ${k}：${v}`),
          '',
          writeNote,
        ].join('\n'),
      };
    }

    const hasItems = (v) => Array.isArray(v) && v.length > 0;

    // target -> requestId；只防同进程里两个主脑同时驱动同一目标
    const IN_FLIGHT = new Map();

    disposers.push(ctx.tools.register({
      name: 'bridge_plan_run',
      description:
        '把一个已关闭的旧会话叫起来，交给它一件事，等它做完。⚠️ B 关闭：只做设计验证，不驱动真实会话。写操作：resume 会改 mtime、prompt 会新增事件。',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '目标会话 id（必填）' },
          task: {
            type: 'string',
            description: '要它做的事，一句话（必填；空值会被当成「继续上一轮」，不是「新任务」）',
          },
          timeout_ms: {
            type: 'number',
            description: '等它到 idle 的上限，默认 60000，夹 10000–180000',
          },
        },
        required: ['session_id', 'task'],
        additionalProperties: false,
      },
      output: { schema: SUMMARY_SCHEMA, render: renderSummary },
      isConcurrencySafe: () => false,
      async execute(args) {
        // ── 1. 解析参数（同步）
        const target = String(args?.session_id ?? '').trim();
        const task = String(args?.task ?? '').trim();
        const rawTimeout = Number(args?.timeout_ms);
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(180000, Math.max(10000, Math.round(rawTimeout)))
          : 60000;

        // ── 2. 同步检查（全部不 await）
        const agentsSvc = ctx.get('agents');
        const sc = ctx.get('sessionController');
        if (!agentsSvc) return refuse('没有 agents 服务');
        if (!sc) return refuse('没有 sessionController —— bridge_plan_run 单独失效，其余工具照常');

        const me = agentsSvc.currentInitiator();
        if (!me) return refuse('没有主脑（currentInitiator 为空）—— 不开 B');
        if (agentsSvc.get(me.id) !== me) {
          return refuse(
            `主脑 ${me.id} 不是当前活着的那个 agent —— initiator 只是归因，不是存活证明`,
          );
        }

        if (!target) return refuse('必须显式指定 session_id');
        if (!task) {
          return refuse(
            '必须给 task（要它做什么）。空 task 在 sessionController 里会被当成「继续上一轮」，不是「新任务」—— 空值会干出相反的事。',
          );
        }
        if (target === me.id) return refuse('不能驱动你自己（主脑 = 目标）');

        // 保护名单：从插件 config 来，不从工具参数来 —— 调用方不能传空绕过
        const protectedSessions = Array.isArray(config?.protectedSessions)
          ? config.protectedSessions.filter((x) => typeof x === 'string' && x.trim())
          : [];
        const protectedIds = new Set([me.id, ...protectedSessions]);
        if (protectedIds.has(target)) return refuse(`目标在保护名单里：${target}`);

        if (IN_FLIGHT.has(target)) {
          return refuse('这个目标还在被驱动（in-flight）', {
            extra: { 占用者: IN_FLIGHT.get(target) },
          });
        }

        // ── 3. 立刻占锁（在任何 await 之前！两个并发调用，第二个在同步阶段就被拦）
        const requestId = `bridge-run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        IN_FLIGHT.set(target, requestId);

        const lines = [`目标：${target}`, `任务：「${task}」`];
        const ac = new AbortController();
        let aborted = false;
        const timer = setTimeout(() => {
          aborted = true;
          ac.abort(new Error('bridge_plan_run 外层超时'));
        }, timeoutMs + 30000);

        let handle;
        let resumed = false;
        let setupStarted = false;
        let setupCompleted = false;
        let prompted = false;

        try {
          // ── 4. 冷读 header（T6）
          const obs = await observeOnce(target, ac.signal);
          if (!obs?.header) return refuse('没有这条会话（observeSession 读不到 header）');
          const header = obs.header;

          if (kindOf(header) === 'subagent') {
            return refuse('它是子代理会话（手），不是另一个我');
          }
          // 探针按配置认（自定义 probeSlots 也认得出），不只看 bridge-probe- 前缀
          if (kindOf(header) === 'probe') {
            return refuse('它是探针，不是真会话');
          }

          // ── 5. 冷读状态（resume 前）—— 先查 pendingInput，避免「resume 已写才拒绝」
          const coldState = await sc.state({ sessionId: target }, ac.signal);
          if (hasItems(coldState?.pendingInput)) {
            return refuse(`它停在等输入（${coldState.pendingInput.join('/')}）—— 不自动答，不开`);
          }
          lines.push(
            `  · 冷读（旁证）：active=${coldState?.active} running=${coldState?.running} cursor=${coldState?.cursor}`,
          );

          // T2/T3：live 检查
          if (agentsSvc.get(target)) return refuse('它已经有活 agent，不抢');
          if (ctx.sessions.get(target)) return refuse('它在 sessions 里还活着，不抢');

          // preset / cwd 必须存在
          const preset = header.agentPreset;
          if (!preset) {
            return refuse(
              '目标会话没有记录 agentPreset —— 真实会话不允许裸跑。要裸跑请人工显式批准（不是工具默认路径）。',
            );
          }
          if (!header.cwd) {
            return refuse('目标会话没有 cwd（header.cwd 缺失）—— 不拿 profile 或默认目录兜底');
          }

          const presetsSvc = ctx.get('agentPresets');
          if (!presetsSvc) return refuse('没有 agentPresets 服务（fail closed）');

          // ── 6. resume：resumed 在调用之前置（「开始调」就等于「可能已写」）
          resumed = true;
          handle = await agentsSvc.resume({
            resumeSessionId: target,
            signal: ac.signal,
            setup: async (agentCtx) => {
              setupStarted = true;
              // ⚠️ setup 里只能 throw：返回 {summary} 不是 AgentSetupCommit，resume 会照常继续
              await presetsSvc.mount(agentCtx, preset);
              setupCompleted = true;
            },
          });
          lines.push(
            `  · resume：拿到 handle（agent=${handle?.agent?.id ?? '?'}）  preset=「${preset}」`,
          );

          // ── 7. 活查（绝不再查 active）
          const liveState = await sc.state({ sessionId: target }, ac.signal);
          if (liveState?.running === true) return refuse('它还在跑（running=true）', { resumed: true });
          if (hasItems(liveState?.queue)) {
            return refuse(`它队列里还有 ${liveState.queue.length} 条话`, { resumed: true });
          }
          if (hasItems(liveState?.pendingInput)) {
            return refuse(`它停在等输入（${liveState.pendingInput.join('/')}）`, { resumed: true });
          }

          // ── 8. 投话
          const beforeCursor = typeof liveState?.cursor === 'number' ? liveState.cursor : -1;
          if (beforeCursor < 0) {
            return refuse('拿不到 beforeCursor（state.cursor 不是数字）—— 这一跑不算数', {
              resumed: true,
            });
          }
          lines.push(`  · 投前：cursor=${beforeCursor}`);
          await sc.prompt(
            {
              requestId,
              sessionId: target,
              mode: 'queue',
              content: [{ type: 'text', text: task }],
            },
            ac.signal,
          );
          recordDelivered({
            sid: target,
            kind: 'plan_run',
            requestId,
            cursorBefore: beforeCursor,
            preview: task,
          });
          prompted = true;
          lines.push(`  · prompt（queue）：已接受  requestId=${requestId}`);

          // ── 9. 等
          const waited = await sc.wait(
            { sessionId: target, timeoutMs, afterSeq: beforeCursor, maxMessages: 5 },
            ac.signal,
          );
          const reason = waited?.reason ?? '?';
          const st = waited?.state ?? {};
          const records = Array.isArray(waited?.output?.records) ? waited.output.records : [];
          const fresh = records.filter(
            (r) => r?.event && typeof r.event.seq === 'number' && r.event.seq > beforeCursor,
          );
          const assistantFresh = fresh.filter((r) => r?.event?.type === 'assistant/message');
          lines.push(
            `  · wait：reason=${reason}  cursor=${st.cursor}  running=${st.running}  ` +
              `新记录=${fresh.length}（assistant/message=${assistantFresh.length}）`,
          );

          // ── 10. 判：只认 idle + 新的 assistant/message
          if (reason === 'idle' && assistantFresh.length > 0) {
            lines.push('  结论：**它真的跑了一轮**（idle + 有新的 assistant/message）');
          } else if (reason === 'idle') {
            lines.push('  结论：**没证明它跑过**（idle 但没有任何新的 assistant/message）—— 不算成功');
          } else if (reason === 'input-required') {
            lines.push('  结论：它停在等输入，不是跑完。**不自动答**，先 cancel 再放下');
          } else if (reason === 'timeout') {
            lines.push(`  结论：**超时**（${timeoutMs}ms 内没到 idle）—— 不重试`);
          } else {
            lines.push(`  结论：意料外的停止原因 ${reason}`);
          }

          if (assistantFresh.length > 0) {
            const texts = [];
            for (const r of assistantFresh) {
              const blocks = r?.event?.data?.message?.content;
              if (!Array.isArray(blocks)) continue;
              for (const b of blocks) {
                if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                  texts.push(b.text.trim());
                }
              }
            }
            if (texts.length > 0) lines.push(`  · 它说：「${clip(texts.join(' / '), 300)}」`);
            else lines.push('  · 有 assistant/message，但正文没摘到（只报了条数）');
          }
        } catch (err) {
          // ⚠️ catch-all 也返回 refuse，绝不把裸 error 丢出去
          const msg = err?.message ?? String(err);
          if (aborted) lines.push('  · （外层超时触发的 abort）');
          if (setupStarted && !setupCompleted) {
            return refuse(`setup 失败：${msg}`, { resumed: true, setupFailed: true });
          }
          return refuse(`中断：${msg}`, { resumed });
        } finally {
          clearTimeout(timer);
          // ── 11. prompted 之后才 cancel；先 cancel 再 dispose
          if (prompted) {
            try {
              const r = sc.cancel({ sessionId: target });
              lines.push(`  · cancel：${r?.accepted ? '已请求取消' : '取消未被接受'}`);
            } catch (err) {
              lines.push(`  · cancel 失败：${err?.message ?? err}`);
            }
          }
          if (handle) {
            try {
              await handle.dispose();
              lines.push('  · dispose：已放下');
            } catch (err) {
              lines.push(`  · dispose 失败：${err?.message ?? err}`);
            }
          }
          const stillLive = agentsSvc.get(target);
          lines.push(
            stillLive
              ? `  · 回读 live：**⚠ 还有活 agent，未清干净**  handle=${handle?.agent?.id ?? '?'}  agents.get=${stillLive?.id ?? '?'}`
              : '  · 回读 live：不在（对）',
          );
          // ── 12. 锁在 dispose 之后才放
          IN_FLIGHT.delete(target);
          lines.push(
            '  ⚠️ 写操作：resume 会 append closers（mtime 必变）；prompt 会新增 1 个 user/message；' +
              '它跑完会新增 N 个事件；这些全留在持久化里，清不掉。',
          );
        }

        return { summary: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: 'Plan run', kind: 'other' }),
    }));

    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          /* 单个卸载失败不影响其它 */
        }
      }
    };
  }, 'shiori-bridge tools');

  // 目标可能是冷的（重启后所有会话都冷）：state 读不到时试一次唤醒。
  // 唤醒成功返回 null；失败返回原因字符串 —— 给调用方一个明确的出口，别抛裸错。
  // ⚠️ 取舍：唤醒成功后**不 dispose**，那个 agent 会常驻（下次投递直接用它，省一次 resume）。
  //    代价是慢性泄漏，且以后 bridge_plan_run 对它会说「已经有活 agent，不抢」。已知，接受。
  const tryWake = async (sid, signal) => {
    // 成功/失败都留独立唤醒档案：preset / cwd / handle 是否常驻
    const log = (ok, detail, extra = {}) => {
      recordWake({ sid, ok, detail, ...extra });
    };

    const agentsSvc = ctx.get('agents');
    if (!agentsSvc || typeof agentsSvc.resume !== 'function') {
      log(false, 'fail: 没有 agents.resume 服务');
      return '没有 agents.resume 服务';
    }
    const presetsSvc = ctx.get('agentPresets');
    if (!presetsSvc) {
      log(false, 'fail: 没有 agentPresets 服务');
      return '没有 agentPresets 服务（fail closed）';
    }

    // preset 和 cwd 都必须是会话自己的 —— 别拿默认值兜底裸跑
    let header;
    try {
      header = await ctx.sessionQuery.inspectSession(sid, (s) => s.header);
    } catch (e) {
      const msg = `读不到会话 header：${String(e?.message ?? e).slice(0, 100)}`;
      log(false, msg);
      return msg;
    }
    // ⚠️ 最后一道闸（v0.9）：这里是所有「冷唤醒」的必经之路。
    //    子代理（手）和探针槽位**绝不**借这条路长成会话 —— bridge_wake / plan_run 早就拒，
    //    以前 send / relay 却漏了，冷掉的手一投就被 resume 起来，变成个来历不明的「我」。
    const kind = kindOf(header);
    if (kind !== 'session') {
      const msg =
        kind === 'subagent'
          ? '它是子代理（手），跑完已 dispose —— 不把冷掉的手复活成会话'
          : kind === 'probe'
            ? '它是探针槽位，不是真会话'
            : '读不到它的 header，认不出是什么 —— 不猜着唤醒';
      log(false, msg, { preset: header?.agentPreset ?? null });
      return msg;
    }

    const preset = header?.agentPreset;
    if (!preset) {
      log(false, 'fail: 会话没有记录 agentPreset', { cwd: header?.cwd ?? null });
      return '会话没有记录 agentPreset（不裸跑）';
    }
    if (!header?.cwd) {
      log(false, 'fail: 会话没有 cwd', { preset });
      return '会话没有 cwd（不拿默认目录兜底）';
    }

    try {
      const handle = await agentsSvc.resume({
        resumeSessionId: sid,
        ...(signal ? { signal } : {}),
        setup: async (agentCtx) => {
          await presetsSvc.mount(agentCtx, preset);
        },
      });
      // 不 dispose：handle 常驻（下次投递直接用它，省一次 resume）—— resident 写明
      log(true, 'ok', { preset, cwd: header.cwd, resident: Boolean(handle) });
      return null;
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 160);
      log(false, msg, { preset, cwd: header.cwd, resident: false });
      return msg;
    }
  };

  // ── 忙态排队的执行端：target 一闲下来，就把欠着的话推出去 ──────────
  // 三条护栏：
  //   · DRAINING 在飞标记 —— 两个 idle 事件挨近时只放一个进来，防重入双投
  //   · 每次 shift 都吃返回值 —— 不用过期引用，防「q1 投两次、q2 被吃」
  //   · 重试到 config.queueMaxAttempts（默认 3）进死信 —— 不静默丢弃
  const drainQueue = async (sid) => {
    if (DRAINING.has(sid)) return; // 已经有人在 drain 这个会话
    DRAINING.add(sid);
    try {
      const sc = ctx.get('sessionController');
      if (!sc) return;
      for (;;) {
        sweepExpiredQueues(queueTtlMs); // 挂太久的先进死信（TTL 来自 config.queueTtlMs）
        if (!queueOf(sid).length) return;

        let st;
        try {
          st = await sc.state({ sessionId: sid }, new AbortController().signal);
        } catch {
          return; // 读不到状态就先放着，等下次事件
        }
        if (st?.running) return; // 还在忙，继续等

        const cursorBefore = typeof st?.cursor === 'number' ? st.cursor : null;
        const item = shiftQueue(sid); // ← 吃返回值，别用旧引用
        if (!item) return;

        // ⚠️ 刀 P2-2：排队是「投递被推迟」，不是「投递被批准」。
        //    排队到真投之间可能过了 30 分钟：它可能被归档、被当成探针、甚至根本不是会话了。
        //    所以真投之前再认一次人 —— 不通过就进死信，写清原因，绝不闷头投。
        try {
          const queued = await describeTarget(ctx, sid, { kindOf });
          const chk = deliveryCheck(queued, { mode: item.kind === 'relay' ? 'relay' : 'send' });
          if (!chk.ok) {
            deadLetter(sid, item, new Error(`排队后再认人没过：${chk.why}`));
            continue; // 这一条作废，后面还有的话接着判
          }
        } catch (e) {
          // 认人本身抛了（不是「拒绝」）—— 别把话丢了，记死信让人能查
          deadLetter(sid, item, new Error(`排队后再认人时出错：${String(e?.message ?? e).slice(0, 120)}`));
          continue;
        }

        // requestId 不在这里铸：入队时（enqueueFor）就铸好了，重试用同一个 —— 幂等键
        // 刀 P2-3：正常路径只可能是 enqueueFor 写进来的（一定有 requestId）；
        // 但热重载留下的旧队列 / 将来有人直接 push PENDING 时可能是 undefined —— 兜一下，
        // 别让一条 undefined 的 prompt 把内核幂等弄成「每次都算新请求」。
        const requestId =
          item.requestId ??
          `bridge-${item.kind}-${Date.now().toString(36)}-${Math.random()
            .toString(36)
            .slice(2, 6)}`;

        try {
          await sc.prompt(
            {
              requestId,
              sessionId: sid,
              mode: 'queue',
              content: [{ type: 'text', text: item.body }],
            },
            new AbortController().signal,
          );
          recordDelivered({
            sid,
            kind: item.kind,
            requestId,
            cursorBefore,
            queueId: item.id,
            preview: item.body,
            attempts: item.attempts ?? 0,
          }); // 硬证据：真投出去了
        } catch (e) {
          item.attempts += 1;
          if (item.attempts < queueMaxAttempts) {
            requeueFront(sid, item);
            // 漏事件兜底：挂个短定时器重试，不干等下一个 idle
            setTimeout(() => {
              void drainQueue(sid);
            }, 2000);
          } else {
            deadLetter(sid, item, e); // 到上限（config.queueMaxAttempts，默认 3）→ 死信，别静默丢
          }
          return;
        }
      }
    } finally {
      DRAINING.delete(sid);
    }
  };

  // agent/status 变 idle → 看看它有没有欠着的话要投
  ctx.effect(() => {
    const off = ctx.on('agent/status', (payload) => {
      try {
        if (payload?.status !== 'idle') return;
        const sid = payload?.agent?.id;
        if (!sid || !queueOf(sid).length) return;
        void drainQueue(sid);
      } catch {
        /* 事件里抛错会污染宿主，一律吞掉 */
      }
    });
    return () => {
      try {
        if (typeof off === 'function') off();
      } catch {
        /* 卸载时忽略 */
      }
    };
  }, 'shiori-bridge: drain queue on idle');

  // ── 面板数据接口 ────────────────────────────────────────────────────
  // 给页面用的，和模型用的 bridge_roster 读的是同一份 roster.json —— 一套账。
  // 走 webServer 的标准 Request → Response，不需要 typert / @Remote。
  const mountPanelRoute = (server) => {
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      });

    // 面板缓存：snapshot 里的 listSessions + readTitleSnapshots 实测 14-18 秒，
    // 30 秒内不重算；「刷新」按钮带 ?fresh=1 强制绕过。
    let panelCache = { at: 0, data: null };
    let panelInflight = null; // 并发去重：同一时刻只算一遍，别两个请求各跑 14 秒
    const PANEL_TTL_MS = 30 * 1000;

    // store=false 给 /__bridge/diag 用：走同一份计算、但不写面板缓存
    // （计时口只读，不该顺手改面板的 30 秒缓存节拍）。
    const computeSnapshot = async ({ store = true } = {}) => {
      const ids = readRoster();
      const inRoster = new Set(ids);
      let sessions = [];
      let failReason = '';
      let warn = '';
      try {
        // 已归档会话不列、更不读标题。用模块级 readArchivedInfo —— 三态：
        // 读不到（known=false）时不过滤，但把原因作为 warning 带给面板，别让人以为「就是没有会话」。
        // ⚠️ 这条只进 warning、不进 error：它不该让整份 snapshot 停止缓存（否则面板每 30 秒重算 14 秒）。
        const archInfo = await readArchivedInfo(ctx);
        const archived = archInfo.ids ?? new Set();
        if (archInfo.known === false) {
          warn = `归档状态读不到（${archInfo.why || '原因不明'}）—— 列表可能混着已归档会话`;
        }
        const all = (await ctx.sessionQuery.listSessions()).filter(
          (r) => kindOf(r.header) === 'session' && !archived.has(r.header?.id),
        );
        const heads = all.slice(0, 80);
        // R5：标题先走零 I/O 的投影缓存（fresh=1 从 ~17 s 降到 ~1.5 s）；
        // 缓存没行的才批量回退读日志，行为与改前同源。
        const titleMap = await readTitles(ctx, heads.map((r) => r.header));
        sessions = heads.map((r) => ({
          id: r.header.id,
          title: titleMap.get(r.header.id) || '',
          live: Boolean(r.live),
          createdAt: r.header?.createdAt ?? 0,
          inRoster: inRoster.has(r.header.id),
        }));
      } catch (e) {
        // 不再静默：原因回给面板，别让人以为「就是没有会话」
        failReason = String((e && e.message) || e || '未知错误');
      }
      const data = { ok: true, roster: ids, sessions, file: ROSTER_FILE };
      if (warn) data.warning = warn;
      if (failReason) {
        data.error = failReason;
        // 失败结果不写缓存：否则一次失败会让面板 30 秒都在喊错，且期间不自动重试
      } else if (store) {
        panelCache = { at: Date.now(), data };
      }
      return data;
    };

    const snapshot = async (fresh = false) => {
      const now = Date.now();
      if (!fresh && panelCache.data && now - panelCache.at < PANEL_TTL_MS) {
        return panelCache.data;
      }
      if (panelInflight) return panelInflight;
      panelInflight = computeSnapshot();
      try {
        return await panelInflight;
      } finally {
        panelInflight = null;
      }
    };

    // ── 量尺：/__bridge/diag ─────────────────────────────────────────
    // 性能判据（bridge_list ≤1.5s、bridge_target ≤1.0s）以前没有测量口径 ——
    // 工具调用没有耗时出口。这条路由就是那个出口：**只读**，走真实代码路径
    // （readTitles / readArchivedInfo / describeTarget / computeSnapshot 原函数），
    // 不 resume、不写账、不改面板行为、不进工具表（不占模型上下文）。
    const runDiag = async (sessionId) => {
      const steps = [];
      /** 计一段：真跑 fn，把 ms 记进 steps，原样返回结果。抛错也让这一步留下读数。 */
      const timed = async (stepName, fn) => {
        const t0 = performance.now();
        try {
          return await fn();
        } finally {
          steps.push({ name: stepName, ms: Math.round((performance.now() - t0) * 100) / 100 });
        }
      };
      const msOf = (n) => steps.find((s) => s.name === n)?.ms ?? 0;

      let records = [];
      await timed('list.sessions', async () => {
        records = (await ctx.sessionQuery.listSessions()) ?? [];
      });
      let archInfo = { known: true, ids: null };
      await timed('list.archived', async () => {
        archInfo = await readArchivedInfo(ctx);
      });
      let titleMap = new Map();
      await timed('list.titles', async () => {
        // 和 bridge_list / 面板同一份标题逻辑：先查投影缓存，缺的批量回退
        const headers = records.map((r) => r?.header).filter((h) => h && h.id);
        titleMap = await readTitles(ctx, headers);
      });
      // list.total = 上面三段之和，**不含** JSON 序列化（seq 化是宿主的事，不该算进判据）
      const totalMs =
        Math.round((msOf('list.sessions') + msOf('list.archived') + msOf('list.titles')) * 100) / 100;
      steps.push({ name: 'list.total', ms: totalMs });

      // 认人：?session_id= 优先；没给就取列表第一条（归档的不挑，取样只为有 id 可量）
      const archived = archInfo?.ids ?? new Set();
      const wanted = String(sessionId ?? '').trim();
      const fallback = records.find((r) => {
        const id = r?.header?.id;
        return id && kindOf(r.header) === 'session' && !archived.has(id);
      });
      const targetId = wanted || String(fallback?.header?.id ?? records[0]?.header?.id ?? '');
      const target = await timed('target.resolve', () => describeTarget(ctx, targetId, { kindOf }));

      await timed('panel.render', () => computeSnapshot({ store: false }));

      return {
        ok: true,
        at: new Date().toISOString(),
        steps,
        verdict: {
          bridgeListMs: msOf('list.total'),
          bridgeTargetMs: msOf('target.resolve'),
        },
        // 取样信息：判据数字要能复现（量的是哪个会话、读了几条标题）
        probe: { sessionId: targetId, sessions: records.length, titles: titleMap.size, kind: target?.kind ?? 'unknown' },
      };
    };

    const offDiag = server.register({
      kind: 'exact',
      path: '/__bridge/diag',
      handler: async (req, res) => {
        const send = (data, status = 200) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify(data));
        };
        if (req.method !== 'GET') {
          res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('method not allowed');
          return;
        }
        const qs = String(req.url ?? '');
        const m = /[?&]session_id=([^&]+)/.exec(qs);
        const sessionId = m ? decodeURIComponent(m[1]) : '';
        try {
          return send(await runDiag(sessionId));
        } catch (e) {
          // 出错也回 200 + {ok:false}：量尺炸了不该让人以为路由挂了
          return send({ ok: false, error: String(e?.message ?? e).slice(0, 300) });
        }
      },
    });

    const offPanel = server.register({
      kind: 'exact',
      path: '/__bridge/panel',
      // ⚠️ 不能用 resource：宿主对 resource 路由只放行 GET/HEAD，其它方法一律 405
      // （文档原文 "405 with Allow: GET, HEAD"）。点不动会话就是撞在这上面。
      // 改用 handler（Node 原生 req/res），GET / POST 都自己管。
      handler: async (req, res) => {
        const send = (data, status = 200) => {
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify(data));
        };

        if (req.method === 'GET') {
          // ?fresh=1 绕过 30 秒缓存（前端「刷新」按钮用）
          const fresh = /[?&]fresh=1\b/.test(String(req.url ?? ''));
          return send(await snapshot(fresh));
        }

        if (req.method === 'POST') {
          let raw = '';
          try {
            for await (const chunk of req) raw += chunk;
          } catch {
            /* 读不到当空 body */
          }
          let body = {};
          try {
            body = JSON.parse(raw || '{}');
          } catch {
            /* 同上 */
          }
          const action = String(body?.action ?? '');
          const sid = String(body?.sessionId ?? '');
          let ids = readRoster();

          if (action === 'add') {
            if (!sid) return send({ ok: false, error: 'sessionId required' }, 400);
            if (!ids.includes(sid)) {
              // ⚠️ 刀 P2-3：面板这条路以前直接 push，跟工具那头两套口径。
              //    名单只收「可长期调用的会话」——手、探针、归档的、抄错的都不进。
              const d = await describeTarget(ctx, sid, { kindOf });
              if (d.kind !== 'session') {
                const why =
                  d.kind === 'subagent'
                    ? '它是子代理（手），跑完就 dispose'
                    : d.kind === 'probe'
                      ? '它是探针槽位，不是会话'
                      : `认不出这条会话（${d.error || '没有这条'}）`;
                return send({ ok: false, error: `不加入：${why}` }, 400);
              }
              if (!d.archivedKnown) {
                return send(
                  { ok: false, error: `不加入：归档状态读不到（${d.archivedWhy || '原因不明'}）` },
                  400,
                );
              }
              if (d.archived) return send({ ok: false, error: '不加入：它已归档，先 unarchive' }, 400);
              ids.push(sid);
            }
          } else if (action === 'remove') {
            if (!sid) return send({ ok: false, error: 'sessionId required' }, 400);
            ids = ids.filter((x) => x !== sid);
          } else if (action === 'clear') {
            ids = [];
          } else {
            return send({ ok: false, error: `unknown action: ${action}` }, 400);
          }

          if (!writeRoster(ids)) return send({ ok: false, error: 'write failed' }, 500);
          panelCache = { at: 0, data: null }; // 名单改了，面板缓存作废，下次 GET 重算
          return send({ ok: true, roster: ids });
        }

        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed');
      },
    });

    // 两条路由一把卸载（ctx.effect 只认一个 disposer）
    return () => {
      for (const off of [offPanel, offDiag]) {
        try {
          if (typeof off === 'function') off();
        } catch {
          /* 卸载时忽略 */
        }
      }
    };
  };

  // ⚠️ apply 执行时 webServer 常常还没上桌，此刻 register 会得到 404。
  // 照 dsh-memory-board/lib/http.js 的做法：先试 ctx.get，拿不到就 ctx.inject 等它再挂。
  {
    const early = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
    if (early && typeof early.register === 'function') {
      ctx.effect(() => mountPanelRoute(early), 'shiori-bridge panel route');
    } else if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (webCtx) => {
        const late = webCtx.get('webServer');
        if (!late || typeof late.register !== 'function') return undefined;
        return webCtx.effect(
          () => mountPanelRoute(late),
          'shiori-bridge panel route (late webServer)',
        );
      });
    }
  }
}
