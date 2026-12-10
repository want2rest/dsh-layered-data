import { tx } from './db.js'
import { layerError } from './util.js'
import { findNode, splitKey, keyOf, decorate } from './path.js'
import { requireKind, requireSlot, slotAllows } from './registry.js'

const MAX_BATCH = 2000

function nodeRow(db, ref) {
  const node = findNode(db, ref)
  return node
}

function slotFor(db, fromKindId, slotName) {
  return requireSlot(db, fromKindId, slotName)
}

function isAncestor(db, candidateId, nodeId) {
  const row = db
    .prepare(
      `WITH RECURSIVE up(id) AS (
         SELECT e.from_id FROM edge e JOIN slot s ON s.id = e.slot_id
           WHERE e.to_id = ? AND s.class = 'composition'
         UNION
         SELECT e.from_id FROM edge e JOIN slot s ON s.id = e.slot_id
           JOIN up u ON e.to_id = u.id WHERE s.class = 'composition'
       ) SELECT 1 AS hit FROM up WHERE id = ? LIMIT 1`,
    )
    .get(nodeId, candidateId)
  return Boolean(row)
}

function parentEdgeOf(db, nodeId) {
  return db
    .prepare(
      `SELECT e.from_id, e.slot_id, e.ord FROM edge e JOIN slot s ON s.id = e.slot_id
        WHERE e.to_id = ? AND s.class = 'composition' LIMIT 1`,
    )
    .get(nodeId)
}

function ensureChildCount(db, fromId, slot) {
  if (slot.max_children < 0) return
  const n = db.prepare('SELECT COUNT(*) AS n FROM edge WHERE from_id = ? AND slot_id = ?').get(fromId, slot.id).n
  if (n >= slot.max_children) {
    throw layerError('E_MAX_CHILDREN', `slot ${slot.name} accepts at most ${slot.max_children} child(ren)`)
  }
}

function insertEdge(db, from, to, slot, ord, attrs) {
  const exists = db.prepare('SELECT 1 FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?').get(from.id, slot.id, to.id)
  if (exists) return { skipped: true }
  ensureChildCount(db, from.id, slot)
  const auto = db.prepare('SELECT COALESCE(MAX(ord), 0) AS m FROM edge WHERE from_id = ? AND slot_id = ?').get(from.id, slot.id).m
  db.prepare('INSERT INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)').run(
    from.id,
    slot.id,
    to.id,
    Number.isFinite(ord) ? ord : auto + 1,
    JSON.stringify(attrs ?? {}),
  )
  db.prepare('UPDATE node SET out_deg = out_deg + 1 WHERE id = ?').run(from.id)
  db.prepare('UPDATE node SET in_deg = in_deg + 1 WHERE id = ?').run(to.id)
  return { skipped: false }
}

function upsertNode(db, spec) {
  const key = spec.key ?? (spec.kind && spec.path ? keyOf(spec.kind, spec.path) : null)
  if (!key) throw layerError('E_BAD_NODE', 'node needs key or (kind + path)')
  const { kind } = splitKey(key)
  const kindRow = requireKind(db, kind)
  const existing = db.prepare('SELECT id FROM node WHERE key = ?').get(key)
  const now = new Date().toISOString()
  if (existing) {
    if (spec.attrs !== undefined || spec.hash !== undefined || spec.name !== undefined) {
      const current = db.prepare('SELECT attrs, name FROM node WHERE id = ?').get(existing.id)
      const attrs = spec.attrs !== undefined ? spec.attrs : JSON.parse(current.attrs)
      const name = spec.name !== undefined ? spec.name : current.name
      db.prepare('UPDATE node SET attrs = ?, name = ?, content_hash = COALESCE(?, content_hash), updated_at = ? WHERE id = ?').run(
        JSON.stringify(attrs ?? {}),
        name,
        spec.hash ?? null,
        now,
        existing.id,
      )
    }
    return { key, created: false, kind }
  }
  const name =
    spec.name ?? (kind === 'chunk' ? null : key.slice(key.indexOf(':') + 1).split('/').pop() ?? null)
  db.prepare(
    'INSERT INTO node (kind_id, key, name, attrs, content_hash, ord, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
  ).run(kindRow.id, key, name, JSON.stringify(spec.attrs ?? {}), spec.hash ?? null, now, now)
  return { key, created: true, kind }
}

