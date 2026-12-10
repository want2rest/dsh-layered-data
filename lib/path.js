import { resolve, sep } from 'node:path'
import { layerError } from './util.js'

/**
 * 把项目相对路径解析成绝对路径，并强制限制在 root 内（拒绝 ../ 越界）。
 * 用于所有磁盘访问：write/cat/adopt 等。
 */
export function assertInside(root, relPath) {
  const base = resolve(String(root))
  const abs = resolve(base, '.' + normPath(relPath))
  const same = process.platform === 'win32' ? abs.toLowerCase() === base.toLowerCase() : abs === base
  const child = process.platform === 'win32'
    ? abs.toLowerCase().startsWith(base.toLowerCase() + sep)
    : abs.startsWith(base + sep)
  if (!same && !child) throw layerError('E_PATH_ESCAPE', `路径越界: "${relPath}" 不在项目根 ${base} 内`)
  return abs
}

/** Normalize a project-relative path to "/a/b" form ("" and "/" mean root). */
export function normPath(p) {
  let s = String(p ?? '').replace(/\\/g, '/').trim()
  s = `/${s}`.replace(/\/+/g, '/')
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

export function keyOf(kind, path) {
  return `${kind}:${normPath(path)}`
}

export function splitKey(key) {
  const i = String(key).indexOf(':')
  if (i < 0) throw layerError('E_BAD_KEY', `"${key}" is not a node key (expected "<kind>:<path>")`)
  return { kind: key.slice(0, i), rest: key.slice(i + 1) }
}

export function chunkKey(filePath, start, end) {
  return keyOf('chunk', `${normPath(filePath)}#L${start}-${end}`)
}

export function parseChunkKey(key) {
  const { kind, rest } = splitKey(key)
  if (kind !== 'chunk') return null
  const m = /^(.*)#L(\d+)-(\d+)$/.exec(rest)
  if (!m) throw layerError('E_BAD_KEY', `chunk key "${key}" must look like chunk:/path#L12-34`)
  return { filePath: m[1], start: Number(m[2]), end: Number(m[3]) }
}

export function nodeKeyOfRow(row) {
  return row.key
}

/**
 * Resolve a reference to a node: either an explicit "<kind>:<path>" key or a
 * filesystem-style path (folder first, then file, then root).
 */
export function findNode(db, ref) {
  const raw = String(ref ?? '')
  if (/^[a-z][a-z0-9_-]*:/.test(raw)) {
    const { kind } = splitKey(raw)
    const row = db.prepare('SELECT * FROM node WHERE key = ?').get(raw)
    if (!row) throw layerError('E_NOT_FOUND', `node "${raw}" not found`)
    return decorate(db, row, kind)
  }
  const p = normPath(raw)
  for (const kind of ['folder', 'file']) {
    const row = db.prepare('SELECT * FROM node WHERE key = ?').get(`${kind}:${p}`)
    if (row) return decorate(db, row, kind)
  }
  throw layerError('E_NOT_FOUND', `path "${p}" is not a registered node`, 'run layered_project action:adopt or layered_add')
}

export function findNodeMaybe(db, ref) {
  try {
    return findNode(db, ref)
  } catch {
    return null
  }
}

export function decorate(db, row, kindName) {
  return {
    id: row.id,
    key: row.key,
    kind: kindName,
    name: row.name,
    attrs: JSON.parse(row.attrs ?? '{}'),
    hash: row.content_hash ?? null,
    ord: row.ord,
    out_deg: row.out_deg,
    in_deg: row.in_deg,
  }
}

export function pathFromKey(key) {
  return splitKey(key).rest
}
