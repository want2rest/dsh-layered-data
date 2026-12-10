import { readFileSync } from 'node:fs'
import { layerError } from './util.js'

const SCHEMA_DIR = new URL('../schema/', import.meta.url)

/** 读取并校验 schema 配置（v1 冻结版）。 */
export function loadSchema(version) {
  const file = new URL(`v${version}.json`, SCHEMA_DIR)
  let config
  try {
    config = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw layerError('E_SCHEMA', `cannot load schema v${version}: ${err.message}`)
  }
  validate(config)
  return config
}

function validate(config) {
  const fail = (msg) => {
    throw layerError('E_SCHEMA', `schema config invalid: ${msg}`)
  }
  if (!Number.isInteger(config.schema_version) || config.schema_version < 1) fail('schema_version')
  if (!Array.isArray(config.tables) || !config.tables.length) fail('tables')
  for (const table of config.tables) {
    if (!table.name) fail('table name')
    if (!Array.isArray(table.columns) || !table.columns.length) fail(`${table.name}.columns`)
    for (const col of table.columns) {
      if (!col.name || !col.type) fail(`${table.name} column name/type`)
    }
  }
  for (const index of config.indexes ?? []) {
    if (!index.name || !index.table || !Array.isArray(index.columns)) fail('index')
  }
  for (const kind of config.kinds ?? []) {
    if (!kind.name) fail('kind name')
  }
  for (const slot of config.slots ?? []) {
    if (!slot.kind || !slot.name || !slot.class) fail('slot')
    if (!['composition', 'association'].includes(slot.class)) fail(`slot class ${slot.class}`)
    if (!Array.isArray(slot.to)) fail(`slot ${slot.name}.to`)
  }
}

/** 由配置生成 DDL（全部 CREATE ... IF NOT EXISTS，幂等）。 */
export function buildDdl(config) {
  const out = []
  for (const table of config.tables) {
    const columns = table.columns.map((col) => {
      const constraints = col.constraints?.length ? ` ${col.constraints.join(' ')}` : ''
      return `  ${col.name} ${col.type}${constraints}`
    })
    for (const extra of table.constraints ?? []) columns.push(`  ${extra}`)
    const suffix = table.without_rowid ? ' WITHOUT ROWID' : ''
    out.push(`CREATE TABLE IF NOT EXISTS ${table.name} (\n${columns.join(',\n')}\n)${suffix};`)
  }
  for (const index of config.indexes ?? []) {
    out.push(`CREATE INDEX IF NOT EXISTS ${index.name} ON ${index.table} (${index.columns.join(', ')});`)
  }
  return `${out.join('\n')}\n`
}

/** 写入内置 kind/slot 与 meta 默认值。调用方负责事务。 */
export function seedRegistry(db, config) {
  const insertKind = db.prepare('INSERT INTO kind (name, builtin, description) VALUES (?, ?, ?)')
  for (const kind of config.kinds ?? []) insertKind.run(kind.name, kind.builtin ? 1 : 0, kind.description ?? null)
  const insertSlot = db.prepare(
    'INSERT INTO slot (kind_id, name, class, to_kinds, max_children, ord, builtin) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  ;(config.slots ?? []).forEach((slot, i) => {
    const kind = db.prepare('SELECT id FROM kind WHERE name = ?').get(slot.kind)
    insertSlot.run(kind.id, slot.name, slot.class, JSON.stringify(slot.to), slot.max_children ?? -1, i, slot.builtin === false ? 0 : 1)
  })
  const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
  for (const [key, value] of Object.entries(config.meta_defaults ?? {})) insertMeta.run(key, String(value))
}
