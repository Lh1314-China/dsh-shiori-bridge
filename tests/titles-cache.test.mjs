// R5 回归：标题先走内核的会话投影缓存（零 I/O 的 listing 面），没命中的才批量读日志。
//
// 背景（R3 实测）：面板 fresh=1 的 17 s 里 ~88% 是 readTitleSnapshots 对 51 个冷会话
// 各读一遍整份日志（240 MB / 132k zstd 帧）。内核本来就有 sessionProjectionCache，
// UI 侧栏一直用它。改成「缓存优先、缺的批量回退」后，正常路径 readTitleSnapshots 0~1 次。
//
// 契约：cachedSnapshot(header, ['title']) → { asOfSeq, values } | undefined
//   · 返回最后一次 durable checkpoint 的值（可能落后 ≤1 turn，但不会错、不会来自别的日志）
//   · undefined = 没有可用行；有行但没标题 = 这条本来就没标题（不再去重读日志）
//   · 服务不存在 / 任一条抛错 → **整体**退回 readTitleSnapshots(全部)，不掺半份缓存
//
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 要在 index.js 求值前设好）
import './_isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

/**
 * @param {object} opts
 * @param {Map<string,string>|null} opts.cacheTitles  null = 没有投影缓存服务
 * @param {boolean} opts.cacheThrows                 cachedSnapshot 抛错
 * @param {string[]} opts.sessionIds
 */
function makeHarness({ cacheTitles = new Map(), cacheThrows = false, sessionIds = [] } = {}) {
  const tools = new Map();
  const routes = [];
  const calls = { titles: [], snapshots: [] };

  const sessionQuery = {
    listSessions: async () =>
      sessionIds.map((id, i) => ({
        header: { id, createdAt: 1_700_000_000_000 - i * 1000 },
        live: false,
      })),
    inspectSession: async (sid, pred) => {
      const header = { id: sid, agentPreset: 'default', cwd: 'C:\\tmp' };
      return pred ? pred({ header }) : { header };
    },
    readTitleSnapshots: async (ids) => {
      calls.titles.push([...ids]);
      return ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: { title: { title: `日志标题-${id}` } },
      }));
    },
    readSurface: async () => ({ events: [] }),
  };

  const services = {
    sessionController: {
      state: async () => ({ cursor: 1, running: false }),
      prompt: async () => {},
      wait: async () => ({ reason: 'idle', state: {}, output: { records: [] } }),
    },
    agents: { get: () => undefined },
    agentPresets: { mount: async () => ({ id: 'default' }), list: async () => [] },
    workingDirectory: { defaultDirectory: 'C:\\tmp' },
    agentDefaultModel: null,
    sessionQuery,
    webServer: {
      register: (route) => {
        routes.push(route);
        return () => {};
      },
    },
  };

  if (cacheTitles) {
    services.sessionProjectionCache = {
      cachedSnapshot: (header, keys) => {
        calls.snapshots.push({ id: header.id, keys: [...(keys ?? [])] });
        if (cacheThrows) throw new Error('mock: cachedSnapshot 炸了');
        const t = cacheTitles.get(header.id);
        if (t === undefined) return undefined; // 没有可用行
        return { asOfSeq: 42, values: { title: t } };
      },
    };
  }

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

  /** 直接打面板路由（GET ?fresh=1），返回解析后的 JSON。 */
  const panel = async () => {
    const route = routes.find((r) => r.path === '/__bridge/panel');
    assert.ok(route, '面板路由没挂上');
    const res = {
      statusCode: 0,
      body: '',
      writeHead(code) {
        this.statusCode = code;
      },
      end(body) {
        this.body = body;
      },
    };
    await route.handler({ method: 'GET', url: '/__bridge/panel?fresh=1' }, res);
    assert.equal(res.statusCode, 200);
    return JSON.parse(res.body);
  };

  return { tools, calls, panel };
}