/**
 * Add nodes, edges and moves atomically. Nodes are upserted first, then edges,
 * then moves, so one call can create a subtree and its relationships.
 */
export function addBatch(db, input) {
  const nodes = Array.isArray(input.nodes) ? input.nodes : []
  const edges = Array.isArray(input.edges) ? input.edges : []
  const moves = Array.isArray(input.moves) ? input.moves : []
  if (nodes.length + edges.length + moves.length === 0) {
    throw layerError('E_EMPTY', 'nothing to add')
  }
  if (nodes.length + edges.length + moves.length > MAX_BATCH) {
    throw layerError('E_LIMIT', `at most ${MAX_BATCH} operations per call; split the batch`)
  }

  return tx(db, () => {
    const createdNodes = []
    const createdEdges = []
    for (const spec of nodes) {
      if (!spec || typeof spec !== 'object') throw layerError('E_BAD_NODE', 'each node must be an object')
      const res = upsertNode(db, spec)
      createdNodes.push({ key: res.key, created: res.created })
    }
    for (const spec of edges) {
      const from = findNode(db, spec.from)
      const to = findNode(db, spec.to)
      const slot = slotFor(db, fromKind(db, from.key), spec.slot)
      checkEdge(db, from, to, slot)
      const res = insertEdge(db, from, to, slot, spec.ord, spec.attrs)
      createdEdges.push({ from: from.key, slot: slot.name, to: to.key, created: !res.skipped })
    }
    const moved = []
    for (const spec of moves) {
      moved.push(moveOne(db, spec))
    }
    return { nodes: createdNodes, edges: createdEdges, moves: moved }
  })
}

function fromKind(db, key) {
  const { kind } = splitKey(key)
  const row = db.prepare('SELECT id FROM kind WHERE name = ?').get(kind)
  if (!row) throw layerError('E_UNKNOWN_KIND', `unknown node type "${kind}"`)
  return row.id
}

function checkEdge(db, from, to, slot) {
  if (from.id === to.id) throw layerError('E_SELF_EDGE', `self edge on ${from.key}`)
  if (!slotAllows(slot, to.kind)) {
    throw layerError('E_SLOT_TARGET', `slot ${slot.name} does not accept ${to.kind} (${to.key})`)
  }
  if (slot.class === 'composition') {
    const parent = parentEdgeOf(db, to.id)
    if (parent && parent.from_id !== from.id) {
      throw layerError('E_MULTI_PARENT', `${to.key} already has a composition parent`, 'remove the edge first or use moves')
    }
    if (isAncestor(db, to.id, from.id)) {
      throw layerError('E_CYCLE', `adding ${from.key} → ${to.key} would create a composition cycle`)
    }
  }
}

function moveOne(db, spec) {
  const targetRef = spec.to ?? spec.to_parent
  if (targetRef === undefined || targetRef === null || targetRef === '') {
    throw layerError('E_BAD_ARGS', 'move needs to:"<parent key>" (alias: to_parent)')
  }
  const node = nodeRow(db, spec.node)
  const to = nodeRow(db, targetRef)
  const slot = slotFor(db, fromKind(db, to.key), spec.slot ?? 'children')
  if (!slotAllows(slot, node.kind)) throw layerError('E_SLOT_TARGET', `slot ${slot.name} does not accept ${node.kind}`)
  if (isAncestor(db, node.id, to.id)) throw layerError('E_CYCLE', `moving ${node.key} under ${to.key} would create a cycle`)
  const parent = parentEdgeOf(db, node.id)
  if (parent) {
    db.prepare('DELETE FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?').run(parent.from_id, parent.slot_id, node.id)
    db.prepare('UPDATE node SET out_deg = out_deg - 1 WHERE id = ?').run(parent.from_id)
    db.prepare('UPDATE node SET in_deg = in_deg - 1 WHERE id = ?').run(node.id)
  }
  ensureChildCount(db, to.id, slot)
  const auto = db.prepare('SELECT COALESCE(MAX(ord), 0) AS m FROM edge WHERE from_id = ? AND slot_id = ?').get(to.id, slot.id).m
  db.prepare('INSERT INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)').run(
    to.id,
    slot.id,
    node.id,
    Number.isFinite(spec.ord) ? spec.ord : auto + 1,
    '{}',
  )
  db.prepare('UPDATE node SET out_deg = out_deg + 1 WHERE id = ?').run(to.id)
  db.prepare('UPDATE node SET in_deg = in_deg + 1 WHERE id = ?').run(node.id)
  return { node: node.key, to: to.key, slot: slot.name, moved: Boolean(parent) }
}

