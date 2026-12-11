import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { openDb, ensureSchema, getMeta, setMeta, recomputeDegrees, stmt, tx } from './db.js'
import { layerError, nowIso, sha256 } from './util.js'
import { chunkKey, keyOf, normPath } from './path.js'
import { chunkFile, nestBlocks } from './ast/index.js'

const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.layered', '.dsh', '.idea', '.vscode',
  'dist', 'build', 'out', 'target', 'coverage', '.next', '.cache', '__pycache__',
  '.venv', 'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
])

const IGNORED_FILES = /(\.min\.(js|css)|\.map$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$|\.DS_Store$|Thumbs\.db$|^AGENTS\.sqlite(-wal|-shm)?$)/i
const TEXT_EXT = /\.(md|markdown|mdx|txt|rst|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|kts|c|h|cc|cpp|hpp|cs|rb|php|swift|scala|lua|sh|bash|zsh|ps1|bat|sql|yaml|yml|json|jsonc|toml|ini|cfg|conf|env|editorconfig|ipynb|csv|tsv|css|scss|less|html|htm|xml|svg|vue|svelte)$/i
const LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'tsx', jsx: 'javascript',
  py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp',
  hpp: 'cpp', cs: 'csharp', rb: 'ruby', php: 'php', swift: 'swift', scala: 'scala', lua: 'lua',
  sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell', sql: 'sql', md: 'markdown',
  markdown: 'markdown', mdx: 'mdx', yaml: 'yaml', yml: 'yaml', json: 'json', jsonc: 'json', toml: 'toml', css: 'css',
  ini: 'ini', cfg: 'ini', env: 'env', editorconfig: 'editorconfig', ipynb: 'ipynb', csv: 'csv', tsv: 'tsv',
  scss: 'scss', less: 'less', html: 'html', htm: 'html', xml: 'xml', svg: 'svg', vue: 'vue', svelte: 'svelte',
}

export const DEFAULT_DB = 'AGENTS.sqlite'
const CONFIG_DIR = '.layered'
const CONFIG_FILE = 'config.json'

export function configPath(dir) {
  return join(resolve(String(dir ?? '.')), CONFIG_DIR, CONFIG_FILE)
}

export function readConfig(dir) {
  try {
    const cfg = JSON.parse(readFileSync(configPath(dir), 'utf8'))
    return cfg && typeof cfg === 'object' ? cfg : null
  } catch {
    return null
  }
}

function writeConfig(dir, patch) {
  const root = resolve(String(dir ?? '.'))
  mkdirSync(join(root, CONFIG_DIR), { recursive: true })
  const prev = readConfig(root) ?? { schema_version: 1, format: 'layered-data' }
  writeFileSync(configPath(root), JSON.stringify({ ...prev, ...patch }, null, 2) + '\n', 'utf8')
}

function insideRoot(root, abs) {
  const rel = relative(root, abs)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function validateDbName(root, name) {
  const raw = String(name ?? '').trim()
  if (!raw) throw layerError('E_DB_NAME', 'db_file 不能为空')
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\')) {
    throw layerError('E_BAD_DB_PATH', `db_file 必须是相对项目根的路径: ${raw}`)
  }
  const norm = raw.replace(/\\/g, '/')
  if (norm.includes('\0')) throw layerError('E_BAD_DB_PATH', `db_file 含非法字符: ${raw}`)
  const parts = norm.split('/').filter(Boolean)
  if (parts.length === 2 && parts[0] === CONFIG_DIR) {
    // .layered/<name>：允许
  } else if (parts.length === 1) {
    // <root>/<name>：允许
  } else {
    throw layerError('E_BAD_DB_PATH', `数据库只能放在项目根或 ${CONFIG_DIR}/ 下: ${raw}`)
  }
  const leaf = parts[parts.length - 1]
  if (!leaf || leaf === '.' || leaf === '..') {
    throw layerError('E_BAD_DB_PATH', `db_file 文件名非法: ${raw}`)
  }
  if (!insideRoot(root, resolve(root, norm))) {
    throw layerError('E_BAD_DB_PATH', `db_file 越出项目根: ${raw}`)
  }
  return norm
}

/** 配置文件声明的数据库相对路径（默认 AGENTS.sqlite；配置损坏时回退默认名）。 */
function normalizePattern(raw) {
  return String(raw)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+$/, '')
}

