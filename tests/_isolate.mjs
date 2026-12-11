// 测试隔离：必须在 import '../index.js' 之前被 import（ESM 静态 import 按源码顺序求值）。
// 原因：如果在测试体里先设 process.env.DSH_BRIDGE_DIR 再 import apply，env 设置发生在
//       模块求值之后 —— 照样写生产账本，而且测试还是绿的（2026-11-29 砚儿实测）。
// 用法：测试文件第一行 `import './_isolate.mjs'`，再 import 别的。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.DSH_BRIDGE_DIR) {
  process.env.DSH_BRIDGE_DIR = mkdtempSync(join(tmpdir(), 'bridge-test-'));
}
console.log(`[isolate] dir = ${process.env.DSH_BRIDGE_DIR}`);