/** Delete nodes (composition subtree cascades) and/or edges. */
export function deleteBatch(db, input, { confirm } = {}) {
  const nodeRefs = Array.isArray(input.nodes) ? input.nodes : []
  const edgeSpecs = Array.isArray(input.edges) ? input.edges : []
  if (nodeRefs.length + edgeSpecs.length === 0) throw layerError('E_EMPTY', 'nothing to delete')
  if (nodeRefs.length + edgeSpecs.length > MAX_BATCH) throw layerError('E_LIMIT', `at most ${MAX_BATCH} operations per call`)

  return tx(db, () => {
    const removedEdges = []
    for (const spec of edgeSpecs) {
      const from = nodeRow(db, spec.from)
      const to = nodeRow(db, spec.to)
      const slot = slotFor(db, fromKind(db, from.key), spec.slot)
      const info = db
        .prepare('DELETE FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?')
        .run(from.id, slot.id, to.id)
      if (info.changes > 0) {
        db.prepare('UPDATE node SET out_deg = out_deg - 1 WHERE id = ?').run(from.id)
        db.prepare('UPDATE node SET in_deg = in_deg - 1 WHERE id = ?').run(to.id)
        removedEdges.push({ from: from.key, slot: slot.name, to: to.key })
      }
    }

    const removedNodes = []
    if (nodeRefs.length > 0) {
      if (confirm !== 'DELETE') throw layerError('E_CONFIRM', 'deleting nodes needs confirm:"DELETE"')
      for (const ref of nodeRefs) {
        const node = nodeRow(db, ref)
        const subtree = db
          .prepare(
            `WITH RECURSIVE sub(id) AS (
               SELECT id FROM node WHERE id = ?
               UNION
               SELECT e.to_id FROM edge e JOIN slot s ON s.id = e.slot_id JOIN sub ON e.from_id = sub.id
                 WHERE s.class = 'composition'
             ) SELECT n.id, n.key FROM sub JOIN node n ON n.id = sub.id`,
          )
          .all(node.id)
        const ids = subtree.map((r) => r.id)
        const placeholders = ids.map(() => '?').join(',')
        // Neighbours that survive still need fresh degree counts.
        const neighbours = db
          .prepare(`SELECT DISTINCT from_id AS id FROM edge WHERE to_id IN (${placeholders}) UNION SELECT DISTINCT to_id FROM edge WHERE from_id IN (${placeholders})`)
          .all(...ids, ...ids)
        db.prepare(`DELETE FROM node WHERE id IN (${placeholders})`).run(...ids)
        for (const r of neighbours) {
          const still = db.prepare('SELECT 1 FROM node WHERE id = ?').get(r.id)
          if (!still) continue
          const out = db.prepare('SELECT COUNT(*) AS n FROM edge WHERE from_id = ?').get(r.id).n
          const inn = db.prepare('SELECT COUNT(*) AS n FROM edge WHERE to_id = ?').get(r.id).n
          db.prepare('UPDATE node SET out_deg = ?, in_deg = ? WHERE id = ?').run(out, inn, r.id)
        }
        removedNodes.push(...subtree.map((r) => r.key))
      }
    }
    return { nodes: removedNodes, edges: removedEdges }
  })
}

export { decorate }
