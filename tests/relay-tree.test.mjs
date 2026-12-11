// 回归测试：relay 的「同树」限制必须落到代码里（刀 2026-12-10 P1-1）。
//
// 现场：README 与工具描述都写「子代理只有同树能递」，但代码只判了「活没活着」。
// 于是 `to = 另一棵树里活着的子代理` 会掉进 sc.prompt，摘要还谎称「普通会话，非续体」。
//
// 现在：`!sameTree && kind === 'subagent'` → 直接拒；同树的照旧走 sendMessage。
//
// ⚠️ 第一行必须是 _isolate（env 要在 index.js 求值前设好）
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

const HEADERS = {
  'session-main': { id: 'session-main', agentPreset: 'default', cwd: 'C:\\tmp' },
  'child-same': {
    id: 'child-same',
    origin: 'subagent',
    parentSession: 'session-main',
    agentPreset: 'default',
    cwd: 'C:\\tmp',
  },
  'child-other': {
    id: 'child-other',
    origin: 'subagent',
    parentSession: 'session-other',
    agentPreset: 'default',
    cwd: 'C:\\tmp',
  },
};

function makeHarness({ sameTree = false, noRootOf = false, sendFails = false } = {}) {
  const tools = new Map();
  const calls = { sendMessage: [], prompt: [] };

  const sessionQuery = {
    listSessions: async () => Object.keys(HEADERS).map((id) => ({ header: HEADERS[id], live: true })),
    inspectSession: async (sid, pred) => {
      const header = HEADERS[sid];
      if (!header) throw new Error(`session not found: ${sid}`);
      return pred ? pred({ header }) : { header };
    },
    readTitleSnapshots: async (ids) =>
      ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { title: { title: id } } })),
    readSurface: async (id) => ({
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: `${id} 的最后一答` }] } },
        },
      ],
    }),
  };

  const agents = {
    get: (id) => (HEADERS[id] ? { id } : undefined),
  };

  const subagents = {
    // 关键：树的判定由这个 mock 决定（noRootOf 模拟没有 rootOf 的老内核）
    ...(noRootOf
      ? {}
      : {
          rootOf: (agent) => ({
            id: sameTree ? 'tree-A' : agent.id === 'child-other' ? 'tree-B' : 'tree-A',
          }),
        }),
    sendMessage: async (_parent, to) => {
      if (sendFails) throw new Error('has no supported continuation state and cannot be resumed');
      calls.sendMessage.push(to);
      return 'mid-1';
    },
  };

  const sc = {
    state: async () => ({ cursor: 3, running: false }),
    prompt: async (req) => calls.prompt.push(req.sessionId),
    wait: async () => ({ reason: 'idle', state: { cursor: 4, running: false }, output: { records: [] } }),
    cancel: () => ({ accepted: true }),
  };

  const services = {
    sessionController: sc,
    agents,
    subagents,
    agentPresets: { mount: async () => ({ id: 'default' }), list: async () => [] },
    workingDirectory: { defaultDirectory: 'C:\\tmp' },
    agentDefaultModel: null,
    sessionQuery,
  };
  const live = new Set(Object.keys(HEADERS));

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
    sessions: { list: () => [], get: (id) => (live.has(id) ? { id } : undefined) },
    on: () => () => {},
    effect: (fn) => fn(),
  };

  apply(ctx, {});
  return { tools, calls };
}

const exec = { agent: { id: 'leaf-agent' }, signal: new AbortController().signal };

test('跨树的活子代理：relay 必须拒，不能掉进 sc.prompt', async () => {
  const { tools, calls } = makeHarness({ sameTree: false });
  const res = await tools.get('bridge_relay').execute(
    { from: 'session-main', to: 'child-other' },
    exec,
  );
  const out = res?.summary ?? '';

  assert.match(out, /跨树/, '要说清是跨树，不是笼统的「不可投」');
  assert.deepEqual(calls.sendMessage, [], '跨树不该走 sendMessage');
  assert.deepEqual(calls.prompt, [], '跨树更不该用 sc.prompt 往别人的手里塞话');
});

test('同树的活子代理：照旧走 sendMessage（别过度拦截）', async () => {
  const { tools, calls } = makeHarness({ sameTree: true });
  const res = await tools.get('bridge_relay').execute(
    { from: 'session-main', to: 'child-same' },
    exec,
  );
  const out = res?.summary ?? '';

  assert.match(out, /已把/, '同树递话应当成功');
  assert.deepEqual(calls.sendMessage, ['child-same'], '同树走 sendMessage');
  assert.deepEqual(calls.prompt, [], '同树不该再走 sessionController');
});

// R7 兼容降级：老内核的 subagents 没有 rootOf，树**判不出来**（≠ 跨树）。
// 以前一律折成 sameTree=false，连同一棵树的活子代理也递不了。
test('老内核没有 rootOf：按同树试一次续体，成功则在摘要里标 risk', async () => {
  const { tools, calls } = makeHarness({ noRootOf: true });
  const res = await tools.get('bridge_relay').execute(
    { from: 'session-main', to: 'child-same' },
    exec,
  );
  const out = res?.summary ?? '';

  assert.match(out, /已把/, '判不了树不该把同树的递话一起拦掉');
  assert.deepEqual(calls.sendMessage, ['child-same'], '仍然走 sendMessage');
  assert.match(out, /rootOf|判不了/, '要标注「判不了树」的 risk，别假装知道');
  assert.deepEqual(calls.prompt, [], '仍然不许落进普通会话路径');
});

test('老内核没有 rootOf 且续体失败：拒绝 + 死信，绝不转投 sc.prompt', async () => {
  const { tools, calls } = makeHarness({ noRootOf: true, sendFails: true });
  const res = await tools.get('bridge_relay').execute(
    { from: 'session-main', to: 'child-other' },
    exec,
  );
  const out = res?.summary ?? '';

  assert.match(out, /不 relay/, '送不到就要明说送不到');
  assert.deepEqual(calls.prompt, [], '判不了树时绝不许降级到 sc.prompt（P1-1 的洞）');
});
 
