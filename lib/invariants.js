import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from './util.js'
import { splitKey } from './path.js'

const CAP = 50

/** Structural and content invariants; errors must be empty before a commit. */
export function checkInvariants(db, root) {
  const errors = []
  const warnings = []

  // composition cycles
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key FROM node').all()) byId.set(r.id, r.key)
  const compAdj = new Map()
  const compStmt = db.prepare(
    `SELECT e.to_id FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.from_id = ? AND s.class = 'composition'`,
  )
  const adjOf = (id) => {
    if (!compAdj.has(id)) compAdj.set(id, compStmt.all(id).map((r) => r.to_id))
    return compAdj.get(id)
  }
  const state = new Map()
  const visit = (id, trail) => {
    if (state.get(id) === 1) {
      const at = trail.indexOf(id)
      errors.push({ code: 'E_CYCLE', detail: trail.slice(at).map((x) => byId.get(x)).join(' → ') })
      return
    }
    if (state.get(id) === 2) return
    state.set(id, 1)
    trail.push(id)
    for (const next of adjOf(id)) visit(next, trail)
    trail.pop()
    state.set(id, 2)
  }
  for (const id of byId.keys()) if (!state.has(id)) visit(id, [])
  if (errors.length > 20) errors.length = 20

  // files on disk: presence + hash drift
  const files = db
    .prepare("SELECT n.id, n.key, n.content_hash, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'")
    .all()
  const fileLines = new Map()
  let hashChecks = 0
  for (const f of files) {
    const path = splitKey(f.key).rest
    const abs = join(root, path)
    if (!existsSync(abs)) {
      if (errors.length < CAP) errors.push({ code: 'E_MISSING_FILE', detail: path })
      continue
    }
    if (hashChecks < CAP && f.content_hash) {
      try {
        const buf = readFileSync(abs)
        hashChecks++
        if (sha256(buf) !== f.content_hash) errors.push({ code: 'E_HASH_MISMATCH', detail: path })
        fileLines.set(f.id, buf.toString('utf8').split(/\r?\n/).length)
      } catch {
        /* unreadable, reported above as missing by existsSync if absent */
      }
    }
    if (!f.content_hash) warnings.push({ code: 'W_NO_HASH', detail: path })
  }

  // chunk spans must fit the file
  const chunks = db
    .prepare("SELECT n.id, n.key, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'chunk' LIMIT 2000")
    .all()
  let spanErrors = 0
  for (const c of chunks) {
    const attrs = JSON.parse(c.attrs ?? '{}')
    const span = attrs.span
    if (!span?.end_line) continue
    const path = splitKey(c.key).rest.split('#')[0]
    const fid = db.prepare('SELECT n.id FROM node n WHERE n.key = ?').get(`file:${path}`)?.id
    if (fid === undefined) continue
    const lines = fileLines.get(fid)
    if (lines !== undefined && span.end_line > lines && spanErrors < 10) {
      spanErrors++
      errors.push({ code: 'E_SPAN_OVERFLOW', detail: `${c.key} ends at ${span.end_line} > ${lines}` })
    }
  }

  // duplicate sibling file names under one folder（chunk 允许重名：嵌套方法/函数是合法的）
  const dups = db
    .prepare(
      `SELECT p.key AS parent, c.name AS name, COUNT(*) AS n
         FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node c ON c.id = e.to_id JOIN node p ON p.id = e.from_id
        WHERE s.class = 'composition' AND s.name = 'children'
          AND p.kind_id = (SELECT id FROM kind WHERE name = 'folder')
          AND c.kind_id = (SELECT id FROM kind WHERE name = 'file')
          AND c.name IS NOT NULL AND c.name <> ''
        GROUP BY e.from_id, c.name HAVING COUNT(*) > 1 LIMIT 20`,
    )
    .all()
  for (const d of dups) errors.push({ code: 'E_DUPLICATE_NAME', detail: `${d.parent} has ${d.n}× "${d.name}"` })

  // 同一父节点下的兄弟块行区间不得重叠（父子嵌套允许重叠，兄弟不允许）
  const siblings = db
    .prepare(
      `SELECT e.from_id AS pid, c.key, c.attrs
         FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node c ON c.id = e.to_id
        WHERE s.class = 'composition' AND s.name IN ('chunks', 'children')`,
    )
    .all()
  const spansByParent = new Map()
  for (const row of siblings) {
    const span = JSON.parse(row.attrs ?? '{}').span
    if (!span) continue
    if (!spansByParent.has(row.pid)) spansByParent.set(row.pid, [])
    spansByParent.get(row.pid).push({ key: row.key, start: span.start_line, end: span.end_line })
  }
  let overlapErrors = 0
  for (const [pid, rows] of spansByParent) {
    rows.sort((a, b) => a.start - b.start || a.end - b.end)
    for (let i = 1; i < rows.length && overlapErrors < 20; i++) {
      if (rows[i].start <= rows[i - 1].end) {
        overlapErrors++
        errors.push({
          code: 'E_OVERLAP',
          detail: `${pid}: ${rows[i - 1].key} (L${rows[i - 1].start}-${rows[i - 1].end}) overlaps ${rows[i].key} (L${rows[i].start}-${rows[i].end})`,
        })
      }
    }
  }

  // orphans (no incoming edge, not the root)
  const orphans = db
    .prepare("SELECT key FROM node WHERE in_deg = 0 AND key <> 'folder:/' ORDER BY key LIMIT 20")
    .all()
  for (const o of orphans) warnings.push({ code: 'W_ORPHAN', detail: o.key })

  // 同一父节点下仅大小写不同的兄弟名（Windows 大小写不敏感文件系统上会映射到同一文件）
  const siblingRows = db
    .prepare(
      `SELECT e.from_id AS pid, n.key AS child_key, n.name AS child_name
         FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id
        WHERE s.name = 'children' AND s.class = 'composition'`,
    )
    .all()
  const byParent = new Map()
  for (const row of siblingRows) {
    if (!byParent.has(row.pid)) byParent.set(row.pid, new Map())
    const group = byParent.get(row.pid)
    const lower = String(row.child_name ?? '').toLowerCase()
    if (!group.has(lower)) group.set(lower, [])
    group.get(lower).push(row.child_key)
  }
  for (const group of byParent.values()) {
    for (const keys of group.values()) {
      if (keys.length > 1) warnings.push({ code: 'W_CASE_DUPLICATE', detail: keys.join(' / ') })
    }
  }

  return { ok: errors.length === 0, errors, warnings, checked: { files: files.length, chunks: chunks.length, hash_checks: hashChecks } }
}
