// 回归测试：requestId 只铸一次（幂等）。
//
// 2026-12-10 现场（v0.10 第一批）：drainQueue 的 for(;;) 每一轮都新铸
// `bridge-${kind}-${now}-${rand}`，于是「第一次其实已被内核受理、只是调用端抛错 → 重投」
// 会拿一个**新** requestId。内核按 message.source.rpcId 去重，新 id 永远不命中，话就送两遍。
//
// 现在的规矩：
//   · enqueueFor 入队那一刻只铸一次，存进 item.requestId（调用方给了就复用）；
//   · drainQueue 直接用 item.requestId，不另铸；
//   · bridge_send / bridge_relay 的失败入队分支把**已经用过**的那个 requestId 传进去。
//
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 要在 index.js 求值前设好），否则写生产账本
// ⚠️ PENDING / DRAINING 是**模块级**的：同一进程里多个 harness 共用一张队列。
//    所以每条用例用**各自的 session id**，否则前一条留在队列里的话会被后一条 drain 掉。
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { apply } from '../index.js';

const deliveredLines = () => {
  const file = join(process.env.DSH_BRIDGE_DIR, 'delivered.jsonl');
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 2000) {
  const t0 = Date.now();
  for (;;) {
    if (cond()) return true;
    if (Date.now() - t0 > ms) return false;
    await sleep(10);
  }
}

function makeHarness({ sid, running = false, promptImpl = null } = {}) {
  const tools = new Map();
  const handlers = [];
  const calls = { prompts: [], state: 0 };
  const header = { id: sid, agentPreset: 'default', cwd: 'C:\\tmp' };
  const ctl = { running };

  const sessionQuery = {
    listSessions: async () => [{ header: { ...header, createdAt: Date.now() }, live: true }],
    inspectSession: async (id, pred) => {
      if (id !== sid) throw new Error(`session not found: ${id}`);
      return pred ? pred({ header }) : { header };
    },
    readTitleSnapshots: async (ids) => ids.map((id) => ({ sessionId: id, status: 'rejected' })),
    readSurface: async () => ({ events: [] }),
  };

  const sc = {
    state: async () => {
      calls.state += 1;
      return { cursor: 7, running: ctl.running };
    },
    prompt: async (req) => {
      calls.prompts.push({ requestId: req.requestId, sessionId: req.sessionId });
      if (promptImpl) return promptImpl(req, calls.prompts.length);
      return undefined;
    },
    wait: async () => ({ reason: 'idle', state: { cursor: 9, running: false }, output: { records: [] } }),
  };

  const services = {
    sessionController: sc,
    agents: { get: () => ({ id: `agent-${sid}` }) }, // 会话是活的：send 不需要唤醒
    agentPresets: { mount: async () => ({ id: 'default' }), list: async () => [] },
    workingDirectory: { defaultDirectory: 'C:\\tmp' },
    agentDefaultModel: null,
    sessionQuery,
  };

  const ctx = {
    get: (name) => services[name],
    tools: {
      register: (tool) => {
        tools.set(tool.name, tool);
        return () => {};
      },
    },
    sessionQuery,
    sessions: { list: () => [], get: () => ({ id: sid }) },
    on: (name, cb) => {
      handlers.push({ name, cb });
      return () => {};
    },
    effect: (fn) => fn(),
  };

  apply(ctx, {});
  const fireIdle = () => {
    for (const h of handlers) {
      if (h.name === 'agent/status') h.cb({ status: 'idle', agent: { id: sid } });
    }
  };
  return { tools, calls, fireIdle, ctl };
}

