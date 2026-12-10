// 3000 文件的 adopt 基准：自建临时目录，跑完可重复
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createProject, adoptProject } from '../lib/project.js'
import { chunkFile } from '../lib/ast/index.js'

const dir = join(tmpdir(), 'layered-bench3')
const N = Number(process.argv[2] ?? 3000)
rmSync(dir, { recursive: true, force: true })
for (let i = 0; i < N; i++) {
  const sub = join(dir, 'd' + (i % 30))
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'f' + i + '.md'), `# file ${i}\n\nline one\nline two\nline three\n`)
}
const ta = async (label, fn) => { const s = Date.now(); const r = await fn(); const ms = Date.now() - s; console.log(label, ms + 'ms'); return { r, ms } }
createProject(dir, { force: true })
const { r: s0, ms: m0 } = await ta('initial adopt', () => adoptProject(dir, { maxFiles: 1e6 }))
console.log(JSON.stringify({ files: s0.files, chunks: s0.chunks, changed: s0.changed.length }))
const { ms: m1 } = await ta('re-adopt unchanged', () => adoptProject(dir, { maxFiles: 1e6 }))
const { ms: m2 } = await ta('re-adopt 3 changed', () => { writeFileSync(join(dir, 'd0', 'f0.md'), '# changed x\n\nnew\n'); return adoptProject(dir, { maxFiles: 1e6 }) })
const text = readFileSync(join(dir, 'd0', 'f0.md'), 'utf8')
const s = process.hrtime.bigint(); for (let i = 0; i < N; i++) chunkFile(text, 'md')
console.log('chunkFile x' + N, (Number(process.hrtime.bigint() - s) / 1e6).toFixed(1) + 'ms')
console.log('ms/file', (m0 / N).toFixed(2), '| ms/file unchanged', (m1 / N).toFixed(2), '| ms/file 3-changed run', (m2 / N).toFixed(2))
rmSync(dir, { recursive: true, force: true })
console.log('cleanup ok')
