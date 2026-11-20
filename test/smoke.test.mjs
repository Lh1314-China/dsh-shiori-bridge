/**
 * 冒烟测试：不装宿主也能跑。
 *   node --test test/smoke.test.mjs
 *
 * 只验证模块形状与导出；真正的跨会话行为要靠装进 DSH 后真机验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as bridge from '../index.js';

test('导出 shape', () => {
  assert.equal(bridge.name, 'shiori-bridge', '插件 id 必须与 cordis.patch.yml 的 entry id 一致');
  assert.ok(Array.isArray(bridge.inject), 'inject 必须是数组');
  assert.ok(bridge.inject.includes('tools'), '必须注入 tools 服务');
  assert.equal(typeof bridge.apply, 'function', 'apply 必须是函数');
});

test('patch 与包一致', async () => {
  const { readFileSync } = await import('node:fs');
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(yml, /id:\s*shiori-bridge/, 'patch 里的 entry id 必须与 name 一致');
  assert.match(yml, /name:\s*['"]?dsh-shiori-bridge['"]?/, 'patch 里的包名必须正确');
});
