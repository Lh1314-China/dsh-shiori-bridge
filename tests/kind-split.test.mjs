// 回归测试：「会话」和「子代理」必须分得清（v0.9）
//
// 2026-12-10 现场：桥的所有工具都只说 session id，可同一个 id 有时指持久的「我」，
// 有时指 dispatch 拉起来、跑完 dispose 的「手」。三种错各写一条用例钉住：
//   ① bridge_list 名字叫会话，却静默丢掉子代理 → 现在要显式列 / 显式提示
//   ② dispatch 回 childId，看着能再 send → 现在标 subagent= 并写明不可再寻址
//   ③ send / relay 的冷路径没有 origin 闸，会把冷掉的手 resume 成会话 → 现在拒
//
// ⚠️ 第一行必须是 _isolate：env 要在 index.js 求值前设好，否则写生产账本。
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

// header 是唯一的判据来源：origin / id 前缀 → kind
const HEADERS = {
  'session-main': { id: 'session-main', agentPreset: 'default', cwd: 'C:\\tmp' },
  'session-cold': { id: 'session-cold', agentPreset: 'default', cwd: 'C:\\tmp' },
  'child-0001': {
    id: 'child-0001',
    origin: 'subagent',
    parentSession: 'session-main',
    agentPreset: 'default',
    cwd: 'C:\\tmp',
  },
  'bridge-probe-1': { id: 'bridge-probe-1', agentPreset: 'default', cwd: 'C:\\tmp' },
};

const TITLES = {
  'session-main': '主脑',
  'session-cold': '冷的那个',
  'child-0001': '桥-分派 1/2',
};

// 自定义槽位名（配置里 probeSlots 可以是任何名字，前缀认不出来）
HEADERS['my-probe-1'] = { id: 'my-probe-1', agentPreset: 'default', cwd: 'C:\\tmp' };
HEADERS['child-live'] = {
  id: 'child-live',
  origin: 'subagent',
  parentSession: 'session-main',
  agentPreset: 'default',
  cwd: 'C:\\tmp',
};

function makeHarness({
  archived = [],
  subagents = undefined,
  config = {},
  liveExtra = [],
  extraSessions = [],
  archivedThrows = false,
} = {}) {
  const tools = new Map();
  const calls = { resume: [], prompt: [], dispose: 0, sendMessage: [] };

  // 此刻活着的会话：冷的一律不在里面（模拟重启后 / dispatch 收掉之后）
  const live = new Set(['session-main', ...liveExtra]);
  const archivedIds = new Set(archived);

  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 'session-main', createdAt: Date.now() - 1000 }, live: true },
      { header: { id: 'session-cold', createdAt: Date.now() - 2000 }, live: false },
      {
        header: {
          id: 'child-0001',
          origin: 'subagent',
          parentSession: 'session-main',
          createdAt: Date.now() - 500,
        },
        live: false,
      },
      { header: { id: 'bridge-probe-1', createdAt: Date.now() - 5000 }, live: false },
      ...extraSessions,
    ],
    inspectSession: async (sid, pred) => {
      const header = HEADERS[sid];
      if (!header) throw new Error(`session not found: ${sid}`);
      return pred ? pred({ header }) : { header };
    },
    readTitleSnapshots: async (ids) =>
      ids.map((id) =>
        TITLES[id]
          ? { sessionId: id, status: 'fulfilled', value: { title: { title: TITLES[id] } } }
          : { sessionId: id, status: 'rejected', reason: 'no title' },
      ),
    readSurface: async (id) => ({
      events: [
        {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: `${id} 的最后一答` }] } },
        },
      ],
    }),
  };

  const agentsSvc = {
    get: (id) => (live.has(id) ? { id } : undefined),
    resume: async ({ resumeSessionId }) => {
      calls.resume.push(resumeSessionId);
      live.add(resumeSessionId); // resume 成功 = 它活了
      return {
        agent: { id: `agent-${resumeSessionId}` },
        dispose: async () => {
          calls.dispose += 1;
        },
      };
    },
    create: async ({ sessionId }) => {
      live.add(sessionId);
      return {
        agent: { id: `agent-${sessionId}` },
        dispose: async () => {
          calls.dispose += 1;
        },
      };
    },
  };

  const sessionController = {
    state: async ({ sessionId }) => {
      if (!live.has(sessionId)) throw new Error(`session not found: ${sessionId}`);
      return { cursor: 40, running: false };
    },
    prompt: async (req) => {
      calls.prompt.push({
        sessionId: req.sessionId,
        text: (req.content ?? []).map((b) => b.text ?? '').join(''),
      });
    },
    wait: async () => ({ reason: 'idle', state: { cursor: 45, running: false }, output: { records: [] } }),
    cancel: () => ({ accepted: true }),
  };

  const services = {
    sessionController,
    agents: agentsSvc,
    agentPresets: { mount: async () => ({ id: 'default' }), list: async () => [] },
    workingDirectory: { defaultDirectory: 'C:\\tmp' },
    agentDefaultModel: null,
    sessionQuery,
    workspaceRegistry: archivedThrows
      ? {
          archivedSessionMetadata: async () => {
            throw new Error('registry down');
          },
        }
      : archived.length
        ? {
            archivedSessionMetadata: async () => ({
              items: archived.map((sessionId) => ({ sessionId })),
            }),
          }
        : undefined,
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
    sessions: {
      list: () => [],
      get: (id) => (live.has(id) ? { id } : undefined),
    },
    on: () => () => {},
    effect: (fn) => fn(),
  };

  apply(ctx, config);
  return { tools, calls };
}

