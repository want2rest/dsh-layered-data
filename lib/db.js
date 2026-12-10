import { DatabaseSync } from 'node:sqlite'
import { DDL, seedRegistry } from './registry.js'
import { SCHEMA_VERSION, layerError } from './util.js'

export { SCHEMA_VERSION }

export function openDb(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

// 预编译语句缓存：同一 db 上相同 SQL 只 prepare 一次（WeakMap 随 db 回收）
const stmtCache = new WeakMap()

export function stmt(db, sql) {
  let bySql = stmtCache.get(db)
  if (!bySql) {
    bySql = new Map()
    stmtCache.set(db, bySql)
  }
  let prepared = bySql.get(sql)
  if (!prepared) {
    prepared = db.prepare(sql)
    bySql.set(sql, prepared)
  }
  return prepared
}

export function ensureSchema(db) {
  db.exec(DDL)
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version')
  if (!row) {
    seedRegistry(db)
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION))
    return { fresh: true }
  }
  const version = Number(row.value)
  if (version !== SCHEMA_VERSION) {
    throw layerError('E_SCHEMA', `database schema v${version}, this build expects v${SCHEMA_VERSION}`)
  }
  return { fresh: false }
}

const txDepth = new WeakMap()

/** 事务包装；嵌套调用加入外层事务（最外层提交/回滚）。 */
export function tx(db, fn) {
  if ((txDepth.get(db) ?? 0) > 0) return fn()
  txDepth.set(db, 1)
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* already rolled back */
    }
    throw err
  } finally {
    txDepth.delete(db)
  }
}

export function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

export function recomputeDegrees(db, ids) {
  // 单遍聚合重建度数；逐节点 COUNT 子查询在 3k 节点/9k 边上会退化成 O(N²)
  if (Array.isArray(ids) && ids.length === 0) return
  db.exec('UPDATE node SET out_deg = 0, in_deg = 0')
  db.exec(
    'UPDATE node SET out_deg = g.c FROM (SELECT from_id AS id, COUNT(*) AS c FROM edge GROUP BY from_id) g WHERE node.id = g.id',
  )
  db.exec(
    'UPDATE node SET in_deg = g.c FROM (SELECT to_id AS id, COUNT(*) AS c FROM edge GROUP BY to_id) g WHERE node.id = g.id',
  )
}
