// 回归测试：bridge_list 用 sessionController.list() 一次拿全，不再 N+1 次 state()。
//
// 2026-12-10（v0.10 第一批）：以前 `picked.filter(r => r.live).map(r => sc.state(...))` ——
// 列 9 个醒着的会话就是 9 次 RPC。内核的 list() 是只读的（不 resume agent、无副作用），
// 一次回 items[{ sessionId, running, origin ... }]。
//
// 降级要求（行为不能变差）：list 不存在 / 抛错 / items 不是数组 → 原样退回逐条 state()。
//
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 要在 index.js 求值前设好），否则写生产账本
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

function makeHarness({ listImpl = null, stateRunning = false } = {}) {
  const tools = new Map();
  const calls = { state: [], list: 0 };

  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 'session-live', createdAt: Date.now() - 1000 }, live: true },
    ],
    inspectSession: async (sid, pred) => {
      const header = { id: sid, agentPreset: 'default', cwd: 'C:\\tmp' };
      return pred ? pred({ header }) : { header };
    },
    readTitleSnapshots: async (ids) =>
      ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { title: { title: '活的那个' } } })),
    readSurface: async () => ({ events: [] }),
  };

  const sc = {
    state: async ({ sessionId }) => {
      calls.state.push(sessionId);
      return { cursor: 5, running: stateRunning };
    },
    prompt: async () => {},
    wait: async () => ({ reason: 'idle', state: { cursor: 6, running: false }, output: { records: [] } }),
  };
  if (listImpl) {
    sc.list = async () => {
      calls.list += 1;
      return listImpl();
    };
  }

  const services = {
    sessionController: sc,
    agents: { get: () => undefined },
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
    sessions: { list: () => [], get: () => ({ id: 'session-live' }) },
    on: () => () => {},
    effect: (fn) => fn(),
  };

  apply(ctx, {});
  return { tools, calls };
}

test('sc.list 给了 running 映射 → bridge_list 一次 RPC，state 调用 0 次，仍能看出「跑」', async () => {
  const { tools, calls } = makeHarness({
    listImpl: () => ({
      items: [
        { sessionId: 'session-live', running: true, agentAvailable: true, blank: false, updatedAt: 1 },
      ],
    }),
  });
  const out = (await tools.get('bridge_list').execute({})).summary;

  assert.equal(calls.list, 1, 'list() 应当只调一次');
  assert.equal(calls.state.length, 0, '有了 list() 就不该再逐条 state()（N+1 已消除）');
  assert.match(out, /\[跑\]/, 'running=true 的会话仍要标「跑」');
  assert.match(out, /活的那个/, '标题照常要出来');
});

test('sc.list 抛错 → 退回逐条 state()，输出正常（降级不变差）', async () => {
  const { tools, calls } = makeHarness({
    listImpl: () => {
      throw new Error('mock: list 炸了');
    },
    stateRunning: true,
  });
  const out = (await tools.get('bridge_list').execute({})).summary;

  assert.equal(calls.list, 1, '先试过 list()');
  assert.deepEqual(calls.state, ['session-live'], 'list 失败就退回逐条 state()');
  assert.match(out, /\[跑\]/, '逐条 state() 查出的 running=true 照样标「跑」');
});

test('sc.list 返回形状不对（items 不是数组）→ 同样退回逐条 state()', async () => {
  const { tools, calls } = makeHarness({ listImpl: () => ({ items: null }) });
  const out = (await tools.get('bridge_list').execute({})).summary;

  assert.deepEqual(calls.state, ['session-live'], '形状不对就当没有，退回老路');
  assert.match(out, /\[醒\]/, 'state 说 running=false → 标「醒」');
});

test('sessionController 没有 list 方法（旧内核）→ 直接走逐条 state()', async () => {
  const { tools, calls } = makeHarness({ listImpl: null, stateRunning: false });
  const out = (await tools.get('bridge_list').execute({})).summary;

  assert.equal(calls.list, 0, '没有 list 就一次都不该调');
  assert.deepEqual(calls.state, ['session-live'], '老路：逐条 state()');
  assert.match(out, /\[醒\]/);
});

// ── 刀 2026-12-10 P2-1 / P2-2 挖的两条 ────────────────────────────────────────

test('P2-1：list() 没报这条（items 为空）→ 缺的那条逐条 state() 补，不许直接当「醒」', async () => {
  const { tools, calls } = makeHarness({
    listImpl: () => ({ items: [] }),
    stateRunning: true, // 它其实在跑
  });
  const out = (await tools.get('bridge_list').execute({})).summary;

  assert.equal(calls.list, 1, 'bulk 只调一次');
  assert.deepEqual(calls.state, ['session-live'], '缺的那条要单独补一次 state()');
  assert.match(out, /\[跑\]/, '补查结果是 running=true → 必须标「跑」，不能当「醒」');
});

test('P2-2：list() 的 item 形状不对（key 写成 id）→ 整体弃用 bulk，退回逐条', async () => {
  const { tools, calls } = makeHarness({
    // 形状错的 bulk：key 是 id 不是 sessionId，running 也不是布尔
    listImpl: () => ({ items: [{ id: 'session-live', running: 'yes' }] }),
    stateRunning: true,
  });
  const out = (await tools.get('bridge_list').execute({})).summary;

  assert.deepEqual(calls.state, ['session-live'], '形状不对 → 退回逐条 state()');
  assert.match(out, /\[跑\]/, '退回后按 state 的真实结果标「跑」');
});