function patternRe(glob) {
  const flags = process.platform === 'win32' ? 'i' : ''
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          re += '(?:.*/)?'
          i++
        } else {
          re += '.*'
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if ('.^$|+()[]{}'.includes(c)) {
      re += '\\' + c
    } else {
      re += c
    }
  }
  return new RegExp('^' + re + '$', flags)
}

/**
 * 路径过滤器：无通配符的条目按“目录/文件前缀”匹配（src 命中 src 与 src/**），
 * 含 * ? ** 的按通配匹配（* 单段、** 任意、? 单字符），大小写按平台。
 */
export function compilePathFilters(include = [], exclude = []) {
  const flags = process.platform === 'win32' ? 'i' : ''
  const compile = (patterns) =>
    (patterns ?? [])
      .filter((s) => typeof s === 'string' && s.trim())
      .map((raw) => {
        const glob = normalizePattern(raw)
        if (/[*?]/.test(glob)) return { raw: glob, kind: 'glob', re: patternRe(glob) }
        return { raw: glob, kind: 'prefix', re: new RegExp('^' + glob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:/|$)', flags) }
      })
  const includeSpecs = compile(include)
  const excludeSpecs = compile(exclude)
  const matches = (path, specs) => specs.some((s) => s.re.test(path))
  return {
    includeSpecs,
    excludeSpecs,
    active: includeSpecs.length > 0,
    /** 文件是否被纳入 */
    accept(path) {
      if (!path) return false
      if (matches(path, excludeSpecs)) return false
      return !this.active || matches(path, includeSpecs)
    },
    /** 目录是否值得进入 */
    walk(path) {
      if (!path) return true
      if (matches(path, excludeSpecs)) return false
      if (!this.active) return true
      if (matches(path, includeSpecs)) return true
      return includeSpecs.some((s) => (s.kind === 'prefix' ? s.raw.startsWith(path + '/') : s.raw.startsWith('**') || s.raw.startsWith(path + '/')))
    },
    /** 目录是本次 include 的祖先容器（不是完整命中的子树） */
    partial(path) {
      return this.active && path !== '' && !matches(path, includeSpecs) && this.walk(path)
    },
  }
}


export function dbRelative(dir) {
  const root = resolve(String(dir ?? '.'))
  const cfg = readConfig(root)
  const declared = cfg && typeof cfg.db === 'string' ? cfg.db.trim() : ''
  if (!declared) return DEFAULT_DB
  try {
    return validateDbName(root, declared)
  } catch {
    return DEFAULT_DB
  }
}

export function dbFile(dir) {
  const root = resolve(String(dir ?? '.'))
  return join(root, dbRelative(root))
}

export function isLayeredProject(dir) {
  const file = dbFile(dir)
  if (!existsSync(file)) return false
  try {
    const db = openDb(file)
    const ok = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node'").get())
    db.close()
    return ok
  } catch {
    return false
  }
}

function sqliteHeaderOK(file) {
  try {
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(16)
      return readSync(fd, buf, 0, 16, 0) === 16 && buf.toString('latin1') === 'SQLite format 3\0'
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

export function openProject(dir) {
  const root = resolve(String(dir ?? '.'))
  const file = dbFile(root)
  if (!existsSync(file)) {
    throw layerError('E_NO_PROJECT', `没有任何层状数据库: ${file}（只查项目根或 .layered/，不向上搜索）`, 'run layered_project action:create')
  }
  if (!sqliteHeaderOK(file)) {
    throw layerError('E_BAD_DB_FILE', `不是 SQLite 文件: ${file}`, '检查 db 配置，或移走该文件')
  }
  const db = openDb(file)
  try {
    ensureSchema(db)
  } catch (err) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
    throw err
  }
  return { root, db, file }
}

export function closeProject(project) {
  try {
    project?.db?.close()
  } catch {
    /* ignore */
  }
}

/** Walk up from `start` until a layered project root is found. */
export function discover(start) {
  let dir = resolve(String(start ?? process.cwd()))
  const visited = []
  for (;;) {
    visited.push(dir)
    if (isLayeredProject(dir)) {
      const db = openDb(dbFile(dir))
      try {
        return { found: true, path: dir, disabled: getMeta(db, 'disabled') === '1', visited }
      } finally {
        db.close()
      }
    }
    const parent = resolve(dir, '..')
    if (parent === dir) return { found: false, visited }
    dir = parent
  }
}

/** Ancestor chain plus a shallow descendant scan; cheap enough for interactive use. */
export function listProjects(start) {
  const seen = new Set()
  const out = []
  const push = (dir, via) => {
    const norm = resolve(dir)
    if (seen.has(norm) || !isLayeredProject(norm)) return
    seen.add(norm)
    const db = openDb(dbFile(norm))
    try {
      const nodes = db.prepare('SELECT COUNT(*) AS n FROM node').get().n
      out.push({ path: norm, via, nodes, disabled: getMeta(db, 'disabled') === '1', updated_at: getMeta(db, 'updated_at') })
    } finally {
      db.close()
    }
  }
  let dir = resolve(String(start ?? process.cwd()))
  for (;;) {
    push(dir, 'ancestor')
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  scanChildren(resolve(dir), 0, push)
  return out
}

function scanChildren(dir, depth, push) {
  if (depth > 2) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue
    const child = join(dir, entry.name)
    if (existsSync(dbFile(child))) push(child, 'descendant')
    else scanChildren(child, depth + 1, push)
  }
}

export function createProject(dir, { force = false, dbFile: name = DEFAULT_DB } = {}) {
  const root = resolve(String(dir ?? '.'))
  const rel = validateDbName(root, name)
  const file = join(root, rel)
  if (existsSync(file) && !force) {
    throw layerError('E_EXISTS', `layered database already exists at ${file}`, 'pass force:true to overwrite')
  }
  mkdirSync(root, { recursive: true })
  mkdirSync(dirname(file), { recursive: true })
  if (force) {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
    }
  }
  const db = openDb(file)
  try {
    ensureSchema(db)
    tx(db, () => {
      const now = new Date().toISOString()
      db.prepare(
        'INSERT OR IGNORE INTO node (kind_id, key, name, attrs, ord, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, 0, ?, ?)',
      ).run('folder', 'folder:/', '/', JSON.stringify({ root: true }), now, now)
      setMeta(db, 'updated_at', now)
    })
  } finally {
    db.close()
  }
  writeConfig(root, rel === DEFAULT_DB ? { schema_version: 1, format: 'layered-data' } : { schema_version: 1, format: 'layered-data', db: rel })
  return { path: root, file }
}

/** Soft remove (disable discovery) or purge the project's layered files. */
export function removeProject(dir, { purge = false, confirm } = {}) {
  const root = resolve(String(dir ?? '.'))
  const file = dbFile(root)
  if (!existsSync(file)) throw layerError('E_NO_PROJECT', `no layered database at ${file}`)
  if (!purge) {
    const db = openDb(file)
    try {
      setMeta(db, 'disabled', '1')
    } finally {
      db.close()
    }
    return { path: root, removed: false, disabled: true }
  }
  if (confirm !== 'DELETE') throw layerError('E_CONFIRM', 'purge needs confirm:"DELETE"')
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
  }
  for (const name of ['AGENTS.sqlite', 'AGENTS.sqlite-wal', 'AGENTS.sqlite-shm', 'AGENTS.md', 'README.md']) {
    const target = join(root, name)
    if (existsSync(target)) rmSync(target, { force: true })
  }
  rmSync(join(root, '.layered'), { recursive: true, force: true })
  return { path: root, removed: true, disabled: true }
}