test('冷的子代理（手）不能被 send 复活成会话', async () => {
  const { tools, calls } = makeHarness();
  const res = await tools.get('bridge_send').execute({ session_id: 'child-0001', text: '喂' });
  const out = res?.summary ?? '';

  assert.match(out, /✗ 不投/, '必须明确拒绝，不能只说失败');
  assert.match(out, /子代理/, '要说明它是子代理（手），不是会话');
  assert.equal(calls.resume.length, 0, '一只冷掉的手不许被 resume 成会话');
  assert.equal(calls.prompt.length, 0, '拒绝了就不该投出去');
});

test('冷的普通会话照常唤醒并投递（别过度拦截）', async () => {
  const { tools, calls } = makeHarness();
  const res = await tools.get('bridge_send').execute({ session_id: 'session-cold', text: '早' });
  const out = res?.summary ?? '';

  assert.deepEqual(calls.resume, ['session-cold'], '冷会话该唤醒一次');
  assert.equal(calls.prompt.length, 1, '唤醒后要真的投出去');
  assert.match(out, /已投给/, '成功要报出来');
  assert.match(out, /冷的那个/, '结果要带身份标签，否则看不出投给了谁');
});

test('归档的会话不投（拒绝时一条都不许发出去）', async () => {
  const { tools, calls } = makeHarness({ archived: ['session-main'] });
  const res = await tools.get('bridge_send').execute({ session_id: 'session-main', text: 'x' });
  assert.match(res?.summary ?? '', /已归档/);
  assert.equal(calls.prompt.length, 0, '拒绝了就不能真投出去（刀 P2-6：原来只匹配文案）');
  assert.equal(calls.resume.length, 0);
});

test('bridge_list 不再静默丢子代理，kind=subagent 单列并标「子代理」', async () => {
  const { tools } = makeHarness();
  const list = tools.get('bridge_list');

  const def = await list.execute({});
  assert.ok(!(def?.summary ?? '').includes('child-0001'), '默认只列会话');
  assert.match(def?.summary ?? '', /子代理会话没列/, '不列也要说一声，别静默丢');

  const sub = await list.execute({ kind: 'subagent' });
  assert.ok((sub?.summary ?? '').includes('child-0001'), 'kind=subagent 要看得到手');
  assert.match(sub?.summary ?? '', /子代理（一次性）/, '每一行都要标清类型');
});

test('bridge_target 投前认人：子代理 / 认不出 都要说得准', async () => {
  const { tools } = makeHarness();

  const child = await tools.get('bridge_target').execute({ session_id: 'child-0001' });
  assert.match(child?.summary ?? '', /子代理/, '要认出这是子代理');
  assert.match(child?.summary ?? '', /跑完 dispose/, '要说清它是一次性的手');
  assert.match(child?.summary ?? '', /bridge_send：它是子代理/, 'send 的结论要单独写清');
  assert.match(child?.summary ?? '', /bridge_relay：/, 'relay 的口径也要写（两种投递口径不同）');

  const ghost = await tools.get('bridge_target').execute({ session_id: 'session-ghost' });
  assert.match(ghost?.summary ?? '', /认不出/, '不存在的 id 不许猜成某个会话');
});