test('全命中：面板与 bridge_list 都不读日志（readTitleSnapshots 0 次），标题正确', async () => {
  const ids = ['session-aaaaaaaa', 'session-bbbbbbbb'];
  const cacheTitles = new Map([
    [ids[0], '缓存的标题 A'],
    [ids[1], '缓存的标题 B'],
  ]);
  const { tools, calls, panel } = makeHarness({ cacheTitles, sessionIds: ids });

  const data = await panel();
  // 响应形状不许动：client.js 依赖 { ok, roster, sessions:[{id,title,live,createdAt,inRoster}], file }
  assert.deepEqual(Object.keys(data).sort(), ['file', 'ok', 'roster', 'sessions']);
  for (const s of data.sessions) {
    assert.deepEqual(Object.keys(s).sort(), ['createdAt', 'id', 'inRoster', 'live', 'title']);
  }
  assert.deepEqual(
    data.sessions.map((s) => s.title),
    ['缓存的标题 A', '缓存的标题 B'],
    '面板标题应全部来自缓存',
  );
  assert.equal(calls.titles.length, 0, '全命中时面板不该调 readTitleSnapshots');

  const out = (await tools.get('bridge_list').execute({})).summary;
  assert.match(out, /缓存的标题 A/);
  assert.match(out, /缓存的标题 B/);
  assert.equal(calls.titles.length, 0, '全命中时 bridge_list 也不该调 readTitleSnapshots');
  assert.equal(calls.snapshots.length, 4, '面板 2 条 + bridge_list 2 条各查一次缓存');
});

test('部分命中：只对缺失的 1 条读日志，且只调 1 次（批量）', async () => {
  const ids = ['session-cccccccc', 'session-dddddddd'];
  const cacheTitles = new Map([[ids[0], '缓存里有']]); // ids[1] 没有行
  const { tools, calls, panel } = makeHarness({ cacheTitles, sessionIds: ids });

  const data = await panel();
  assert.deepEqual(
    data.sessions.map((s) => s.title),
    ['缓存里有', `日志标题-${ids[1]}`],
    '命中的用缓存，缺的用日志兜底',
  );
  assert.equal(calls.titles.length, 1, '回退只调 1 次');
  assert.deepEqual(calls.titles[0], [ids[1]], '参数只能是被缓存漏掉的那 1 条 id');

  const out = (await tools.get('bridge_list').execute({})).summary;
  assert.match(out, /缓存里有/);
  assert.match(out, new RegExp(`日志标题-${ids[1]}`));
  assert.equal(calls.titles.length, 2, 'bridge_list 各自回退一次');
  assert.deepEqual(calls.titles[1], [ids[1]], 'bridge_list 也只读缺的那 1 条');
});

test('缓存有行但 title=null（未命名会话）→ 不读日志，标题留空', async () => {
  const ids = ['session-99999999', 'session-00000000'];
  // 第二条有行、标题是 null —— 不该为它重读整份日志（那 2 条未命名会话正是这么来的）
  const cacheTitles = new Map([
    [ids[0], '有标题'],
    [ids[1], null],
  ]);
  const { calls, panel } = makeHarness({ cacheTitles, sessionIds: ids });

  const data = await panel();
  assert.deepEqual(data.sessions.map((s) => s.title), ['有标题', ''], '没有标题就留空，不塞占位');
  assert.equal(calls.titles.length, 0, '缓存有行（即使 title=null）就不回退读日志');
});

test('投影缓存服务不存在 → 整体退回全量 readTitleSnapshots，标题仍正确', async () => {
  const ids = ['session-eeeeeeee', 'session-ffffffff'];
  const { calls, panel } = makeHarness({ cacheTitles: null, sessionIds: ids });

  const data = await panel();
  assert.deepEqual(
    data.sessions.map((s) => s.title),
    [`日志标题-${ids[0]}`, `日志标题-${ids[1]}`],
  );
  assert.equal(calls.titles.length, 1, '一次批量读');
  assert.deepEqual(calls.titles[0], ids, '参数是全部 id');
  assert.equal(calls.snapshots.length, 0, '没有缓存服务就不该调 cachedSnapshot');
});

test('cachedSnapshot 抛错 → 整体退回全量，未命中前的缓存结果不许掺进来', async () => {
  const ids = ['session-11111111', 'session-22222222'];
  // 第 1 条本可命中缓存；第 2 条抛错 → 整份结果必须全部来自日志
  const cacheTitles = new Map([[ids[0], '缓存里但这次不算']]);
  const { calls, panel } = makeHarness({
    cacheTitles,
    cacheThrows: true,
    sessionIds: ids,
  });

  const data = await panel();
  assert.deepEqual(
    data.sessions.map((s) => s.title),
    [`日志标题-${ids[0]}`, `日志标题-${ids[1]}`],
    '抛错 = 整体回退，不能把缓存里第 1 条和日志第 2 条混着用',
  );
  assert.equal(calls.titles.length, 1);
  assert.deepEqual(calls.titles[0], ids, '回退参数是全部 id');
});
