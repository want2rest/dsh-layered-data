import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dbFile } from './project.js'
import { layerError, clampInt, sha256 } from './util.js'
import { findNode, findNodeMaybe, assertInside, normPath, parseChunkKey, splitKey, decorate } from './path.js'
import { listKinds, slotsOfKind } from './registry.js'
import { ensureSearch, hasIndex, searchIndex } from './search.js'

const searchReady = new WeakSet()
function ensureSearchOnce(db) {
  if (searchReady.has(db)) return
  ensureSearch(db)
  searchReady.add(db)
}

export function schema(db) {
  return { schema_version: Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? 0), kinds: listKinds(db) }
}

export function stats(db, root) {
  const kinds = db
    .prepare('SELECT k.name, COUNT(n.id) AS n FROM kind k LEFT JOIN node n ON n.kind_id = k.id GROUP BY k.id ORDER BY n DESC')
    .all()
  const slots = db
    .prepare(
      `SELECT k.name AS kind, s.name AS slot, s.class, COUNT(e.from_id) AS edges
         FROM slot s JOIN kind k ON k.id = s.kind_id LEFT JOIN edge e ON e.slot_id = s.id
        GROUP BY s.id ORDER BY edges DESC`,
    )
    .all()
  const file = dbFile(root)
  let bytes = 0
  try {
    bytes = statSync(file).size
  } catch {
    /* ignore */
  }
  return { db: file, bytes, nodes: kinds.reduce((a, r) => a + r.n, 0), kinds, slots }
}

export function ls(db, ref, { slots = null, all = false, limit = 50, offset = 0 } = {}) {
  const node = findNode(db, ref)
  const kindRow = db.prepare('SELECT id FROM kind WHERE name = ?').get(node.kind)
  let slotRows = slotsOfKind(db, kindRow.id)
  if (slots && slots.length) slotRows = slotRows.filter((s) => slots.includes(s.name))
  if (!all) slotRows = slotRows.filter((s) => s.name !== '_meta')
  const cap = Math.max(1, limit)
  let skip = Math.max(0, offset)
  let taken = 0
  const rows = []
  const counts = {}
  const returned = {}
  let total = 0
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM edge WHERE from_id = ? AND slot_id = ?')
  const pageStmt = db.prepare(
    `SELECT s.name AS slot, e.ord AS ord, n.key, n.name, k.name AS kind, n.out_deg, n.in_deg, n.attrs
       FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id JOIN kind k ON k.id = n.kind_id
      WHERE e.from_id = ? AND e.slot_id = ? ORDER BY e.ord, n.key LIMIT ? OFFSET ?`,
  )
  for (const slot of slotRows) {
    const c = countStmt.get(node.id, slot.id).n
    counts[slot.name] = c
    total += c
    const skipHere = Math.min(skip, c)
    skip -= skipHere
    const take = Math.min(Math.max(0, cap - taken), c - skipHere)
    returned[slot.name] = take
    if (take > 0) {
      for (const r of pageStmt.all(node.id, slot.id, take, skipHere)) {
        rows.push({ slot: r.slot, ord: r.ord, key: r.key, name: r.name, kind: r.kind, child_count: r.out_deg, in_deg: r.in_deg, attrs: JSON.parse(r.attrs ?? '{}') })
      }
      taken += take
    }
  }
  const nextOffset = offset + rows.length < total ? offset + rows.length : null
  const truncatedSlots = nextOffset === null ? [] : slotRows.filter((s) => counts[s.name] > returned[s.name]).map((s) => s.name)
  return {
    node: summary(node),
    total,
    counts,
    truncated: nextOffset !== null,
    truncated_slots: truncatedSlots,
    rows,
    next_offset: nextOffset,
  }
}

export function tree(db, ref, { depth = 2, maxNodes = 500 } = {}) {
  const node = findNode(db, ref)
  let count = 0
  let truncated = false
  const childrenStmt = db.prepare(
    `SELECT n.key, n.name, k.name AS kind, n.out_deg, s.class
       FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id JOIN kind k ON k.id = n.kind_id
      WHERE e.from_id = ? AND s.class = 'composition' ORDER BY e.ord, n.key`,
  )
  const build = (row, level) => {
    if (count >= maxNodes) {
      truncated = true
      return null
    }
    count++
    const out = { key: row.key, name: row.name, kind: row.kind, child_count: row.out_deg, children: [] }
    if (level < depth) {
      for (const child of childrenStmt.all(db.prepare('SELECT id FROM node WHERE key = ?').get(row.key).id)) {
        const built = build(child, level + 1)
        if (!built) break
        out.children.push(built)
      }
    }
    return out
  }
  const rootId = db.prepare('SELECT id FROM node WHERE key = ?').get(node.key).id
  const root = build({ key: node.key, name: node.name, kind: node.kind, out_deg: node.out_deg }, 0)
  return { root, nodes: count, truncated, _rootId: rootId }
}