test('主脑名单不收子代理 / 探针 / 抄错的 id', async () => {
  const { tools } = makeHarness();
  const roster = tools.get('bridge_roster');

  const child = await roster.execute({ action: 'add', session_id: 'child-0001' });
  assert.match(child?.summary ?? '', /✗ 不加入/, '子代理进名单没有意义');

  const ghost = await roster.execute({ action: 'add', session_id: 'session-ghost' });
  assert.match(ghost?.summary ?? '', /✗ 不加入/, '抄错的 id 不该塞进名单');

  const ok = await roster.execute({ action: 'add', session_id: 'session-main' });
  assert.match(ok?.summary ?? '', /已加入/, '真会话照常能加');
});

test('dispatch 回报的是 subagent=，并写明之后不可再寻址', async () => {
  const subagents = {
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : undefined),
    startActivation: async () => ({
      childId: 'child-0009',
      result: Promise.resolve({ output: [{ type: 'text', text: '做完了' }], stopReason: 'end-turn' }),
      dispose: async () => {},
    }),
  };
  const { tools } = makeHarness({ subagents });
  const res = await tools.get('bridge_dispatch').execute(
    { tasks: ['看安全性'] },
    { agent: { id: 'me' }, signal: new AbortController().signal },
  );
  const out = res?.summary ?? '';

  assert.match(out, /subagent=child-0009/, '子代理要标成 subagent=');
  assert.ok(!/session=child-0009/.test(out), '别再叫它 session —— 那个词让人以为还能递话');
  assert.match(out, /不可再寻址/, '要明说跑完就收，之后不能 send');
});

test('relay：递给冷的手要拒；来源是散掉的手仍然读得到', async () => {
  const { tools, calls } = makeHarness();
  const relay = tools.get('bridge_relay');
  const exec = { agent: { id: 'me' }, signal: new AbortController().signal };

  const bad = await relay.execute({ from: 'session-main', to: 'child-0001' }, exec);
  assert.match(bad?.summary ?? '', /✗ 不 relay/, '不能把话递给一只已经收掉的手');
  assert.equal(calls.prompt.length, 0, '拒绝了就不能真投（刀 P2-6：原来只匹配文案）');

  const good = await relay.execute({ from: 'child-0001', to: 'session-main' }, exec);
  const out = good?.summary ?? '';
  assert.match(out, /已把「/, '成功要报出来');
  assert.match(out, /子代理/, '来源那份要标清它是子代理（读得到 ≠ 还活着）');
  assert.match(out, /主脑/, '收件人要带名字，投给谁一眼可见');
});

test('bridge_read 读一个散掉的手时，要说清读的是什么', async () => {
  const { tools } = makeHarness();
  const child = await tools.get('bridge_read').execute({ session_id: 'child-0001', limit: 2 });
  assert.match(child?.summary ?? '', /子代理/, '读子代理要标出来，别当成会话的话');

  const main = await tools.get('bridge_read').execute({ session_id: 'session-main', limit: 2 });
  assert.ok(!/子代理/.test(main?.summary ?? ''), '普通会话不该被标成子代理');
});

// ── 刀（2026-12-10 只读复核）挖出来的四条，各钉一条 ──────────────────────────

test('P1-1：配置里自定义的 probeSlots 也要认出是探针，不能当会话投', async () => {
  const { tools, calls } = makeHarness({
    config: { probeSlots: ['my-probe-1'] },
    extraSessions: [{ header: { id: 'my-probe-1', createdAt: Date.now() - 3000 }, live: false }],
  });

  const t = await tools.get('bridge_target').execute({ session_id: 'my-probe-1' });
  assert.match(t?.summary ?? '', /类型：探针/, '自定义槽位要认成探针，不能认成会话');

  const res = await tools.get('bridge_send').execute({ session_id: 'my-probe-1', text: '喂' });
  assert.match(res?.summary ?? '', /探针/, '探针不能当会话投');
  assert.equal(calls.resume.length, 0, '不许把槽位 resume 成会话');
  assert.equal(calls.prompt.length, 0);
});

