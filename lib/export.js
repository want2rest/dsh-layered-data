/** 导出数据库为可迁移 JSON（不生成 Markdown）。 */
import { nowIso } from './util.js'

export function exportDb(db) {
  const nodes = db
    .prepare(
      `SELECT n.key, k.name AS kind, n.name, n.attrs, n.content_hash, n.ord
         FROM node n JOIN kind k ON k.id = n.kind_id ORDER BY n.key`,
    )
    .all()
    .map((r) => ({
      key: r.key,
      kind: r.kind,
      name: r.name,
      attrs: JSON.parse(r.attrs ?? '{}'),
      content_hash: r.content_hash,
      ord: r.ord,
    }))
  const edges = db
    .prepare(
      `SELECT pf.key AS from_key, s.name AS slot, pt.key AS to_key, e.ord, e.attrs
         FROM edge e
         JOIN node pf ON pf.id = e.from_id
         JOIN node pt ON pt.id = e.to_id
         JOIN slot s ON s.id = e.slot_id
        ORDER BY pf.key, s.name, e.ord, pt.key`,
    )
    .all()
    .map((r) => ({
      from: r.from_key,
      slot: r.slot,
      to: r.to_key,
      ord: r.ord,
      attrs: JSON.parse(r.attrs ?? '{}'),
    }))
  return { schema_version: 1, exported_at: nowIso(), nodes, edges }
}