const MAX_CHUNKS_PER_FILE = 200
const MAX_ADOPT_FILE_BYTES = 8 * 1024 * 1024

/**
 * Index an existing directory tree: folders, files (hash only) and spans.
 * 异步分批：每 batch 个条目提交一次事务，每 25 个条目让出事件循环一次（P1/P3）。
 */
export async function adoptProject(dir, { projectRoot, maxFiles = 3000, maxDepth = 8, chunks = true, nested = false, batch = 200, include = [], exclude = [] } = {}) {
  const root0 = resolve(String(projectRoot ?? dir ?? '.'))
  const scan = resolve(String(dir ?? root0))
  const rel0 = relative(root0, scan)
  if (rel0.startsWith('..') || isAbsolute(rel0)) throw layerError('E_BAD_ARGS', `扫描目录不在项目内: ${scan}`)
  const project = openProject(root0)
  const { db, root } = project
  const stats = { folders: 0, files: 0, chunks: 0, edges: 0, skipped: 0, filtered: 0, truncated: false, changed: [] }
  const filters = compilePathFilters(include, exclude)
  const dbRel = dbRelative(root).replace(/\\/g, '/')
  const skippedSample = []
  const skip = (path, reason) => {
    stats.skipped++
    if (skippedSample.length < 20) skippedSample.push({ path, reason })
  }
  let pending = 0
  let yielded = 0
  const checkpoint = async () => {
    pending++
    if (pending % batch === 0) {
      db.exec('COMMIT')
      db.exec('BEGIN')
    }
    yielded++
    if (yielded % 25 === 0) await new Promise((r) => setImmediate(r))
  }
  try {
    ensureRoot(db)
    db.exec('BEGIN')
    try {
      await walk(scan, rel0 ? '/' + rel0.replace(/\\/g, '/') : '/', 0)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
    recomputeDegrees(db, db.prepare('SELECT id FROM node').all().map((r) => r.id))
  } finally {
    closeProject(project)
  }
  stats.skipped_sample = skippedSample
  return stats

  async function walk(absDir, rel, depth) {
    if (depth > maxDepth) {
      stats.truncated = true
      return
    }
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      skip(rel, 'unreadable-dir')
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (stats.files + stats.folders >= maxFiles) {
        stats.truncated = true
        return
      }
      const name = entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(name)) continue
        const childRel = `${rel}${rel === '/' ? '' : '/'}${name}`
        const logical = childRel.replace(/^\/+/, '')
        if (!filters.walk(logical)) {
          skip(childRel, 'excluded-dir')
          stats.filtered++
          continue
        }
        // 嵌套子项目：自带 AGENTS.sqlite（或自定义库）的目录默认不索引（除非显式 nested:true）
        if (!nested && (existsSync(join(absDir, name, 'AGENTS.sqlite')) || existsSync(dbFile(join(absDir, name))))) {
          skip(childRel, 'nested-project')
          continue
        }
        const key = keyOf('folder', childRel)
        const attrs = { path: childRel }
        if (filters.partial(logical)) attrs.partial = true
        const id = upsertNode(db, 'folder', key, name, attrs, null)
        if (id) {
          stats.folders++
          addEdge(db, keyOf('folder', rel), 'children', key, stats)
        }
        await checkpoint()
        await walk(join(absDir, name), childRel, depth + 1)
      } else if (entry.isFile()) {
        const childRel = `${rel}${rel === '/' ? '' : '/'}${name}`
        if (IGNORED_FILES.test(name)) {
          skip(childRel, 'ignored-file')
          continue
        }
        const logical = childRel.replace(/^\/+/, '')
        if (logical === dbRel || logical.startsWith(dbRel + '-')) {
          skip(childRel, 'ignored-db')
          continue
        }
        if (!filters.accept(logical)) {
          skip(childRel, 'excluded')
          stats.filtered++
          continue
        }
        const abs = join(absDir, name)
        let st
        try {
          st = statSync(abs, { bigint: true })
        } catch {
          stats.skipped++
          continue
        }
        const size = Number(st.size)
        if (size > MAX_ADOPT_FILE_BYTES) {
          skip(childRel, 'too-large')
          continue
        }
        const ext = (name.split('.').pop() ?? '').toLowerCase()
        const base = name.toLowerCase()
        const lang = base === '.editorconfig' ? 'editorconfig' : LANG_BY_EXT[ext] ?? null
        const fileKey = keyOf('file', childRel)
        const mtimeNs = String(st.mtimeNs)
        const prev = stmt(db, 'SELECT content_hash, attrs FROM node WHERE key = ?').get(fileKey)
        const prevAttrs = prev ? JSON.parse(prev.attrs || '{}') : null
        // mtime 快路径：stat 未变则不读文件、不算 hash（保留 hash 兜底：命中 mtime 才跳过）
        if (prev && prevAttrs.mtime_ns === mtimeNs && Number(prevAttrs.size) === size) continue
        const buf = readFileSyncSafe(abs)
        if (!buf) {
          skip(childRel, 'unreadable')
          continue
        }
        const hash = sha256(buf)
        const isNew = !prev
        const changed = isNew || prev.content_hash !== hash
        upsertNode(db, 'file', fileKey, name, { path: childRel, size, lang, mtime_ns: mtimeNs }, hash)
        if (isNew) stats.files++
        if (!changed) continue
        stats.changed.push(fileKey)
        addEdge(db, keyOf('folder', rel), 'children', fileKey, stats)
        if (chunks && lang && TEXT_EXT.test(name) && !buf.includes(0)) {
          splitChunks(childRel, buf.toString('utf8'), lang, fileKey)
        }
        await checkpoint()
      }
    }
  }

  function splitChunks(filePath, text, lang, fileKey) {
    const out = syncFileChunks(db, fileKey, filePath, text, lang)
    stats.chunks += out.chunks
    stats.edges += out.edges
  }
}

