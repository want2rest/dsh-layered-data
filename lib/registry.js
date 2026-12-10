import { layerError, nowIso, SCHEMA_VERSION } from './util.js'
import { buildDdl, loadSchema, seedRegistry as seedFromConfig } from './schema-gen.js'

/** schema v1 冻结版来自 schema/v1.json；改它等于改数据格式，必须升 SCHEMA_VERSION 并补迁移。 */
const schema = loadSchema(SCHEMA_VERSION)
if (schema.schema_version !== SCHEMA_VERSION) {
  throw layerError('E_SCHEMA', `schema config v${schema.schema_version}, code expects v${SCHEMA_VERSION}`)
}

export const DDL = buildDdl(schema)

export function seedRegistry(db) {
  seedFromConfig(db, schema)
}

export function requireKind(db, name) {
  const row = db.prepare('SELECT * FROM kind WHERE name = ?').get(name)
  if (!row) throw layerError('E_UNKNOWN_KIND', `unknown node type "${name}"`, 'run layered_query kind:schema')
  return row
}

export function listKinds(db) {
  return db
    .prepare('SELECT id, name, builtin, description FROM kind ORDER BY builtin DESC, name')
    .all()
    .map((k) => ({
      name: k.name,
      builtin: Boolean(k.builtin),
      description: k.description ?? null,
      slots: slotsOfKind(db, k.id).map((s) => ({
        name: s.name,
        class: s.class,
        to: JSON.parse(s.to_kinds),
        max_children: s.max_children,
        builtin: Boolean(s.builtin),
      })),
    }))
}

export function slotsOfKind(db, kindId) {
  return db.prepare('SELECT * FROM slot WHERE kind_id = ? ORDER BY ord, id').all(kindId)
}

export function requireSlot(db, kindId, name) {
  const row = db.prepare('SELECT * FROM slot WHERE kind_id = ? AND name = ?').get(kindId, name)
  if (!row) {
    const kind = db.prepare('SELECT name FROM kind WHERE id = ?').get(kindId)
    throw layerError('E_UNKNOWN_SLOT', `node type "${kind?.name}" has no slot "${name}"`, 'run layered_query kind:schema')
  }
  return row
}

export function slotAllows(slot, toKindName) {
  const allowed = JSON.parse(slot.to_kinds)
  return allowed.includes('*') || allowed.includes(toKindName)
}

export function createKind(db, name, description) {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name ?? '')) {
    throw layerError('E_BAD_NAME', 'node type name must match ^[a-z][a-z0-9_-]{0,31}$')
  }
  if (db.prepare('SELECT 1 FROM kind WHERE name = ?').get(name)) {
    throw layerError('E_CONFLICT', `node type "${name}" already exists`)
  }
  const info = db.prepare('INSERT INTO kind (name, builtin, description) VALUES (?, 0, ?)').run(name, description ?? null)
  return { name, id: Number(info.lastInsertRowid) }
}

export function createSlot(db, kindName, spec) {
  const kind = requireKind(db, kindName)
  const name = spec?.name
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name ?? '')) {
    throw layerError('E_BAD_NAME', 'slot name must match ^[a-z][a-z0-9_-]{0,31}$')
  }
  if (db.prepare('SELECT 1 FROM slot WHERE kind_id = ? AND name = ?').get(kind.id, name)) {
    throw layerError('E_CONFLICT', `slot "${kindName}.${name}" already exists`)
  }
  const cls = spec.class ?? 'association'
  if (cls !== 'composition' && cls !== 'association') {
    throw layerError('E_BAD_SLOT', 'slot class must be composition or association')
  }
  const to = Array.isArray(spec.to) ? spec.to : spec.to ? [spec.to] : ['*']
  for (const t of to) {
    if (t !== '*') requireKind(db, t)
  }
  const maxChildren = Number.isInteger(spec.max_children) ? spec.max_children : cls === 'composition' ? 1 : -1
  const ord = Number.isInteger(spec.ord) ? spec.ord : 100
  db.prepare('INSERT INTO slot (kind_id, name, class, to_kinds, max_children, ord, builtin) VALUES (?, ?, ?, ?, ?, ?, 0)').run(
    kind.id,
    name,
    cls,
    JSON.stringify(to),
    maxChildren,
    ord,
  )
  return { kind: kindName, name, class: cls, to, max_children: maxChildren }
}

export function removeSlotOrKind(db, target, name, kindName, { purge = false, confirm } = {}) {
  if (target === 'nodetype') {
    const kind = requireKind(db, name)
    if (kind.builtin) throw layerError('E_BUILTIN', `node type "${name}" is builtin and cannot be removed`)
    const used = db.prepare('SELECT COUNT(*) AS n FROM node WHERE kind_id = ?').get(kind.id).n
    if (used > 0) {
      if (!purge) throw layerError('E_CONFLICT', `node type "${name}" still owns ${used} node(s)`, 'pass purge:true and confirm:"DELETE"')
      if (confirm !== 'DELETE') throw layerError('E_CONFIRM', 'purge needs confirm:"DELETE"')
      db.prepare('DELETE FROM edge WHERE from_id IN (SELECT id FROM node WHERE kind_id = ?) OR to_id IN (SELECT id FROM node WHERE kind_id = ?)').run(kind.id, kind.id)
      db.prepare('DELETE FROM node WHERE kind_id = ?').run(kind.id)
    }
    db.prepare('DELETE FROM slot WHERE kind_id = ?').run(kind.id)
    db.prepare('DELETE FROM kind WHERE id = ?').run(kind.id)
    return { removed: 'nodetype', name }
  }
  if (target === 'slot') {
    const kind = requireKind(db, kindName)
    const slot = requireSlot(db, kind.id, name)
    if (slot.builtin) throw layerError('E_BUILTIN', `slot "${kindName}.${name}" is builtin and cannot be removed`)
    const used = db.prepare('SELECT COUNT(*) AS n FROM edge WHERE slot_id = ?').get(slot.id).n
    if (used > 0) {
      if (!purge) throw layerError('E_CONFLICT', `slot still has ${used} edge(s)`, 'pass purge:true and confirm:"DELETE"')
      if (confirm !== 'DELETE') throw layerError('E_CONFIRM', 'purge needs confirm:"DELETE"')
      db.prepare('DELETE FROM edge WHERE slot_id = ?').run(slot.id)
    }
    db.prepare('DELETE FROM slot WHERE id = ?').run(slot.id)
    return { removed: 'slot', name: `${kindName}.${name}` }
  }
  throw layerError('E_BAD_TARGET', 'target must be nodetype or slot')
}

export { nowIso }
