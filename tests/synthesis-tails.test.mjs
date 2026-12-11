// 桥 · bridge_synthesis 显示层：共识组 / 分歧组都要能露出结尾
// 2026-11-29 砚儿复核：结尾 60 字只补给了共识组，分歧组被 max_chars 截掉结论就看不见了。
// 这份测试直接 import 真实 index.js、喂假 ctx 跑 execute —— 改坏了这里会红。
// ⚠️ 第一行必须是 _isolate（ESM import 提升，env 必须在 index.js 求值前设好）
import './_isolate.mjs'
import { apply } from '../index.js'

const LONG_TAIL = '关于日志保留策略，我们讨论后的看法是：热数据保留三十天，冷数据归档到对象存储，归档按季度执行一次，涉及跨部门审批的走单独流程，长期看建议统一在平台侧配置，不要每个服务自己拍一个数字，也不要靠口头约定。'
const A = LONG_TAIL + '结论：应当保留 110 天。'
const B = LONG_TAIL + '结论：不应当保留 110 天。'
const C = '这个方案我赞成先做骨架，但界面要等接口稳了再动，免得返工两遍。节奏上建议先小范围试点，试点期间只开放只读，收集两周的真实用法之后再决定要不要放开写入，别一上来就把写入放开。结论：先不做全量。'

const TEXTS = { a: A, b: B, c: C }

const registered = []
const fakeCtx = {
  effect: (fn) => {
    const d = fn()
    return typeof d === 'function' ? d : () => {}
  },
  on: () => () => {},
  off: () => {},
  emit: () => {},
  inject: () => () => {},
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  tools: { register: (t) => { registered.push(t); return () => {} } },
  get: () => undefined,
  sessionQuery: {
    readTitleSnapshots: async (ids) => ids.map((id) => ({
      status: 'fulfilled', sessionId: id, value: { title: { title: `会话${id}` } },
    })),
    readSurface: async (id) => ({
      events: [{ type: 'assistant/message', data: { message: { content: TEXTS[id] } } }],
    }),
  },
}

apply(fakeCtx, {})
const tool = registered.find((t) => t.name === 'bridge_synthesis')
if (!tool) {
  console.error('FAIL 没注册出 bridge_synthesis')
  process.exit(1)
}

let bad = 0
const check = (name, ok, detail = '') => {
  if (!ok) bad += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

// ── 截断场景：max_chars=60，三份都超长 ────────────────────
const out = (await tool.execute({ sessions: ['a', 'b', 'c'], max_chars: 60, threshold: 0.35 })).summary
console.log('\n=== max_chars=60 ===\n' + out + '\n')

check('a/b 并成共识', /共识/.test(out))
check('结论相反 → 挂 ⚠', /⚠/.test(out))
const tailLines = out.split('\n').filter((l) => /结尾：…/.test(l))
check('共识组两份都给了结尾', tailLines.length >= 2, `实际 ${tailLines.length} 行`)
check('分歧组的 c 也给了结尾（砚儿指出的那条）', /c/.test(out) && tailLines.length >= 3, `实际 ${tailLines.length} 行`)
check('分歧段里出现 c 的结尾行', /分歧[\s\S]*?会话c（c）\s*结尾：…/.test(out))

// ── 对照：max_chars 放开，未截断就不该有结尾行 ───────────────
const out2 = (await tool.execute({ sessions: ['a', 'b', 'c'], max_chars: 600, threshold: 0.35 })).summary
const tail2 = out2.split('\n').filter((l) => /结尾：…/.test(l))
console.log('=== max_chars=600 ===\n' + out2 + '\n')
check('未截断时分歧组不补结尾（对照，证明条件真的在起作用）', !/分歧[\s\S]*?·\s*c\s*结尾：…/.test(out2), `结尾行 ${tail2.length}`)
check('共识组仍给结尾（这是设计：不靠 ⚠ 也能看见结论）', tail2.length >= 2, `结尾行 ${tail2.length}`)

process.exit(bad === 0 ? 0 : 1)