/**
 * 同步一个文件的 chunk 节点与边：按块级 diff 只插入/更新/删除真正变化的块，
 * 保留未变块的 id 与边，避免整文件删除重建。调用方负责事务；返回统计。
 */
export function syncFileChunks(db, fileKey, filePath, text, lang) {
  const fileId = stmt(db, 'SELECT id FROM node WHERE key = ?').get(fileKey)?.id
  if (!fileId) return { chunks: 0, edges: 0 }
  const prefix = `chunk:${normPath(filePath)}#L`
  const prefixEnd = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
  // 去掉末尾换行，避免把最后一行的空串当成第 N+1 行
  let raw = String(text)
  if (raw.endsWith('\n')) raw = raw.slice(0, -1)
  if (raw.endsWith('\r')) raw = raw.slice(0, -1)
  const parsed = chunkFile(raw, lang)
  const lines = raw.trim() ? raw.split(/\r?\n/) : []
  const blocks = raw.trim() ? nestBlocks(parsed.chunks.slice(0, MAX_CHUNKS_PER_FILE)) : []
  // 旧块：范围查询走 node.key 索引
  const oldRows = stmt(db, 'SELECT id, key, content_hash, attrs FROM node WHERE key >= ? AND key < ?').all(prefix, prefixEnd)
  const oldByKey = new Map(oldRows.map((row) => [row.key, row]))
  const now = nowIso()
  const insertNode = stmt(
    db,
    'INSERT INTO node (kind_id, key, name, attrs, content_hash, ord, in_deg, out_deg, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, ?, 0, 0, 0, ?, ?)',
  )
  const updateNode = stmt(db, 'UPDATE node SET attrs = ?, content_hash = ?, updated_at = ? WHERE id = ?')
  const deleteNode = stmt(db, 'DELETE FROM node WHERE id = ?')
  const idByKey = new Map()
  const keep = new Set()
  let inserted = 0
  let updated = 0
  for (const block of blocks) {
    const key = chunkKey(filePath, block.start, block.end)
    const body = lines.slice(block.start - 1, block.end).join('\n')
    const attrs = {
      span: { start_line: block.start, end_line: block.end },
      lang,
      type: block.type ?? 'paragraph',
      engine: parsed.engine,
      ...(block.level ? { level: block.level } : {}),
      ...(block.rows ? { rows: block.rows } : {}),
    }
    const attrsJson = JSON.stringify(attrs)
    const hash = sha256(body)
    keep.add(key)
    const old = oldByKey.get(key)
    if (old) {
      idByKey.set(key, old.id)
      if (old.content_hash !== hash || old.attrs !== attrsJson) {
        updateNode.run(attrsJson, hash, now, old.id)
        updated++
      }
    } else {
      const id = Number(insertNode.run('chunk', key, block.name ?? null, attrsJson, hash, now, now).lastInsertRowid)
      idByKey.set(key, id)
      inserted++
    }
  }
  // 删除不再存在的旧块（边的 ON DELETE CASCADE 会一并清理）
  let removed = 0
  for (const row of oldRows) {
    if (!keep.has(row.key)) {
      deleteNode.run(row.id)
      removed++
    }
  }
  const chunkSlot = stmt(db, "SELECT id FROM slot WHERE name = 'chunks' LIMIT 1").get()
  const childSlot = stmt(db, "SELECT id FROM slot WHERE name = 'children' LIMIT 1").get()
  // 嵌套关系可能变化：先清掉本文件的 chunk 旧边（节点保留），再按 parent 重建
  if (chunkSlot && childSlot) {
    stmt(
      db,
      `DELETE FROM edge WHERE slot_id IN (?, ?) AND (from_id = ? OR from_id IN (SELECT id FROM node WHERE key >= ? AND key < ?))`,
    ).run(chunkSlot.id, childSlot.id, fileId, prefix, prefixEnd)
  }
  const insertEdge = stmt(db, 'INSERT OR IGNORE INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)')
  const updateEdgeOrd = stmt(db, 'UPDATE edge SET ord = ? WHERE from_id = ? AND slot_id = ? AND to_id = ?')
  let edges = 0
  for (const block of blocks) {
    const key = chunkKey(filePath, block.start, block.end)
    const id = idByKey.get(key)
    const parentId = block.parent && childSlot
      ? idByKey.get(chunkKey(filePath, block.parent.start, block.parent.end))
      : null
    const fromId = parentId ?? fileId
    const slotId = parentId ? childSlot.id : chunkSlot?.id
    if (!slotId) continue
    const info = insertEdge.run(fromId, slotId, id, block.start, '{}')
    if (info.changes === 0) updateEdgeOrd.run(block.start, fromId, slotId, id)
    edges++
  }
  // 只重算本次涉及的 chunk 度数（边数很小）；文件出度走 edge_from 索引
  const setDeg = stmt(
    db,
    'UPDATE node SET in_deg = (SELECT COUNT(*) FROM edge WHERE to_id = node.id), out_deg = (SELECT COUNT(*) FROM edge WHERE from_id = node.id) WHERE id = ?',
  )
  for (const id of idByKey.values()) setDeg.run(id)
  stmt(db, 'UPDATE node SET out_deg = (SELECT COUNT(*) FROM edge WHERE from_id = ?) WHERE id = ?').run(fileId, fileId)
  return { chunks: blocks.length, edges, inserted, updated, removed }
}

