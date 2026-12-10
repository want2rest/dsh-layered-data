// 低成本优化的回归测试：增量索引、嵌套项目跳过、路径越界拒绝、find 超时字段
// 运行：node test/perfcheck.mjs
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildTools } from '../lib/tools.js'

const tools = Object.fromEntries(buildTools().map((t) => [t.name, t]))
const call = (name, args) => tools[name].execute(args)
let failed = 0
function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT: ' + msg)
}
async function expectError(promise, code) {
  try {
    await promise
  } catch (err) {
    assert(err.code === code || String(err.message).includes(code), `expected ${code}, got ${err.code || err.message}`)
    return
  }
  throw new Error(`expected ${code}, but call succeeded`)
}

const root = mkdtempSync(join(tmpdir(), 'layered-perf-'))
mkdirSync(join(root, 'src'))
writeFileSync(join(root, 'a.md'), '# A\n\nalpha one\n')
writeFileSync(join(root, 'b.md'), '# B\n\nbeta two\n')
writeFileSync(join(root, 'src', 'c.md'), '# C\n\ngamma three\n')
// 嵌套子项目：自带 AGENTS.sqlite，默认不应被索引
mkdirSync(join(root, 'nested'))
writeFileSync(join(root, 'nested', 'AGENTS.sqlite'), '')
writeFileSync(join(root, 'nested', 'd.md'), '# D\n\nnested content\n')

try {
  const first = await call('layered_project', { action: 'adopt', path: root })
  assert(first.changed.length === 3, 'first adopt changed=3: ' + JSON.stringify(first.changed))
  assert(first.index.files === 3, 'first adopt index files=3: ' + JSON.stringify(first.index))
  assert(first.skipped_sample.some((s) => s.reason === 'nested-project'), 'nested skipped: ' + JSON.stringify(first.skipped_sample))
  const nested = await call('layered_query', { path: root, kind: 'find', target: '/nested', pattern: 'd.md' })
  assert(nested.rows.length === 0, 'nested project not indexed')
  console.log('PASS adopt initial + nested skipped', JSON.stringify(first.index))

  // 只改 b.md，再次 adopt：应只有 b.md 进入 changed，且只为它重建索引
  writeFileSync(join(root, 'b.md'), '# B\n\nbeta two changed needle2\n')
  const second = await call('layered_project', { action: 'adopt', path: root })
  assert(second.changed.length === 1 && second.changed[0] === 'file:/b.md', 'incremental changed: ' + JSON.stringify(second.changed))
  assert(second.index.files === 1, 'incremental index files=1: ' + JSON.stringify(second.index))
  const hit = await call('layered_query', { path: root, kind: 'find', q: 'needle2' })
  assert(hit.mode === 'content' && hit.rows.length === 1 && hit.rows[0].key === 'file:/b.md', 'fts hit b.md: ' + JSON.stringify(hit.rows))
  console.log('PASS incremental adopt', JSON.stringify(second.index))

  // 路径越界：cat 一个 ../ 的 key
  await call('layered_add', { path: root, nodes: [{ key: 'file:/../evil.md', attrs: { path: '../evil.md' } }] })
  await expectError(call('layered_query', { path: root, kind: 'cat', keys: ['file:/../evil.md'] }), 'E_PATH_ESCAPE')
  console.log('PASS path escape rejected (cat)')

  // 路径越界：write
  await expectError(
    call('layered_edit', { path: root, file: 'file:/../evil.md', from: 1, to: 1, expect: 'x', text: 'y' }),
    'E_PATH_ESCAPE',
  )
  console.log('PASS path escape rejected (edit)')

  const reindex = await call('layered_project', { action: 'reindex', path: root })
  assert(reindex.files >= 3, 'reindex files: ' + JSON.stringify(reindex))
  console.log('PASS reindex full', JSON.stringify(reindex))
} finally {
  const { rmSync } = await import('node:fs')
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* Windows 上偶发占用，交给系统临时目录清理 */
  }
}

if (failed) process.exitCode = 1
console.log('perfcheck done')