export function find(db, { root = null, under = '/', pattern = null, q = null, kinds = null, limit = 50, offset = 0 } = {}) {
  const base = normPath(under)
  const clauses = []
  const params = []
  if (base !== '/') {
    clauses.push('(n.key LIKE ? OR n.key LIKE ?)')
    params.push(`folder:${base}/%`, `file:${base}/%`)
  } else {
    clauses.push("(n.key LIKE 'folder:/%' OR n.key LIKE 'file:/%')")
  }
  if (pattern) {
    clauses.push('n.name LIKE ?')
    params.push(`%${pattern}%`)
  }
  if (kinds && kinds.length) {
    clauses.push(`k.name IN (${kinds.map(() => '?').join(',')})`)
    params.push(...kinds)
  }
  const select = `SELECT n.key, n.name, k.name AS kind, n.out_deg, n.in_deg, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id
        WHERE ${clauses.join(' AND ')} ORDER BY n.key`
  if (q) {
    const needle = String(q)
    ensureSearchOnce(db)
    if (hasIndex(db)) {
      const { mode: source, rows: hits } = searchIndex(db, needle, { limit, offset })
      const filtered = hits.filter((h) => {
        if (base !== '/' && !h.key.startsWith(`file:${base}/`)) return false
        if (kinds && kinds.length && !kinds.includes('file')) return false
        return true
      })
      return { mode: 'content', source, rows: filtered, total: hits.length, next_offset: null }
    }
    // 无索引时回退：按行扫描磁盘（有界）
    const lower = needle.toLowerCase()
    const candidates = db.prepare(`${select} LIMIT ?`).all(...params, 2000)
    const hits = []
    let scanned = 0
    let timedOut = false
    const deadline = Date.now() + 3000
    for (const row of candidates) {
      if (row.kind !== 'file' || hits.length >= Math.max(1, limit)) continue
      if (!root) break
      if (Date.now() > deadline) {
        timedOut = true
        break
      }
      const attrs = JSON.parse(row.attrs ?? '{}')
      const abs = assertInside(root, attrs.path ?? '')
      if (!existsSync(abs)) continue
      let buf
      try {
        if (statSync(abs).size > 2 * 1024 * 1024) continue
        buf = readFileSync(abs)
      } catch {
        continue
      }
      scanned++
      if (buf.includes(0)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(lower)) {
          hits.push({ key: row.key, name: row.name, kind: row.kind, path: attrs.path ?? null, line: i + 1, text: lines[i].slice(0, 200) })
          if (hits.length >= Math.max(1, limit)) break
        }
      }
    }
    return { mode: 'content', rows: hits, total: hits.length, scanned, timed_out: timedOut, next_offset: null }
  }
  const rows = db
    .prepare(`${select} LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, limit), Math.max(0, offset))
  const total = db.prepare(`SELECT COUNT(*) AS n FROM node n JOIN kind k ON k.id = n.kind_id WHERE ${clauses.join(' AND ')}`).get(...params).n
  return {
    mode: 'name',
    rows: rows.map((r) => ({ key: r.key, name: r.name, kind: r.kind, out_deg: r.out_deg, in_deg: r.in_deg, attrs: JSON.parse(r.attrs ?? '{}') })),
    total,
    next_offset: offset + rows.length < total ? offset + rows.length : null,
  }
}

export function rows(db, { kind = null, name = null, limit = 100, offset = 0 } = {}) {
  const clauses = []
  const params = []
  if (kind) {
    clauses.push('k.name = ?')
    params.push(kind)
  }
  if (name) {
    clauses.push('n.name LIKE ?')
    params.push(`%${name}%`)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const list = db
    .prepare(`SELECT n.key, n.name, k.name AS kind, n.out_deg, n.in_deg, n.attrs, n.content_hash FROM node n JOIN kind k ON k.id = n.kind_id ${where} ORDER BY n.key LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, limit), Math.max(0, offset))
  return {
    rows: list.map((r) => ({
      key: r.key, name: r.name, kind: r.kind, out_deg: r.out_deg, in_deg: r.in_deg,
      attrs: JSON.parse(r.attrs ?? '{}'), hash: r.content_hash ?? null,
    })),
    next_offset: list.length === limit ? offset + list.length : null,
  }
}

