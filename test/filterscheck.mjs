import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createProject, openProject, closeProject, adoptProject, dbFile, discover } from '../lib/project.js'
import { rebuildSearch } from '../lib/search.js'

const root = mkdtempSync(join(tmpdir(), 'layered-filters-'))
for (const [p, body] of [
  ['README.md', '# readme\n'],
  ['src/a.py', 'def a():\n  return 1\n'],
  ['src/b.py', 'def b():\n  return 2\n'],
  ['src/skip/c.py', 'def c():\n  return 3\n'],
  ['docs/x.md', '# x\n'],
  ['docs/sub/y.md', '# y\n'],
  ['data/z.csv', 'a,b\n'],
  ['dist/out.js', 'var o = 1\n'],
]) {
  mkdirSync(join(root, p, '..'), { recursive: true })
  writeFileSync(join(root, p), body)
}
const created = createProject(root, { dbFile: 'db/index.sqlite' })
const cfg = JSON.parse(readFileSync(join(root, '.layered', 'config.json'), 'utf8'))
console.log(cfg.db === 'db/index.sqlite' ? 'PASS config db name' : 'FAIL config db', JSON.stringify(cfg))
console.log(created.file === join(root, 'db', 'index.sqlite') ? 'PASS db path' : 'FAIL db path ' + created.file)
const adopted = await adoptProject(root, { include: ['src', 'docs/*.md', 'README.md'], exclude: ['src/skip'] })
console.log('adopt stats', JSON.stringify({ folders: adopted.folders, files: adopted.files, filtered: adopted.filtered, chunks: adopted.chunks }))
const project = openProject(root)
try {
  const keys = project.db.prepare("SELECT n.key FROM node n JOIN kind k ON k.id=n.kind_id WHERE k.name='file' ORDER BY n.key").all().map((r) => r.key)
  console.log('files', JSON.stringify(keys))
  const want = ['file:/README.md', 'file:/docs/x.md', 'file:/src/a.py', 'file:/src/b.py']
  console.log(JSON.stringify(keys) === JSON.stringify(want) ? 'PASS include/exclude' : 'FAIL files')
  const docs = project.db.prepare("SELECT attrs FROM node WHERE key='folder:/docs'").get()
  const docsAttrs = JSON.parse(docs?.attrs ?? '{}')
  console.log(docsAttrs.partial === true ? 'PASS partial container' : 'FAIL partial ' + JSON.stringify(docsAttrs))
  const dbIndexed = keys.includes('file:/db/index.sqlite')
  console.log(dbIndexed ? 'FAIL db indexed' : 'PASS db not indexed')
  const found = discover(root)
  console.log(found.found && found.path === root ? 'PASS discover' : 'FAIL discover', dbFile(root))
  const re = rebuildSearch(project.db, root, { include: ['src'] })
  console.log(re.files === 2 ? 'PASS reindex include' : 'FAIL reindex ' + re.files)
  const rows = project.db.prepare('SELECT COUNT(*) AS n FROM search_doc').get().n
  console.log(rows === 2 ? 'PASS index rows' : 'FAIL rows ' + rows)
} finally {
  closeProject(project)
  rmSync(root, { recursive: true, force: true })
}
