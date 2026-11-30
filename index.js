/**
 * dsh-shiori-bridge — 汐儿的桥 · 0.9.1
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
 * ⚠️ 外部复核建议把 'agentPresets' 也加进来，保证服务就绪。**没有照做**，理由：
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
const PENDING = new Map(); // sessionId -> [{ id, body, kind, enqueuedAt, attempts }]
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

function sweepExpiredQueues() {
  const now = Date.now();
  for (const [sid, list] of Array.from(PENDING.entries())) {
    const keep = [];
    for (const item of list) {
      if (now - item.enqueuedAt > QUEUE_TTL_MS) deadLetter(sid, item, new Error('TTL 过期'));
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

function enqueueFor(sid, body, kind) {
  const id = `q-${++pendingSeq}`;
  const list = PENDING.get(sid) ?? [];
  list.push({ id, body, kind, enqueuedAt: Date.now(), attempts: 0 });
  PENDING.set(sid, list);
  return { id, position: list.length, kind };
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
 * 2026-11-18 外部复核实测：不去标点的话，「胃、」「、宵」这种标点 bigram 会混进交集，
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
 * 2026-11-18 外部复核实测：「今天暖」vs「今天不暖」的 Jaccard 是 0.40，
 * 越过阈值就会被并成「共识」——**而它们正好相反**。
 * 所以这里补一道粗筛：一句话带否定、另一句不带，就标出来让主脑自己看。
 * 不是理解语义，只是提醒「这组里有人说过『不』」。
 *
 * ⚠️ 但单字命中会误伤（外部复核第二轮实测）：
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
 * 外部复核 v0.7 复核 D 条：owner 若是无类型字符串，将来真要投递时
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

// ---------- 插件 ----------

/**
 * @param {import('cordis').Context} ctx
 * @param {{maxSessions?: number, defaultRead?: number}} [config]
 */