test('P1-2：归档状态读不到时不许静默放行', async () => {
  const { tools, calls } = makeHarness({ archivedThrows: true });

  const t = await tools.get('bridge_target').execute({ session_id: 'session-main' });
  assert.match(t?.summary ?? '', /不知道/, '读不到归档要说「不知道」，不能打「否」');

  const res = await tools.get('bridge_send').execute({ session_id: 'session-main', text: 'x' });
  assert.match(res?.summary ?? '', /归档状态读不到/, '说不准就先不投');
  assert.equal(calls.prompt.length, 0, '拒绝了就不能真投');
});

test('P2-1：send 拒活着的子代理，relay 放行同树里活着的子代理', async () => {
  const callsRef = [];
  const subagents = {
    rootOf: () => ({ id: 'root-1' }),
    sendMessage: async (_parent, to) => {
      callsRef.push(to);
      return 'mid-1';
    },
  };
  const { tools, calls } = makeHarness({
    subagents,
    liveExtra: ['child-live'],
    extraSessions: [
      {
        header: {
          id: 'child-live',
          origin: 'subagent',
          parentSession: 'session-main',
          createdAt: Date.now() - 200,
        },
        live: true,
      },
    ],
  });

  const send = await tools.get('bridge_send').execute({ session_id: 'child-live', text: '给手递一句' });
  assert.match(send?.summary ?? '', /send 只对会话/, 'send 对活着的子代理也要拒');
  assert.equal(calls.prompt.length, 0, '拒了就不许投');

  const exec = { agent: { id: 'me' }, signal: new AbortController().signal };
  const relay = await tools.get('bridge_relay').execute(
    { from: 'session-main', to: 'child-live' },
    exec,
  );
  assert.match(relay?.summary ?? '', /已把「/, 'relay 正是用来给活着的子代理递话的，不能误伤');
  assert.deepEqual(callsRef, ['child-live'], '走的是同树 sendMessage 那条路');
});

test('P2-2：排队之后再认人——排队期间被归档的，不投、进死信', async () => {
  const tools = new Map();
  const calls = { resume: [], prompt: [] };
  const live = new Set(['session-a']);
  const running = new Set(['session-a']); // 一开始它在忙 → bridge_send 会排队
  const archived = new Set();

  const sessionQuery = {
    listSessions: async () => [{ header: { id: 'session-a', createdAt: Date.now() }, live: true }],
    inspectSession: async (sid, pred) => {
      const header = HEADERS[sid];
      if (!header) throw new Error(`session not found: ${sid}`);
      return pred ? pred({ header }) : { header };
    },
    readTitleSnapshots: async (ids) => ids.map((id) => ({ sessionId: id, status: 'rejected' })),
    readSurface: async () => ({ events: [] }),
  };
  const sessionController = {
    state: async ({ sessionId }) => {
      if (!live.has(sessionId)) throw new Error('session not found');
      return { cursor: 7, running: running.has(sessionId) };
    },
    prompt: async (req) => calls.prompt.push(req.sessionId),
    wait: async () => ({ reason: 'idle', state: { cursor: 9, running: false }, output: { records: [] } }),
    cancel: () => ({ accepted: true }),
  };
  const ctx = {
    get: (name) =>
      ({
        sessionQuery,
        sessionController,
        workspaceRegistry: {
          archivedSessionMetadata: async () => ({
            items: [...archived].map((sessionId) => ({ sessionId })),
          }),
        },
      })[name],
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
  HEADERS['session-a'] = { id: 'session-a', agentPreset: 'default', cwd: 'C:\\tmp' };
  apply(ctx, {});

  const first = await tools.get('bridge_send').execute({ session_id: 'session-a', text: '排队的话' });
  assert.match(first?.summary ?? '', /正在跑/, '先撞上忙态，进队列');

  // 排队期间：它被归档了（模拟 30 分钟 TTL 里发生的变化）
  running.clear();
  archived.add('session-a');

  await new Promise((resolve) => setTimeout(resolve, 2600)); // 等那个 2 秒兜底 drain
  assert.equal(calls.prompt.length, 0, '排队后再认人没过 → 一个字都不许投');

  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const deadFile = join(process.env.DSH_BRIDGE_DIR, 'dead.jsonl');
  const dead = readFileSync(deadFile, 'utf8');
  assert.match(dead, /排队后再认人没过/, '不投也要留痕：进死信，写清原因');
});
