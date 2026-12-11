import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createProject, openProject, adoptProject } from '../lib/project.js'
import { addBatch } from '../lib/store.js'
import { checkInvariants } from '../lib/invariants.js'

const base = mkdtempSync(join(tmpdir(), 'layered-repeat-'))
const dbDir = join(base, 'p')
mkdirSync(join(dbDir, 'docs', 'sub'), { recursive: true })
mkdirSync(join(dbDir, 'src'), { recursive: true })
writeFileSync(join(dbDir, 'README.md'), '# hello\n')
writeFileSync(join(dbDir, 'docs', 'x.md'), '# x\n')
writeFileSync(join(dbDir, 'docs', 'sub', 'y.md'), '# y\n')
writeFileSync(join(dbDir, 'src', 'a.py'), 'def a():\n  return 1\n')

const count = (db) => ({
  nodes: db.prepare('SELECT COUNT(*) AS c FROM node').get().c,
  edges: db.prepare('SELECT COUNT(*) AS c FROM edge').get().c,
  chunks: db.prepare("SELECT COUNT(*) AS c FROM node WHERE key LIKE 'chunk:%'").get().c,
})

createProject(dbDir)
let { db } = openProject(dbDir)

// 1. 单文件 adopt 两次：不重复、统计归零
const first = await adoptProject(dbDir, { include: ['README.md'] })
const before = count(db)
const second = await adoptProject(dbDir, { include: ['README.md'] })
const after = count(db)
assert.equal(second.files, 0, '第二次 adopt 不应新增文件')
assert.equal(second.chunks, 0, '第二次 adopt 不应新增块')
assert.deepEqual(after, before, '节点/边/块总数不变')
console.log('PASS single-file adopt is idempotent', JSON.stringify(first), JSON.stringify(second))

// 2. 全量 adopt 后再单文件 adopt：总数不变
const full = await adoptProject(dbDir, {})
const fullCount = count(db)
const again = await adoptProject(dbDir, { include: ['src/a.py'] })
assert.deepEqual(count(db), fullCount, '全量后再单文件 adopt 总数不变')
console.log('PASS full then single keeps counts', JSON.stringify(full), JSON.stringify(again))

// 3. partial 标记：先深层 include，再全量，partial 必须被清掉
await adoptProject(dbDir, { include: ['docs/*.md'] })
const docsNode = db.prepare("SELECT attrs FROM node WHERE key = 'folder:/docs'").get()
const docsAttrs = JSON.parse(docsNode.attrs)
assert.equal(docsAttrs.partial, true, '深层 include 后 docs 应为 partial')
await adoptProject(dbDir, {})
const docsAfter = JSON.parse(db.prepare("SELECT attrs FROM node WHERE key = 'folder:/docs'").get().attrs)
assert.equal(docsAfter.partial, undefined, '全量 adopt 后 partial 必须清除')
console.log('PASS partial flag cleared after full adopt')

// 4. 嵌套项目：父项目 include 指向子项目目录时应跳过
const nestedDir = join(dbDir, 'sub')
mkdirSync(join(nestedDir), { recursive: true })
writeFileSync(join(nestedDir, 'x.py'), 'def x():\n  return 9\n')
createProject(nestedDir)
const nestedStats = await adoptProject(dbDir, { include: ['sub'] })
const nestedFile = db.prepare("SELECT COUNT(*) AS c FROM node WHERE key = 'file:/sub/x.py'").get().c
assert.equal(nestedFile, 0, '嵌套项目文件不应被父项目索引')
assert.ok(nestedStats.skipped > 0, '嵌套项目应被跳过')
console.log('PASS nested project skipped', JSON.stringify(nestedStats))

// 5. 大小写重名：同一父下 A.md / a.md → W_CASE_DUPLICATE
addBatch(db, {
  nodes: [
    { key: 'file:/A.md', name: 'A.md', attrs: { path: '/A.md' } },
    { key: 'file:/a.md', name: 'a.md', attrs: { path: '/a.md' } },
  ],
  edges: [
    { from: 'folder:/', slot: 'children', to: 'file:/A.md' },
    { from: 'folder:/', slot: 'children', to: 'file:/a.md' },
  ],
})
const inv = checkInvariants(db, dbDir)
assert.ok(inv.warnings.some((w) => w.code === 'W_CASE_DUPLICATE'), '应报告大小写重名')
console.log('PASS case duplicate warning', JSON.stringify(inv.warnings.filter((w) => w.code === 'W_CASE_DUPLICATE')))

try {
  db.close()
} catch {
  /* ignore */
}
rmSync(base, { recursive: true, force: true, maxRetries: 3 })
console.log('repeatcheck OK')
