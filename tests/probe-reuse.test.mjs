// 回归测试：探针复用要 resume、dispatch 中断要把子代理进度回传。
// 2026-11-29 对应现场：
//   · bridge-probe-1 复用后 turn 立刻 blocked（没 resume，只往队列投）
//   · bridge_dispatch 被用户按停后只抛 "tool call aborted"，子代理做到哪没人知道
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 必须在 index.js 求值前设好），否则写生产账本
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

function makeHarness({ existingProbe = true, subagents = null } = {}) {
  const tools = new Map();
  const calls = { resume: 0, create: 0, prompts: 0, dispose: 0 };

  const sessionQuery = {
    listSessions: async () => (existingProbe ? [{ header: { id: 'bridge-probe-1' } }] : []),
    inspectSession: async () => ({ agentPreset: 'default', cwd: 'C:\\tmp' }),
    readSurface: async () => ({
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '子代理写到第 3 步' }] } },
        },
      ],
    }),
  };

  const agentsSvc = {
    // 槽位在磁盘上，但没有活 agent —— 正是出事时的状态
    get: () => undefined,
    resume: async () => {
      calls.resume += 1;
      return {
        agent: { id: 'mock-agent' },
        dispose: async () => {
          calls.dispose += 1;
        },
      };
    },
    create: async () => {
      calls.create += 1;
      return {
        agent: { id: 'mock-create' },
        dispose: async () => {
          calls.dispose += 1;
        },
      };
    },
  };

  const sc = {
    state: async () => ({ cursor: 10, running: false }),
    prompt: async () => {
      calls.prompts += 1;
    },
    wait: async () => ({
      reason: 'idle',
      state: { cursor: 20, running: false },
      output: {
        records: [
          {
            event: {
              seq: 11,
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: '收到' }] } },
            },
          },
        ],
      },
    }),
  };

  const services = {
    sessionController: sc,
    agents: agentsSvc,
    agentPresets: { mount: async () => ({ id: 'default' }) },
    workingDirectory: { defaultDirectory: 'C:\\tmp' },
    agentDefaultModel: null,
    sessionQuery,
    subagents,
  };

  const ctx = {
    get: (name) => services[name],
    subagents,
    tools: {
      register: (tool) => {
        tools.set(tool.name, tool);
        return () => {};
      },
    },
    sessionQuery,
    sessions: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect: (fn) => fn(),
  };

  // 2026-11-29：probeSlots 试过改成 test-probe-1，但 mock 对槽位名有依赖（resume 计数变 0），
  // 而「测试不写生产账本」已由 _isolate 解决，账本自证是锦上添花——回退，保持 mock 不变。
  apply(ctx, {});
  return { tools, calls };
}

test('探针复用：磁盘上有、没有活 agent → 必须先 resume，才投话', async () => {
  const { tools, calls } = makeHarness({ existingProbe: true });
  const probe = tools.get('bridge_probe_turn');
  assert.ok(probe, 'bridge_probe_turn 没注册');

  const res = await probe.execute({ message: '只回复「收到」' });
  const out = res?.summary ?? '';

  assert.equal(calls.resume, 1, '复用槽位没有活 agent 时，必须 resume 一次');
  assert.equal(calls.create, 0, '槽位已存在，不该再 create');
  assert.match(out, /先 resume/, '返回里要说明它做了 resume');
  assert.match(out, /真的跑了一轮/, '有新的 assistant/message 才算跑过');
});

test('dispatch 超时：不裸抛，把每个子代理的 session/cursor 回传', async (t) => {
  // 2026-11-29 砚儿：withTimeout 给定时器调了 unref()（生产里是对的，别拿超时拖住 DSH 退出），
  // 但测试进程没有别的句柄，事件循环立刻空 → 测试 6ms 就 cancelled。
  // 用 keep-alive 牵住事件循环。
  // ⚠️ 别以为 `timeout_ms: 300` 真的只等 300ms：execute 里是 `Math.max(10000, …)`，
  //    下界被夹在 10s，300 → 10000。这条用例**实测约 10.0s（10015ms）**，
  //    以前注释写「缩到 300ms」是假的（测试跑得慢就是因为这个）。
  //    断言 elapsed >= 250 照样成立，所以不改断言；一条 10 秒换真的走到超时分支，认了。
  const ka = setInterval(() => {}, 500);
  t.after(() => clearInterval(ka));

  const hung = new Promise(() => {}); // 永不 settle —— 模拟子代理卡在长任务里
  const subagents = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : undefined),
    startActivation: async () => ({
      childId: 'child-0001',
      result: hung,
      dispose: async () => {},
    }),
  };

  const { tools } = makeHarness({ subagents });
  const dispatch = tools.get('bridge_dispatch');
  assert.ok(dispatch, 'bridge_dispatch 没注册');

  const exec = { agent: { id: 'parent' }, signal: new AbortController().signal };
  const t0 = Date.now();
  const res = await dispatch.execute({ tasks: ['随便一条'], timeout_ms: 300 }, exec);
  const elapsed = Date.now() - t0;
  const out = res?.summary ?? '';

  assert.ok(elapsed >= 250, `应该等到 timeout（实际 ${elapsed}ms）`);
  assert.match(out, /\*\*没跑完\*\*/, '要明确写没跑完，不能只抛错');
  assert.match(out, /child-0001/, '要回传子代理的 session id');
  assert.match(out, /cursor=10/, '要回传子代理跑到哪个 cursor');
  assert.match(out, /子代理写到第 3 步/, '要摘到最后一句，让人知道它做到哪');
});

test('resident=true 常驻不 dispose；下一次 resident=false 把它放下', async () => {
  const { tools, calls } = makeHarness();
  const probe = tools.get('bridge_probe_turn');
  assert.ok(probe, 'bridge_probe_turn 没注册');

  const first = await probe.execute({ message: '常驻一次', resident: true });
  assert.match(first.summary ?? '', /常驻：\*\*不 dispose\*\*/, '要明说这次没放下');
  assert.equal(calls.dispose, 0, '常驻那次不该 dispose');

  const second = await probe.execute({ message: '这次放下', resident: false });
  assert.match(second.summary ?? '', /放下上一次的常驻/, '第二次应先放下旧的常驻');
  assert.ok(calls.dispose >= 1, '第二次应真的 dispose 了');
});
