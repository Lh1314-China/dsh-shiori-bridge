// 称呼闸（2026-12-11 事故回归）：
//
// 现场：用户写给某个外部 agent 的若干条派单，走了 bridge_send，
// 被投进「修桥」那个会话（delivered.jsonl：五条 kind=send，from 为空）。
// 对方在**另一个程序**里，不是 DSH 会话；桥既解析不到它，也没检查「这段是写给谁的」。
//
// 现在的规矩：正文第一行以「某某，」开头，而那个名字属于外部 agent（config.externalAgents 配置的名单），bridge_send 直接拒绝，零副作用（不 state、不唤醒、不入队）。
//
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 要在 index.js 求值前设好）。
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply, leadingAddressee } from '../index.js';

function makeHarness({ sid = 'session-target-1', config = {} } = {}) {
  const tools = new Map();
  const calls = { prompts: [], state: 0 };
  const header = { id: sid, agentPreset: 'default', cwd: 'C:\\tmp', createdAt: Date.now() };

  const sessionQuery = {
    listSessions: async () => [{ header, live: true }],
    inspectSession: async (id, pred) => (pred ? pred({ header }) : { header }),
    readTitleSnapshots: async (ids) => ids.map((id) => ({ sessionId: id, status: 'rejected' })),
    readSurface: async () => ({ events: [] }),
  };

  const sc = {
    state: async () => {
      calls.state += 1;
      return { cursor: 1, running: false };
    },
    prompt: async (req) => {
      calls.prompts.push({ requestId: req.requestId, sessionId: req.sessionId });
      return undefined;
    },
    wait: async () => ({ reason: 'idle', state: { cursor: 2, running: false }, output: { records: [] } }),
  };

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
    sessions: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect: (fn) => fn(),
  };

  apply(ctx, config);
  return { tools, calls, sid };
}

test('leadingAddressee：认得「阿甲，…」的称呼（按名单）', () => {
  const names = new Set(['阿甲', '阿乙', '阿丙']);
  assert.equal(leadingAddressee('阿甲，新任务，主控派单。', names), '阿甲');
  assert.equal(leadingAddressee('＠阿甲：看一下', names), '阿甲');
  assert.equal(leadingAddressee('@阿乙, review this', names), '阿乙');
  assert.equal(leadingAddressee('小明，看一下', names), null); // 不在名单里
});

test('leadingAddressee：普通正文不误判', () => {
  const names = new Set(['阿甲', '阿乙']);
  assert.equal(leadingAddressee('收到，我这就看', names), null);
  assert.equal(leadingAddressee('阿甲说这个方案可以，我同意', names), null); // 「阿甲说…」不是称呼
  assert.equal(leadingAddressee('1. 先看 diff', names), null);
  assert.equal(leadingAddressee('', names), null);
  assert.equal(leadingAddressee('阿甲，没有名单', null), null); // 不给名单 = 不判
});

test('bridge_send：写给阿甲的正文 → 拒绝，且零副作用', async () => {
  const { tools, calls, sid } = makeHarness({ config: { externalAgents: ['阿甲', '阿乙', '阿丙'] } });
  const send = tools.get('bridge_send');
  assert.ok(send, 'bridge_send 没注册');

  const res = await send.execute({
    session_id: sid,
    text: '阿甲，新任务：T2 成本看板。需求书在这里…',
  });
  const out = res?.summary ?? '';

  assert.match(out, /不投/, '必须拒绝');
  assert.match(out, /外部 agent/, '要说清原因：它是外部 agent');
  assert.match(out, /阿甲/, '要点名是写给谁的');
  assert.equal(calls.prompts.length, 0, '拒绝时不许投递');
  assert.equal(calls.state, 0, '拒绝时连 state 都不该读（零副作用）');
});

test('bridge_send：普通正文照常投递', async () => {
  const { tools, calls, sid } = makeHarness();
  const send = tools.get('bridge_send');

  const res = await send.execute({ session_id: sid, text: '收到，我这边看完了，等你下一句。' });
  const out = res?.summary ?? '';

  assert.ok(!/不投/.test(out), `普通正文不该被称呼闸挡：${out.slice(0, 120)}`);
  assert.ok(calls.state >= 1, '正常路径要读目标状态');
});

test('bridge_send：config.externalAgents 可自定义名单', async () => {
  const { tools, calls, sid } = makeHarness({ config: { externalAgents: ['阿甲'] } });
  const send = tools.get('bridge_send');

  const blocked = await send.execute({ session_id: sid, text: '阿甲，帮我看一眼这个页面。' });
  assert.match(blocked?.summary ?? '', /外部 agent/);
  assert.equal(calls.prompts.length, 0);

  // 名单只用「阿甲」：名单外的「阿乙」应放行；旧的默认名单不该残留。
  const allowed = await send.execute({ session_id: sid, text: '阿乙，这句现在可以过了。' });
  assert.ok(!/不投/.test(allowed?.summary ?? ''), '自定义名单后，阿乙应放行');
});

test('bridge_relay：note 里写给外部 agent → 拒绝，且不读 surface', async () => {
  const { tools, calls } = makeHarness({ config: { externalAgents: ['阿甲', '阿乙', '阿丙'] } });
  const relay = tools.get('bridge_relay');
  assert.ok(relay, 'bridge_relay 没注册');

  const res = await relay.execute(
    { from: 'session-target-1', to: 'session-target-2', note: '阿甲，这条该走命令行。' },
    { agent: { id: 'mock-agent' } },
  );
  const out = res?.summary ?? '';

  assert.match(out, /不 relay/, '必须拒绝');
  assert.match(out, /外部 agent/, '要说清原因');
  assert.equal(calls.prompts.length, 0, '拒绝时不投');
});