test('入队时铸一次 requestId，drain 用的是 item 里那一个', async () => {
  // 目标正忙 → bridge_send 走「排队」分支（这个分支不铸 id，id 只可能来自 enqueueFor）
  const { tools, calls, fireIdle, ctl } = makeHarness({ sid: 'session-queued', running: true });
  const send = tools.get('bridge_send');
  assert.ok(send, 'bridge_send 没注册');

  const queued = await send.execute({ session_id: 'session-queued', text: '排队这一句' });
  assert.match(queued?.summary ?? '', /已排队/, '忙态应当排队而不是拒绝');
  assert.equal(calls.prompts.length, 0, '忙态这一刻不该投');

  // 目标闲下来 → idle 事件 → drain
  ctl.running = false;
  fireIdle();
  assert.ok(await waitFor(() => calls.prompts.length === 1), 'idle 之后应当自动投出去');

  const rid = calls.prompts[0].requestId;
  assert.equal(typeof rid, 'string', 'requestId 必须来自入队时铸的那一个，不能是 undefined');
  assert.match(rid, /^bridge-send-/, 'requestId 应当是按 kind 铸的幂等键');

  // 账本对上：这条投递的 requestId 与 prompt 收到的一致，说明 item 里存的就是它
  const rec = deliveredLines().find((r) => r.sid === 'session-queued' && r.requestId === rid);
  assert.ok(rec, 'delivered.jsonl 应当有这条投递记录');
  assert.match(String(rec.queueId ?? ''), /^q-/, '队列投的记录要带 queueId');
  assert.equal(rec.attempts, 0, '队列投第一次就成功，attempts 应当是 0');
});

test('重投用同一个 requestId：第一次 prompt 抛错 → 重试 id 不变', async () => {
  // 模拟「内核其实已受理，但调用端抛错」：第一次 prompt 抛，之后成功
  const { tools, calls, fireIdle, ctl } = makeHarness({
    sid: 'session-retry',
    running: true,
    promptImpl: (_req, n) => {
      if (n === 1) throw new Error('mock: 调用端抛错（可能已被内核受理）');
    },
  });

  await tools.get('bridge_send').execute({ session_id: 'session-retry', text: '会被重投的一句' });
  ctl.running = false;
  fireIdle();
  assert.ok(await waitFor(() => calls.prompts.length === 1), '第一次投递应当发生');
  await sleep(50); // 等 drain 的 finally 放掉 DRAINING 再触发第二轮

  fireIdle(); // 重试
  assert.ok(await waitFor(() => calls.prompts.length === 2), '失败后应当重试第二次');
  await sleep(20);

  const [a, b] = calls.prompts;
  assert.equal(a.requestId, b.requestId, '重试必须是同一个幂等键，否则内核去重永远不命中');
  assert.equal(a.sessionId, b.sessionId);

  // 死信区不该有这条（第一次失败只算 attempts=1，第二次成功）
  let dead = '';
  try {
    dead = readFileSync(join(process.env.DSH_BRIDGE_DIR, 'dead.jsonl'), 'utf8');
  } catch {
    /* 文件不存在 = 一条死信都没有，正是期望 */
  }
  assert.ok(!dead.includes('会被重投的一句'), '重试成功不该留死信');
});

test('bridge_send 直投失败入队时，复用已经用过的那个 requestId', async () => {
  // 目标不忙 → 走直投；第一次 prompt 抛错 → 入队重试
  const { tools, calls, fireIdle } = makeHarness({
    sid: 'session-direct',
    running: false,
    promptImpl: (_req, n) => {
      if (n === 1) throw new Error('mock: 直投抛错');
    },
  });

  const res = await tools
    .get('bridge_send')
    .execute({ session_id: 'session-direct', text: '直投失败这一句' });
  assert.match(res?.summary ?? '', /已入队/, '直投失败要入队重试，不能无声丢');
  assert.equal(calls.prompts.length, 1);

  fireIdle();
  assert.ok(await waitFor(() => calls.prompts.length === 2), '入队后应当被 drain 再投一次');

  const [first, retry] = calls.prompts;
  assert.equal(retry.requestId, first.requestId, '重投必须沿用直投那次用过的 requestId');

  // 账本自证：同一个 requestId 出现两条（一条 [失败]，一条成功且带 queueId）
  const same = deliveredLines().filter((r) => r.requestId === first.requestId);
  assert.equal(same.length, 2, '同一 requestId 应当有两条账：失败一次、重投成功一次');
  assert.ok(
    same.some((r) => String(r.preview ?? '').startsWith('[失败]')),
    '失败那条要标 [失败]',
  );
  assert.ok(same.some((r) => /^q-/.test(String(r.queueId ?? ''))), '重投那条要带 queueId');
});