export function cat(db, root, { keys, span = null, maxChars = 4096 } = {}) {
  if (!Array.isArray(keys) || !keys.length) throw layerError('E_BAD_ARGS', 'cat needs keys:[...]')
  if (keys.length > 10) throw layerError('E_LIMIT', 'cat accepts at most 10 keys')
  const out = []
  for (const ref of keys) {
    const node = findNode(db, ref)
    let filePath = null
    let start = null
    let end = null
    if (node.kind === 'file') {
      filePath = splitKey(node.key).rest
    } else if (node.kind === 'chunk') {
      const parsed = parseChunkKey(node.key)
      filePath = parsed.filePath
      start = parsed.start
      end = parsed.end
    } else {
      throw layerError('E_BAD_TARGET', `cat works on file/chunk nodes, got ${node.kind}`)
    }
    if (Array.isArray(span) && span.length === 2) {
      start = Number(span[0])
      end = Number(span[1])
    }
    const abs = assertInside(root, filePath)
    if (!existsSync(abs)) {
      out.push({ key: node.key, path: filePath, missing: true })
      continue
    }
    const buf = readFileSync(abs)
    const stale = node.kind === 'file' && node.hash ? sha256(buf) !== node.hash : false
    let text = buf.toString('utf8')
    if (start && end) {
      text = text.split(/\r?\n/).slice(Math.max(0, start - 1), end).join('\n')
    }
    const truncated = text.length > maxChars
    out.push({
      key: node.key,
      path: filePath,
      start_line: start,
      end_line: end,
      stale,
      truncated,
      text: truncated ? text.slice(0, maxChars) : text,
    })
  }
  return { items: out }
}

export function outline(db, ref, { types = null, limit = 200 } = {}) {
  const node = findNode(db, ref)
  if (node.kind !== 'file') throw layerError('E_BAD_TARGET', `outline 需要 file 节点，收到 ${node.kind}`)
  const prefix = `chunk:${normPath(splitKey(node.key).rest)}#L`
  const prefixEnd = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
  // 取该文件的全部块（含嵌套子块），按起始行排序；父子关系单独取
  const rows = db
    .prepare(
      `SELECT key, name, attrs, json_extract(attrs, '$.span.start_line') AS start_line
         FROM node WHERE key >= ? AND key < ? ORDER BY start_line LIMIT ?`,
    )
    .all(prefix, prefixEnd, Math.max(1, limit))
  const items = []
  const parentRows = db
    .prepare(
      `SELECT p.key AS parent, c.key AS child FROM edge e JOIN slot s ON s.id = e.slot_id
         JOIN node p ON p.id = e.from_id JOIN node c ON c.id = e.to_id
        WHERE s.name = 'children' AND p.key >= ? AND p.key < ?`,
    )
    .all(prefix, prefixEnd)
  const parentOf = new Map(parentRows.map((row) => [row.child, row.parent]))
  for (const r of rows) {
    const a = JSON.parse(r.attrs ?? '{}')
    if (types && !types.includes(a.type)) continue
    items.push({
      key: r.key,
      type: a.type ?? null,
      level: a.level ?? null,
      lang: a.lang ?? null,
      engine: a.engine ?? null,
      ...(a.rows ? { rows: a.rows } : {}),
      span: a.span ?? null,
      name: r.name ?? null,
      parent: parentOf.get(r.key) ?? null,
    })
  }
  return { file: node.key, total: rows.length, count: items.length, items, truncated: rows.length >= Math.max(1, limit) }
}

export function route(db, ref) {
  const raw = String(ref ?? '')
  const path = normPath(raw)
  const node = findNodeMaybe(db, raw.startsWith('/') ? path : raw.startsWith('folder:') || raw.startsWith('file:') || raw.startsWith('chunk:') ? raw : path) ?? findByRoute(db, path)
  if (!node) return { path, found: false }
  const chunks = []
  if (node.kind === 'file') {
    const rows = db
      .prepare(
        `SELECT n.key, n.name, n.attrs FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id
          WHERE e.from_id = ? AND s.name = 'chunks' ORDER BY e.ord LIMIT 200`,
      )
      .all(node.id)
    for (const r of rows) chunks.push({ key: r.key, name: r.name, ...JSON.parse(r.attrs ?? '{}') })
  }
  return { path, found: true, node: summary(node), chunks }
}