export function apply(ctx, config = {}) {
  const maxSessions = Number(config?.maxSessions) || 9;
  const defaultRead = Number(config?.defaultRead) || 6;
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

  // 启动回读：死信档案恢复进内存（B26）—— 否则重启后 bridge_list 的死信归零
  loadDeadFromFile();

  ctx.effect(() => {
    const disposers = [];

    // ── 归档集合（B23）：archive-manager 给 workspaceRegistry 补的 archivedSessionMetadata()。
    //    这不是 workspaceRegistry 的公开契约；拿不到就返回 null——不硬编、不假装。
    const readArchived = async () => {
      try {
        const ws = ctx.get('workspaceRegistry');
        if (!ws || typeof ws.archivedSessionMetadata !== 'function') return null;
        const res = await ws.archivedSessionMetadata();
        const items = Array.isArray(res?.items) ? res.items : [];
        return new Set(items.map((x) => x?.sessionId).filter(Boolean));
      } catch {
        return null;
      }
    };

    // ---- bridge_list ----
    disposers.push(ctx.tools.register({
      name: 'bridge_list',
      description: [
        'List the most recent sessions with their titles, whether they are live, and how long ago they started.',
        'Use it to know what other conversations exist before deciding whether a topic already has a home.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: `How many sessions to list. Defaults to ${maxSessions}.`,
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
        // 子代理会话不算「另一个我」，过滤掉，别挤占名额
        const all = (await ctx.sessionQuery.listSessions()).filter(
          (r) => r.header?.origin !== 'subagent',
        );
        // bridge_probe_turn 造的探针会话清不掉，单独计数，不占列表名额
        const isProbe = (r) => String(r.header?.id ?? '').startsWith('bridge-probe-');
        const probeCount = all.filter(isProbe).length;
        const plain = all.filter((r) => !isProbe(r));
        // B23：已归档默认不列。归档会话仍在持久化里，但不是可投目标。
        const archived = await readArchived();
        const archivedCount = archived ? plain.filter((r) => archived.has(r.header.id)).length : 0;
        const records = archived ? plain.filter((r) => !archived.has(r.header.id)) : plain;
        const sorted = records.slice().sort((a, b) => {
          if (a.live !== b.live) return a.live ? -1 : 1;
          return (b.header?.createdAt ?? 0) - (a.header?.createdAt ?? 0);
        });
        const picked = sorted.slice(0, limit);
        if (picked.length === 0) {
          if (archivedCount) {
            return {
              summary: `没有可列的普通会话：${archivedCount} 个已归档，默认不列（需要时先 unarchive）${
                probeCount ? `；另有 ${probeCount} 个探针会话 bridge-probe-*` : ''
              }。`,
            };
          }
          return {
            summary: probeCount
              ? `没有普通会话（另有 ${probeCount} 个探针会话 bridge-probe-*，清不掉，不算「另一个我」）`
              : '没有找到任何会话。',
          };
        }

        const titles = new Map();
        try {
          const observed = await ctx.sessionQuery.readTitleSnapshots(picked.map((r) => r.header.id));
          for (const item of observed) {
            const title = item?.status === 'fulfilled' ? item.value?.title?.title : '';
            if (title) titles.set(item.sessionId, title);
          }
        } catch {
          // 标题读不到不算失败，退回占位
        }

        // 醒着的会话补查 running（并行）—— 光有「醒/睡」看不出它是不是正忙着
        const runningMap = new Map();
        const scSvc = ctx.get('sessionController');
        if (scSvc) {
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

        const now = Date.now();
        const archiveNote =
          archived === null
            ? '；归档状态读不到（workspaceRegistry 无 archivedSessionMetadata），可能混入已归档会话'
            : archivedCount
              ? `；已归档 ${archivedCount} 个默认不列`
              : '';
        const lines = [
          `共 ${records.length} 个会话，列 ${picked.length} 个（醒着的优先，新的在前${archiveNote}）：`,
        ];
        picked.forEach((r, index) => {
          const title = titles.get(r.header.id) || '(未命名)';
          const star = roster.has(r.header.id) ? ' ★' : '';
          const state = r.live ? (runningMap.get(r.header.id) ? '跑' : '醒') : '睡';
          // SessionHeader.origin 只有 'subagent' 一种取值（上面已过滤），普通会话是 undefined。
          // 所以别再打 "origin=?"；改用 parentSession 标出「分叉自谁」，那才有信息量。
          const parent = r.header?.parentSession;
          const originMark = parent ? ` · 分叉自 ${shortId(parent)}` : '';
          lines.push(
            `${index + 1}. [${state}] ${title}${star} · ${ageText(r.header?.createdAt, now)}${queueMark(r.header.id)} · id=${r.header.id}${originMark}`,
          );
        });
        if (probeCount) {
          lines.push('', `（另有 ${probeCount} 个探针会话 bridge-probe-* 已折叠——它们清不掉，不算「另一个我」）`);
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
          ids.forEach((id, i) => {
            const t = titles.get(id);
            lines.push(`${i + 1}. ${t ? `${t}（${shortId(id)}）` : shortId(id)}  id=${id}`);
          });
          lines.push('', `文件：${ROSTER_FILE}`);
          return { summary: lines.join('\n') };
        }

        if (action === 'add') {
          if (!sid) throw new Error('add 需要 session_id');
          if (ids.includes(sid)) return { summary: `已经在名单里了：${sid}` };
          ids.push(sid);
          if (!writeRoster(ids)) throw new Error(`写不进 ${ROSTER_FILE}`);
          return { summary: `已加入：${sid}\n现在名单 ${ids.length} 个。` };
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
          if (!writeMainBrain(sid)) throw new Error(`写不进 ${ROSTER_FILE}`);
          return { summary: `主脑已设为：${sid}` };
        }

        throw new Error(`不认识的 action：${action}`);
      },
      presentCall: () => ({ card: 'generic', title: 'Master roster', kind: 'other' }),
    }));

    // ---- bridge_send ----
    // 往「闲着的」会话投一句话，等它回。
    // 底层走 sessionController（不认子代理树，只认 sessionId），
    // 和 bridge_probe_turn 同一条路 —— 所以它能碰到独立顶层会话。
    // 闸只有一条：running=true 的一律拒绝，绝不插队。
    disposers.push(ctx.tools.register({
      name: 'bridge_send',
      description: [
        'Send one message to an idle session and wait for its reply.',
        'Only targets with running=false are accepted; a busy session is refused, never interrupted.',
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

        // ① 闸：只看 running，绝不插队
        // 投递前先探一下目标还在不在 —— 已删除 / 不可达的会话，inspectSession 会抛。
        // （DSH 内核的 SessionHeader 没有 archived 字段，所以这里只能探「读不读得到」。）
        try {
          await ctx.sessionQuery.inspectSession(sid, (s) => Boolean(s?.header));
        } catch (e) {
          return {
            summary:
              `✗ 目标不可投：${sid}\n` +
              `  ${String(e?.message ?? e).slice(0, 160)}\n` +
              `  桥不往读不到的会话里投。`,
          };
        }

        // B23：已归档的会话不投——归档不是删除，投进去只会等一个不该等的人
        const archivedNow = await readArchived();
        if (archivedNow?.has(sid)) {
          return {
            summary: `✗ 目标已归档：${sid}\n  归档会话不投递；先 unarchive 再 send。`,
          };
        }

        let state0;
        try {
          state0 = await sc.state({ sessionId: sid }, ac.signal);
        } catch (e0) {
          // 目标可能是冷的（重启后所有会话都冷）：先试一次唤醒，不行就入队兜底，绝不裸抛
          const wakeErr = await tryWake(sid, ac.signal);
          if (wakeErr) {
            const q = enqueueFor(sid, text, 'send');
            setTimeout(() => {
              void drainQueue(sid);
            }, 2000);
            return {
              summary:
                `⚠ ${sid} 读不到状态（${String(e0?.message ?? e0).slice(0, 100)}），唤醒也失败：${wakeErr}\n` +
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
                `⚠ ${sid} 唤醒后仍读不到状态（${String(e1?.message ?? e1).slice(0, 100)}）\n` +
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
              `⏳ ${sid} 正在跑（running=true）—— 不插队，已排队。\n` +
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
          // 直投抛错 = 话没送到。不能无声丢：入队重试 + 落账 + 告诉调用方
          const q = enqueueFor(sid, text, 'send');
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
              `⚠ 投给 ${sid} 失败：${String(e?.message ?? e).slice(0, 160)}\n` +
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
          `已投给 ${sid}`,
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

        const tail = turns.slice(-limit);
        const lines = [`会话 ${sessionId} · 最近 ${tail.length} 段：`];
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
            // 带上 childId：bridge_relay 要靠它把话递给指定的那个子会话
            const sid = started[i]?.childId;
            const tag = sid ? ` session=${sid}` : '';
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
              `  [${i + 1}] session=${sid} cursor=${st?.cursor ?? '?'} running=${st?.running ?? '?'}` +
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

        // B23：目标已归档就不 relay——先拦，别等 sessionController 报错
        const archivedTo = await readArchived();
        if (archivedTo?.has(toId)) {
          return {
            summary: `✗ 目标已归档：${toId}\n  归档会话不投递；先 unarchive 再 relay。`,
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
        const body = `${note ? `${note}\n\n` : ''}[另一个会话的回答]\n${clip(last, 1200)}`;

        // ⚠️ 先判路，别硬走续体：
        //   · 目标与我在同一棵 subagent 树 → sendMessage（续体路径）
        //   · 否则（普通顶层会话）没有 continuation state，走它会直接报
        //     "has no supported continuation state and cannot be resumed"
        //     这时改用 sessionController 的 queue 路径（跟 bridge_send 同一条）。
        let sameTree = false;
        try {
          const agentsSvc = ctx.get('agents');
          const targetAgent = agentsSvc?.get?.(toId);
          if (targetAgent && typeof ctx.subagents?.rootOf === 'function') {
            const rootHere = ctx.subagents.rootOf(parent);
            const rootThere = ctx.subagents.rootOf(targetAgent);
            sameTree = Boolean(rootHere && rootThere && rootHere.id === rootThere.id);
          }
        } catch {
          sameTree = false; // 判不出来就当普通会话，走安全的那条
        }

        let delivered;
        if (sameTree) {
          try {
            const messageId = await ctx.subagents.sendMessage(
              parent,
              toId,
              [{ type: 'text', text: body }],
              { signal },
            );
            delivered = `messageId=${messageId}`;
            recordDelivered({
              sid: toId,
              kind: 'relay',
              requestId: `sendMessage:${messageId}`,
              cursorBefore: null, // 同树路径没读 state，没有 cursor 可记
              preview: body,
            });
          } catch (e) {
            // 同树投递失败（目标状态变了 / 受限）→ 降级入队，别让这半句凭空消失
            const q = enqueueFor(toId, body, 'relay');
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

          // 投递前探一下目标读不读得到（已删除 / 不可达的，inspectSession 会抛）
          try {
            await ctx.sessionQuery.inspectSession(toId, (s) => Boolean(s?.header));
          } catch (e) {
            return {
              summary:
                `✗ 目标不可投：${toId}\n` +
                `  ${String(e?.message ?? e).slice(0, 160)}\n` +
                `  桥不往读不到的会话里投。`,
            };
          }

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
            const q = enqueueFor(toId, body, 'relay');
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
          return { summary: `已把 ${fromId} 的回答投给 ${toId}（${delivered}）。用 bridge_read 看回音。` };
        }

        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          if (signal?.aborted) throw new Error('调用已取消');
          await new Promise((resolve) => setTimeout(resolve, 800));
          const turns = assistantOf(await ctx.sessionQuery.readSurface(toId));
          if (turns.length > beforeCount) {
            return {
              summary: `已投递，并收到回音（${toId}）：\n${clip(turns[turns.length - 1], 600)}`,
            };
          }
        }
        return {
          summary: `已投递（${delivered}），但 ${waitMs}ms 内没等到新回答。用 bridge_read 再看。`,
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
        usable.forEach((a, i) => lines.push(`${i + 1}. ${labelOf(a)}（${a.chars} 字）`));

        const shared = groups.filter((g) => g.length >= 2);
        const alone = groups.filter((g) => g.length === 1);

        if (shared.length) {
          lines.push('', '共识（说法相近的）：');
          shared.forEach((g) => {
            const isRisky = risky(g);
            const warn = isRisky ? '  ⚠ 组内否定词不一致，可能其实是相反意见，请复核' : '';
            lines.push(`· ${g.length} 份 ${g.map(labelOf).join(' / ')}：${clip(g[0].full, maxChars)}${warn}`);
            // 2026-11-28 审计：⚠ 只喊一声没用——分歧常常压在「结论」那句，而正文被
            // max_chars 截掉了，读的人看不见到底哪里相反。
            // 2026-11-29 复核：只在 risky 时补结尾不够——「两边都有『不』」的漏报会连
            // 结尾一起吞掉（正文只剩相同的前缀）。所以**共识组一律**给每份的结尾一句：
            // 结尾 60 字比 ⚠ 更可靠，而且不需要先判定 risky 才生效。
            if (g.length >= 2) {
              g.forEach((m) => lines.push(`    · ${labelOf(m)} 结尾：…${String(m.full).slice(-60)}`));
            }
          });
        }
        if (alone.length) {
          lines.push('', '分歧（各自独立）：');
          alone.forEach((g) => {
            const m = g[0];
            lines.push(`· ${labelOf(m)}：${m.text}`);
            // 2026-11-29 砚儿复核：结尾 60 字只补给了共识组 —— 分歧组同样会被 max_chars
            // 截掉结论，同一个坑在两处。截断过就补结尾。
            if (String(m.full).length > maxChars) {
              lines.push(`    · ${labelOf(m)} 结尾：…${String(m.full).slice(-60)}`);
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
          // 外部复核 v0.7.1 复核抓到的「报错了却已经改了一半」就是原来的写法：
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
          // 外部复核 v0.7 复核 A3：删掉还在被依赖的任务，依赖方会永久卡死且一声不吭。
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

        const lines = [`共 ${rows.length} 个任务：`];
        for (const r of rows) {
          const owner = r.owner ? ` · ${r.owner_kind}:${r.owner}` : ' · (未指派)';
          const deps = r.deps.length ? ` · 依赖 ${r.deps.join(',')}` : '';
          const note = r.note ? ` · ${clip(r.note, 40)}` : '';
          lines.push(`[${r.status.padEnd(7)}] ${r.id} ${clip(r.task, 50)}${owner}${deps}${note}`);
        }

        const counts = {};
        for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
        lines.push('', `统计：${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join('  ')}`);

        // ready 分三段（外部复核 v0.7 复核 B）：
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
          let origin = '';
          let obs;

          // ⚠️ observeSession 返回的是 **caller-owned lease** —— 必须释放。
          // 不释放，就是每跑一次 bridge_wake 攒一份 prepared-session。
          // 这和 v0.8.0 那次「探针拉起来收不回去」是同一类错：拿了别人的东西不还。
          try {
            obs = await ctx.sessionQuery.observeSession(target, { signal: ac.signal });
            presetId = obs?.header?.agentPreset ?? null;
            origin = obs?.header?.origin ?? '';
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

          // 子代理会话是「手」，不是「另一个我」—— 绝不当顶层自我拉起来。
          if (origin === 'subagent') {
            throw new Error(`${target} 是子代理会话（origin=subagent），不是顶层自我，不拉它。`);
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

          if (header.origin === 'subagent') {
            return refuse('它是子代理会话（手），不是另一个我');
          }
          if (target.startsWith('bridge-probe-')) {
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
  //   · 重试 3 次进死信 —— 不静默丢弃
  const drainQueue = async (sid) => {
    if (DRAINING.has(sid)) return; // 已经有人在 drain 这个会话
    DRAINING.add(sid);
    try {
      const sc = ctx.get('sessionController');
      if (!sc) return;
      for (;;) {
        sweepExpiredQueues(); // 挂太久的先进死信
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

        const requestId = `bridge-${item.kind}-${Date.now().toString(36)}-${Math.random()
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
          if (item.attempts < 3) {
            requeueFront(sid, item);
            // 漏事件兜底：挂个短定时器重试，不干等下一个 idle
            setTimeout(() => {
              void drainQueue(sid);
            }, 2000);
          } else {
            deadLetter(sid, item, e); // 三次都不行 → 死信，别静默丢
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

    const computeSnapshot = async () => {
      const ids = readRoster();
      const inRoster = new Set(ids);
      let sessions = [];
      let failReason = '';
      try {
        // 已归档会话不列、更不读标题。
        // ⚠️ 这里必须内联，不能调 effect 里的 readArchived：mountPanelRoute 在 apply 直接作用域，
        //    与 ctx.effect 回调不同层，调它会 ReferenceError 并被外层 catch 吞成空列表。
        const archived = new Set();
        try {
          const ws = ctx.get('workspaceRegistry');
          if (ws && typeof ws.archivedSessionMetadata === 'function') {
            const res = await ws.archivedSessionMetadata();
            const items = Array.isArray(res?.items) ? res.items : [];
            for (const it of items) if (it?.sessionId) archived.add(it.sessionId);
          }
        } catch {
          /* 归档状态读不到就不过滤，跟 bridge_list 一致 */
        }
        const all = (await ctx.sessionQuery.listSessions()).filter(
          (r) =>
            r.header?.origin !== 'subagent' &&
            !String(r.header?.id ?? '').startsWith('bridge-probe-') &&
            !archived.has(r.header?.id),
        );
        const heads = all.slice(0, 80);
        const titleMap = new Map();
        try {
          const observed = await ctx.sessionQuery.readTitleSnapshots(heads.map((r) => r.header.id));
          for (const item of observed) {
            const t = item?.status === 'fulfilled' ? item.value?.title?.title : '';
            if (t) titleMap.set(item.sessionId, t);
          }
        } catch {
          /* 标题读不到就给空串，不影响面板 */
        }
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
      if (failReason) {
        data.error = failReason;
        // 失败结果不写缓存：否则一次失败会让面板 30 秒都在喊错，且期间不自动重试
      } else {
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

    return server.register({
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
            if (!ids.includes(sid)) ids.push(sid);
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
