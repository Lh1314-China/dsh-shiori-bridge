// 回归测试：bridge_wake 读不到目标 header 时必须 fail-closed（不许 resume）。
//
// 2026-12-10 现场（刀 P2-5）：以前 observeSession 抛错只把原因记进 presetErr，
// 接着 origin 是空串 → origin==='subagent' 不成立 → 照样 agents.resume 把目标拉起来。
// 结果是一只「认不出是什么」的东西被唤醒成会话（可能是子代理 / 探针 / 根本不存在）。
// 现在要求：读不到 header 就停，返回里写清「读不到 … header」，resume 一次都不许调。
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 必须在 index.js 求值前设好）
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

function makeHarness({ observeSession }) {
  const tools = new Map();
  const calls = { resume: [], create: [], dispose: 0 };

  const sessionQuery = {
    listSessions: async () => [],
    inspectSession: async () => {
      throw new Error('不该走到 inspectSession');
    },
    observeSession,
    readTitleSnapshots: async () => [],
    readSurface: async () => ({ events: [] }),
  };

  const agentsSvc = {
    // 目标没有活 agent —— 正是「冷会话允许 wake」的状态，能不能挡住全靠 header 那道闸
    get: () => undefined,
    resume: async ({ resumeSessionId }) => {
      calls.resume.push(resumeSessionId);
      return {
        agent: { id: 'mock-agent' },
        dispose: async () => {
          calls.dispose += 1;
        },
      };
    },
    create: async () => {
      calls.create.push(true);
      return {
        agent: { id: 'mock-create' },
        dispose: async () => {
          calls.dispose += 1;
        },
      };
    },
  };

  const services = {
    sessionController: { state: async () => ({ cursor: 0, running: false }) },
    agents: agentsSvc,
    agentPresets: { mount: async () => ({ id: 'default' }) },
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
    sessions: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect: (fn) => fn(),
  };

  apply(ctx, {});
  return { tools, calls };
}

test('bridge_wake：observeSession 抛错 → 不 resume，返回里写「读不到 … header」', async () => {
  const { tools, calls } = makeHarness({
    observeSession: async () => {
      throw new Error('mock: 读不到这条会话');
    },
  });
  const wake = tools.get('bridge_wake');
  assert.ok(wake, 'bridge_wake 没注册');

  const res = await wake.execute({ session_id: 'session-cold' });
  const out = res?.summary ?? '';

  assert.equal(calls.resume.length, 0, '读不到 header 就不许 resume（fail-closed）');
  assert.match(out, /读不到[\s\S]*header/, '返回里要说清是「读不到 … header」');
  assert.match(out, /认不出它是什么/, '要说清为什么停：认不出它是什么');
});

test('bridge_wake：observeSession 成功但没 header → 同样不 resume', async () => {
  const { tools, calls } = makeHarness({
    observeSession: async () => ({ header: null }), // 形状不对：没有 header
  });
  const wake = tools.get('bridge_wake');
  assert.ok(wake, 'bridge_wake 没注册');

  const res = await wake.execute({ session_id: 'session-cold' });
  const out = res?.summary ?? '';

  assert.equal(calls.resume.length, 0, '没有 header 就不许 resume（fail-closed）');
  assert.match(out, /读不到[\s\S]*header/, '返回里要说清是「读不到 … header」');
});