function ensureRoot(db) {
  const now = new Date().toISOString()
  stmt(
    db,
    'INSERT OR IGNORE INTO node (kind_id, key, name, attrs, ord, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, 0, ?, ?)',
  ).run('folder', 'folder:/', '/', JSON.stringify({ root: true }), now, now)
}

function upsertNode(db, kind, key, name, attrs, hash) {
  const now = new Date().toISOString()
  const existing = stmt(db, 'SELECT id FROM node WHERE key = ?').get(key)
  if (existing) {
    if (hash !== null) {
      stmt(db, 'UPDATE node SET attrs = ?, content_hash = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), hash, now, existing.id)
    } else if (kind === 'folder') {
      // 目录只写过部分内容（include 只命中深层）时会标 partial；之后全量 adopt 必须把该标记清掉。
      stmt(db, 'UPDATE node SET attrs = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), now, existing.id)
    }
    return null
  }
  const info = stmt(
    db,
    'INSERT INTO node (kind_id, key, name, attrs, content_hash, ord, in_deg, out_deg, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, ?, 0, 0, 0, ?, ?)',
  ).run(kind, key, name, JSON.stringify(attrs), hash, now, now)
  return Number(info.lastInsertRowid)
}

function addEdge(db, fromKey, slotName, toKey, stats) {
  const from = stmt(db, 'SELECT n.id, n.kind_id FROM node n WHERE n.key = ?').get(fromKey)
  const to = stmt(db, 'SELECT id FROM node WHERE key = ?').get(toKey)
  if (!from || !to) return
  const slot = stmt(db, 'SELECT id FROM slot WHERE kind_id = ? AND name = ?').get(from.kind_id, slotName)
  if (!slot) return
  const exists = stmt(db, 'SELECT 1 FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?').get(from.id, slot.id, to.id)
  if (exists) return
  const max = stmt(db, 'SELECT COALESCE(MAX(ord), 0) AS m FROM edge WHERE from_id = ? AND slot_id = ?').get(from.id, slot.id).m
  stmt(db, 'INSERT INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)').run(from.id, slot.id, to.id, max + 1, '{}')
  stmt(db, 'UPDATE node SET out_deg = out_deg + 1 WHERE id = ?').run(from.id)
  stmt(db, 'UPDATE node SET in_deg = in_deg + 1 WHERE id = ?').run(to.id)
  stats.edges++
}

function readFileSyncSafe(file) {
  try {
    return readFileSync(file)
  } catch {
    return null
  }
}

