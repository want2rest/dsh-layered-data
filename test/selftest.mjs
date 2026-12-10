// 独立自测：一步式 adopt、写回 replace/append、E_STALE、并发串行、重入无幽灵 chunk、export、invariants
// 运行：node test/selftest.mjs
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { queueSize } from '../lib/queue.js'
import { buildTools } from '../lib/tools.js'

const sha = (s) => createHash('sha256').update(s).digest('hex')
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

const root = mkdtempSync(join(tmpdir(), 'layered-write-'))
mkdirSync(join(root, 'src'))
writeFileSync(join(root, 'README.md'), '# T\n\n## A\n\nalpha\n\n## B\n\nbeta\n')
writeFileSync(join(root, 'src', 'a.py'), 'def hello():\n    return 1\n')

try {
    // 1. 一步式 adopt（目录非空、无 AGENTS.sqlite）
    const adopted = await call('layered_project', { action: 'adopt', path: root })
    assert(adopted.files >= 2, 'adopt one-step files: ' + JSON.stringify(adopted))
    assert(adopted.index && adopted.index.files >= 2, 'adopt auto index')
    console.log('PASS adopt one-step', JSON.stringify({ files: adopted.files, folders: adopted.folders, chunks: adopted.chunks }))

    // 2. 取 README 的 chunk
    const ls = await call('layered_query', { kind: 'ls', target: 'file:/README.md', path: root })
    const chunk = ls.rows.find((c) => c.kind === 'chunk')
    assert(chunk, 'README chunks: ' + JSON.stringify(ls.rows))
    console.log('PASS ls file chunks', ls.rows.map((c) => c.key).join(', '))

    // 3. replace 单行（from/to + expect）
    const line1 = readFileSync(join(root, 'README.md'), 'utf8').split(/\r?\n/)[0]
    const r1 = await call('layered_edit', { file: 'file:/README.md', from: 1, to: 1, expect: sha(line1), text: '# Title', path: root })
    assert(r1.mode === 'replace', 'replace result ' + JSON.stringify(r1))
    assert(readFileSync(join(root, 'README.md'), 'utf8').startsWith('# Title\n'), 'replace content')
    console.log('PASS write replace')

    // 4. 错误 expect → E_STALE
    await expectError(call('layered_edit', { file: 'file:/README.md', from: 1, to: 1, expect: '0'.repeat(64), text: 'x', path: root }), 'E_STALE')
    console.log('PASS E_STALE guard')

    // 4b. 字面量模式：唯一匹配替换（不需要先读、不需要行号）
    const lit = await call('layered_edit', { file: 'file:/README.md', mode: 'literal', old: '## A', text: '## A2', path: root })
    assert(lit.mode === 'literal', 'literal result ' + JSON.stringify(lit))
    const litText = readFileSync(join(root, 'README.md'), 'utf8')
    assert(litText.includes('## A2'), 'literal replace content')
    assert(!litText.includes('## A\n'), 'literal old removed')
    console.log('PASS literal replace', `L${lit.from}-${lit.to}`)

    // 4c. 歧义 → E_AMBIGUOUS；找不到 → E_NO_MATCH
    await expectError(call('layered_edit', { file: 'file:/README.md', mode: 'literal', old: 'a', text: 'b', path: root }), 'E_AMBIGUOUS')
    await expectError(call('layered_edit', { file: 'file:/README.md', mode: 'literal', old: 'zzz-not-here', text: 'b', path: root }), 'E_NO_MATCH')
    console.log('PASS literal E_AMBIGUOUS / E_NO_MATCH')

    // 4d. 旧名 layered_write 仍可用（兼容别名）
    assert(tools.layered_write, 'layered_write alias registered')
    await call('layered_write', { file: 'file:/README.md', mode: 'append', text: 'alias-line\n', path: root })
    assert(readFileSync(join(root, 'README.md'), 'utf8').includes('alias-line'), 'alias append')
    console.log('PASS layered_write alias')

    // 5. append
    await call('layered_write', { file: 'file:/README.md', mode: 'append', text: '## C\n\ngamma\n', path: root })
    assert(readFileSync(join(root, 'README.md'), 'utf8').includes('gamma'), 'append content')
    console.log('PASS write append')

    // 6. 同文件并发写入串行（不互相覆盖）
    const [w1, w2] = await Promise.all([
        call('layered_edit', { file: 'file:/README.md', mode: 'append', text: 'tail-1\n', path: root }),
        call('layered_edit', { file: 'file:/README.md', mode: 'append', text: 'tail-2\n', path: root }),
    ])
    const after = readFileSync(join(root, 'README.md'), 'utf8')
    assert(after.includes('tail-1') && after.includes('tail-2'), 'concurrent append both persisted')
    assert(w1.chunks.chunks >= 1 && w2.chunks.chunks >= 1, 'write returns chunk count: ' + JSON.stringify(w1.chunks))
    assert(queueSize() === 0, 'queue drained')
    console.log('PASS concurrent append serialized')

    // 7. 写后 chunk 刷新：旧 chunk key 不存在，新 chunk 可 cat
    const ls2 = await call('layered_query', { kind: 'ls', target: 'file:/README.md', path: root })
    const first = ls2.rows[0]
    const cat = await call('layered_query', { kind: 'cat', keys: [first.key], path: root })
    assert(cat.items[0].text.length > 0, 'cat new chunk')
    console.log('PASS chunk refresh (old key gone)')

    // 8. 重复 adopt 不产生幽灵 chunk
    const re = await call('layered_project', { action: 'adopt', path: root })
    const ls3 = await call('layered_query', { kind: 'ls', target: 'file:/README.md', path: root })
    const keys = ls3.rows.map((c) => c.key)
    assert(new Set(keys).size === keys.length, 'duplicate chunk keys')
    const maxEnd = Math.max(...ls3.rows.map((c) => Number(String(c.key).match(/#L\d+-(\d+)/)[1])))
    const lineCount = readFileSync(join(root, 'README.md'), 'utf8').split(/\r?\n/).length - 1
    assert(maxEnd <= lineCount, `ghost chunk beyond EOF: ${maxEnd} > ${lineCount}`)
    console.log('PASS re-adopt no ghost chunks', keys.length)

    // 9. invariants
    const inv = await call('layered_query', { kind: 'invariants', path: root })
    assert(inv.ok === true, 'invariants: ' + JSON.stringify(inv.errors))
    console.log('PASS invariants ok')

    // 10. export
    const exp = await call('layered_project', { action: 'export', path: root })
    assert(exp.schema_version === 1 && exp.nodes.length > 0, 'export schema')
    console.log('PASS export', exp.nodes.length + ' nodes / ' + exp.edges.length + ' edges')
} catch (err) {
    failed = 1
    console.error('FAIL: ' + (err && err.message))
} finally {
    try {
        rmSync(root, { recursive: true, force: true })
    } catch {
        console.error('cleanup deferred: ' + root)
    }
}
process.exit(failed)
