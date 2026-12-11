// R6：队列的两道上限做成配置，并给它们**直接用例**。
//
// 改前这两条只有间接证据（idempotency 用例撞的是 requestId），
// 「挂太久的会过期」「投到上限会进死信」两个判据都没有直接用例 —— 这就是补上的那两条。
//
//   · config.queueTtlMs       排队项最多挂多久（默认 30 分钟，夹 1000ms–24h）
//   · config.queueMaxAttempts 一条话最多投几次（默认 3，夹 1–10）
//
// ⚠️ 关于 TTL 用例的等待时长：派活单写的是 `queueTtlMs: 50` + 等 120ms，但同一节又要求
//    把 TTL **夹在 1000ms–24h**——两者不能同时成立（50 会被夹成 1000）。这里按夹取实现，
//    用例改成 `queueTtlMs: 1000` + 等 1200ms：判据完全一样（过期不投、进死信、队列清空），
//    只是等的时间变长了。
//
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 要在 index.js 求值前设好），否则写生产账本。
// ⚠️ PENDING / DRAINING 是**模块级**的：同一进程里多个 harness 共用一张队列。
//    所以每条用例用各自的 session id，否则前一条留在队列里的话会被后一条 drain 掉。
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { apply } from '../index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 3000) {
  const t0 = Date.now();
  for (;;) {
    if (cond()) return true;
    if (Date.now() - t0 > ms) return false;
    await sleep(10);
  }
}

const deadText = () => {
  try {
    return readFileSync(join(process.env.DSH_BRIDGE_DIR, 'dead.jsonl'), 'utf8');
  } catch {
    return ''; // 文件不存在 = 一条死信都没有
  }
};

function makeHarness({ sid, config = {}, promptImpl = null } = {}) {
  const tools = new Map();
  const handlers = [];
  const calls = { prompts: [], state: 0 };
  const header = { id: sid, agentPreset: 'default', cwd: 'C:\\tmp' };
  const ctl = { running: true }; // 一开始它在忙 → bridge_send 走排队分支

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
    agents: { get: () => undefined }, // live 由 sessions.get 认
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

  apply(ctx, config);

  /** 手动打一次 idle 事件（测试自己当宿主）。 */
  const fireIdle = () => {
    for (const h of handlers) {
      if (h.name === 'agent/status') h.cb({ status: 'idle', agent: { id: sid } });
    }
  };
  /** bridge_list 的尾巴会标「· 队列 N」—— 用它从外部看队列空没空。 */
  const queueLen = async () => {
    const out = (await tools.get('bridge_list').execute({})).summary ?? '';
    const m = /· 队列 (\d+)/.exec(out);
    return m ? Number(m[1]) : 0;
  };

  return { tools, calls, ctl, fireIdle, queueLen };
}

test('TTL 过期：排队超过 queueTtlMs 的话，idle 时不投、直接进死信', async () => {
  const sid = 'session-r6-ttl';
  const body = '这句挂太久了，不该再投';
  const { tools, calls, ctl, fireIdle, queueLen } = makeHarness({
    sid,
    config: { queueTtlMs: 1000 },
  });

  const queued = await tools.get('bridge_send').execute({ session_id: sid, text: body });
  assert.match(queued?.summary ?? '', /已排队/, '忙态应当排队而不是拒绝');
  assert.equal(calls.prompts.length, 0, '忙态这一刻不该投');
  assert.equal(await queueLen(), 1, '队里应当有这 1 条');

  await sleep(1200); // 越过 1000ms 的 TTL（50ms 会被夹成 1000，见文件头）
  ctl.running = false;
  fireIdle();
  await sleep(120); // 让 drainQueue 走完一轮

  assert.equal(calls.prompts.length, 0, 'TTL 过期的话一个字都不许投');
  assert.equal(await queueLen(), 0, '过期项已经从队列里拿掉');
  const dead = deadText();
  assert.match(dead, /TTL 过期/, '过期也要留痕：进死信');
  assert.ok(dead.includes(body), '死信里要能看见是哪一句');
});

test('重试上限：queueMaxAttempts=2，第 2 次失败就进死信，队列清空', async () => {
  const sid = 'session-r6-retry';
  const body = '每次都会炸的一句';
  const { tools, calls, ctl, fireIdle, queueLen } = makeHarness({
    sid,
    config: { queueMaxAttempts: 2 },
    promptImpl: () => {
      throw new Error('mock: prompt 每次都炸');
    },
  });

  await tools.get('bridge_send').execute({ session_id: sid, text: body });
  assert.equal(calls.prompts.length, 0, '忙态先排队，不该当场投');

  ctl.running = false;
  fireIdle(); // 第 1 次 drain → 抛错 → attempts=1 → 重新排队
  assert.ok(await waitFor(() => calls.prompts.length === 1), '第一次投递应当发生');
  await sleep(80); // 等 drain 的 finally 放掉 DRAINING 再打第二次

  fireIdle(); // 第 2 次 drain → 抛错 → attempts=2 到上限 → 进死信
  assert.ok(await waitFor(() => calls.prompts.length === 2), '第二次投递应当发生');
  await sleep(80);

  assert.equal(await queueLen(), 0, '到上限后队列应当清空');
  const dead = deadText();
  assert.match(dead, /mock: prompt 每次都炸/, '死信里要有那条错误');
  assert.ok(dead.includes(body), '死信里要能看见是哪一句');

  // 再等 2 秒的兜底 drain 落地：证明队列真的空了，绝不会冒出第 3 次
  await sleep(2100);
  assert.equal(calls.prompts.length, 2, '恰好 2 次：上限是 2，不能投第 3 次');
});
