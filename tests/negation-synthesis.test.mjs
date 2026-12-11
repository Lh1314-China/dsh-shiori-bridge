// 桥 · bridge_synthesis 否定词判据 —— 改前/改后对照（能失败的那种）
// 目的：证明「两边全篇都有『不』、结尾结论相反」这一族，改后会被识别；
//       并对照改前 bak，确认这条测试在旧代码上确实会失败。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 仓库根 = tests/ 的上一级。以前这里写死本机绝对路径（C:/Users/L1361/…），
// 一到 CI 的 linux runner 就 ENOENT —— 2026-12-11 加 CI 时被淬抓出来。
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NEW = path.join(dir, 'index.js')
// 对照组备份不进仓库（135KB 的历史快照）；没有它就不跑对照，但要打印 SKIP，不装作跑过。
const OLD = path.join(dir, 'index.js.bak-synthesis-negation-20261129')
const hasOld = fs.existsSync(OLD)

function load(file) {
  const src = fs.readFileSync(file, 'utf8')
  const start = src.indexOf('function bigrams')
  const pos = src.indexOf('进度看板', start)
  const end = src.lastIndexOf('/*', pos)
  const code = src.slice(start, end)
  return new Function(code + '\nreturn { hasNegation, negationDiffers, jaccard }')()
}

const T1 = '关于日志保留策略，我们讨论后认为：热数据保留三十天，冷数据归档到对象存储，归档按季度执行一次，涉及跨部门审批的走单独流程。长期看建议统一在平台侧配置，不要散落在各个服务里，也不要每个服务自己拍一个数字。结论：应当保留 110 天。'
const T2 = '关于日志保留策略，我们讨论后认为：热数据保留三十天，冷数据归档到对象存储，归档按季度执行一次，涉及跨部门审批的走单独流程。长期看建议统一在平台侧配置，不要散落在各个服务里，也不要每个服务自己拍一个数字。结论：不应当保留 110 天。'
const NEUTRAL_A = '这个方案我赞同，先做骨架再补界面，节奏可以。'
const NEUTRAL_B = '这个方案我赞同，先做骨架再补界面，节奏也行。'
const SAME_A = '建议保留 110 天，不要每个服务自己拍数字。结论：应当保留。'
const SAME_B = '建议保留 110 天，别每个服务自己拍数字。结论：应当保留。'

const oldMod = hasOld ? load(OLD) : null
const newMod = load(NEW)
const oldOf = (...args) => (oldMod ? oldMod.negationDiffers(...args) : null)

const rows = []
const case1 = {
  name: '长文·两边都有「不」·结尾相反',
  expect: true,
  old: oldOf(T1, T2),
  now: newMod.negationDiffers(T1, T2),
  jac: Number(newMod.jaccard(T1, T2).toFixed(4)),
}
const case2 = {
  name: '短文·都没否定词',
  expect: false,
  old: oldOf(NEUTRAL_A, NEUTRAL_B),
  now: newMod.negationDiffers(NEUTRAL_A, NEUTRAL_B),
  jac: Number(newMod.jaccard(NEUTRAL_A, NEUTRAL_B).toFixed(4)),
}
rows.push(case1, case2, {
  name: '长文·都有「不」·结论同向（不该误报 ⚠）',
  expect: false,
  old: oldOf(SAME_A, SAME_B),
  now: newMod.negationDiffers(SAME_A, SAME_B),
  jac: Number(newMod.jaccard(SAME_A, SAME_B).toFixed(4)),
})

let bad = 0
for (const r of rows) {
  const ok = r.now === r.expect
  if (!ok) bad += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.name}  期望=${r.expect} 改后=${r.now} 改前=${r.old}  jaccard=${r.jac}`)
}
console.log('---')
console.log('hasNegation(T1/T2) =', newMod.hasNegation(T1), '/', newMod.hasNegation(T2))
// 对照组也要计入退出码（砚儿 2026-11-29：只打印 PASS/FAIL 不算测过）
// 没有备份文件时（CI / 干净 clone）明确打印 SKIP，不冒充「跑过」。
const controlOk = hasOld ? oldMod.negationDiffers(T1, T2) === false : null
if (controlOk === false) bad += 1
console.log(
  hasOld
    ? `旧代码在这条上必须为 false（否则测试没在测）：${controlOk ? 'PASS' : 'FAIL'}`
    : 'SKIP  对照组备份 index.js.bak-synthesis-negation-20261129 不在仓库里，这一条没跑',
)
process.exit(bad === 0 ? 0 : 1)