/** Node that declared attrs.route = path (layered_create target:route). */
function findByRoute(db, path) {
  const bare = path.replace(/^\/+/, '')
  const row = db
    .prepare("SELECT * FROM node WHERE json_extract(attrs, '$.route') IN (?, ?)")
    .get(path, bare)
  if (!row) return null
  const kind = db.prepare('SELECT name FROM kind WHERE id = ?').get(row.kind_id)
  return decorate(db, row, kind.name)
}

export function paths(db, { from, to, maxDepth = 4, limit = 10 } = {}) {
  const src = findNode(db, from)
  const dst = findNode(db, to)
  const adj = new Map()
  const stmt = db.prepare('SELECT to_id FROM edge WHERE from_id = ?')
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key FROM node').all()) byId.set(r.id, r.key)
  const neighbours = (id) => {
    if (!adj.has(id)) adj.set(id, stmt.all(id).map((r) => r.to_id))
    return adj.get(id)
  }
  const results = []
  const walk = (id, trail) => {
    if (results.length >= limit || trail.length > maxDepth + 1) return
    if (id === dst.id) {
      results.push(trail.slice())
      return
    }
    for (const next of neighbours(id)) {
      if (trail.includes(next)) continue
      trail.push(next)
      walk(next, trail)
      trail.pop()
    }
  }
  walk(src.id, [src.id])
  return { paths: results.map((ids) => ids.map((id) => byId.get(id))), found: results.length > 0 }
}

export function cycles(db) {
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key FROM node').all()) byId.set(r.id, r.key)
  const adj = new Map()
  const stmt = db.prepare(
    `SELECT e.to_id FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.from_id = ? AND s.class = 'composition'`,
  )
  const adjOf = (id) => {
    if (!adj.has(id)) adj.set(id, stmt.all(id).map((r) => r.to_id))
    return adj.get(id)
  }
  const state = new Map()
  const out = []
  const visit = (id, trail) => {
    if (out.length >= 20) return
    const st = state.get(id)
    if (st === 1) {
      const at = trail.indexOf(id)
      out.push(trail.slice(at).map((x) => byId.get(x)))
      return
    }
    if (st === 2) return
    state.set(id, 1)
    trail.push(id)
    for (const next of adjOf(id)) visit(next, trail)
    trail.pop()
    state.set(id, 2)
  }
  for (const id of byId.keys()) if (!state.has(id)) visit(id, [])
  return { cycles: out, ok: out.length === 0 }
}

export function subgraph(db, { from = '/', depth = 3, direction = 'out', maxNodes = 300 } = {}) {
  const start = findNode(db, from)
  const seen = new Set([start.id])
  const order = [start.id]
  const edges = []
  const outStmt = db.prepare(
    `SELECT e.to_id AS other, e.slot_id, s.name AS slot, s.class, e.ord FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.from_id = ?`,
  )
  const inStmt = db.prepare(
    `SELECT e.from_id AS other, e.slot_id, s.name AS slot, s.class, e.ord FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.to_id = ?`,
  )
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key, name, kind_id FROM node').all()) byId.set(r.id, r)
  const front = [start.id]
  for (let level = 0; level < depth && front.length; level++) {
    const next = []
    for (const id of front) {
      const list = []
      if (direction !== 'in') list.push(...outStmt.all(id).map((r) => ({ ...r, dir: 'out' })))
      if (direction !== 'out') list.push(...inStmt.all(id).map((r) => ({ ...r, dir: 'in' })))
      for (const r of list) {
        const key = byId.get(r.other)?.key
        if (!key) continue
        edges.push({ from: byId.get(id).key, slot: r.slot, class: r.class, to: key, direction: r.dir })
        if (!seen.has(r.other) && seen.size < maxNodes) {
          seen.add(r.other)
          next.push(r.other)
          order.push(r.other)
        }
      }
    }
    front.length = 0
    front.push(...next)
    if (seen.size >= maxNodes) break
  }
  const kindName = db.prepare('SELECT name FROM kind WHERE id = ?')
  return {
    nodes: order.map((id) => ({ key: byId.get(id).key, name: byId.get(id).name, kind: kindName.get(byId.get(id).kind_id).name })),
    edges: dedupeEdges(edges),
    truncated: seen.size >= maxNodes,
  }
}

function dedupeEdges(edges) {
  const seen = new Set()
  const out = []
  for (const e of edges) {
    const sig = `${e.from}|${e.slot}|${e.to}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push(e)
  }
  return out
}

function summary(node) {
  return { key: node.key, kind: node.kind, name: node.name, attrs: node.attrs, out_deg: node.out_deg, in_deg: node.in_deg }
}

export { clampInt }
