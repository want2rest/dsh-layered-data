/**
 * 通用写回：按行区间替换/插入文件片段（不依赖 Markdown，也不生成文档）。
 *
 * 一致性模型：
 *  - 身份 = 文件 key + 行区间 + 当前片段 sha256（expect）
 *  - 写入时重新读取文件并比对 expect，不符抛 E_STALE（乐观锁）
 *  - 同文件写入经进程内队列串行；跨进程由 intent WAL + 原子 rename 兜底
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { layerError, nowIso, sha256 } from './util.js'
import { findNode, assertInside, parseChunkKey, splitKey } from './path.js'
import { tx } from './db.js'
import { syncFileChunks } from './project.js'
import { reindexFile } from './search.js'
import { enqueue } from './queue.js'

const WAL_DIR = join('.layered', 'wal')
const MODES = new Set(['replace', 'before', 'after', 'append', 'literal'])

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 原子写：tmp + rename，Windows 上对 EBUSY/EPERM 重试。 */
export function writeAtomic(abs, data) {
  const tmp = `${abs}.layered-tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, data)
  for (let i = 0; i < 20; i++) {
    try {
      renameSync(tmp, abs)
      return
    } catch (err) {
      const retriable = err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'
      if (!retriable || i === 19) {
        try {
          unlinkSync(tmp)
        } catch {
          /* ignore */
        }
        throw err
      }
      sleepSync(20)
    }
  }
}

function walDir(root) {
  return join(root, WAL_DIR)
}

/**
 * 崩溃恢复：intent 记录的 new_hash 与磁盘一致时补建 chunk/索引，否则丢弃。
 * 幂等；每次写回前调用（成本为一次空目录扫描）。
 */
export function recoverWal(db, root) {
  const dir = walDir(root)
  if (!existsSync(dir)) return { recovered: 0, dropped: 0 }
  let recovered = 0
  let dropped = 0
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    try {
      const intent = JSON.parse(readFileSync(file, 'utf8'))
      const abs = assertInside(root, intent.path)
      if (!existsSync(abs)) {
        unlinkSync(file)
        dropped++
        continue
      }
      const hash = sha256(readFileSync(abs))
      if (hash === intent.new_hash) {
        const fileKey = `file:${intent.path}`
        tx(db, () => {
          const node = db.prepare('SELECT id, attrs FROM node WHERE key = ?').get(fileKey)
          if (node) {
            const attrs = JSON.parse(node.attrs ?? '{}')
            db.prepare('UPDATE node SET content_hash = ?, updated_at = ? WHERE id = ?').run(hash, nowIso(), node.id)
            if (attrs.lang) syncFileChunks(db, fileKey, intent.path, readFileSync(abs, 'utf8'), attrs.lang)
          }
          reindexFile(db, root, fileKey)
        })
        recovered++
        unlinkSync(file)
      } else {
        unlinkSync(file)
        dropped++
      }
    } catch {
      try {
        unlinkSync(file)
      } catch {
        /* ignore */
      }
      dropped++
    }
  }
  return { recovered, dropped }
}

function resolveTarget(db, fileRef, unitRef, from, to) {
  const node = findNode(db, fileRef)
  if (node.kind === 'chunk') {
    const parsed = parseChunkKey(node.key)
    return { fileKey: `file:${parsed.filePath}`, filePath: parsed.filePath, from: parsed.start, to: parsed.end }
  }
  if (node.kind !== 'file') {
    throw layerError('E_BAD_TARGET', `write 只接受 file/chunk 节点，收到 ${node.kind}`)
  }
  const filePath = splitKey(node.key).rest
  let start = Number.isInteger(from) ? from : null
  let end = Number.isInteger(to) ? to : null
  if (unitRef) {
    const unit = findNode(db, unitRef)
    if (unit.kind !== 'chunk') throw layerError('E_BAD_TARGET', `unit 必须是 chunk 节点，收到 ${unit.kind}`)
    const parsed = parseChunkKey(unit.key)
    if (parsed.filePath !== filePath) throw layerError('E_BAD_ARGS', `unit ${unit.key} 不属于 ${filePath}`)
    start = parsed.start
    end = parsed.end
  }
  return { fileKey: node.key, filePath, from: start, to: end }
}

/**
 * 通用写回入口。
 * @param {object} db
 * @param {string} root 项目根（绝对路径）
 * @param {{file:string, unit?:string, from?:number, to?:number, expect?:string, text:string, mode?:string}} args
 * @returns {Promise<object>}
 */
export function writeSplice(db, root, args) {
  const mode = args.mode || 'replace'
  if (!MODES.has(mode)) throw layerError('E_BAD_ARGS', `mode 必须是 ${[...MODES].join('/')}，收到 ${mode}`)
  if (typeof args.text !== 'string') throw layerError('E_BAD_ARGS', 'text 必须是字符串（删除片段传空串）')
  const target = resolveTarget(db, args.file, args.unit, args.from, args.to)
  const key = `${root}:${target.fileKey}`
  return enqueue(key, () => {
    try {
      recoverWal(db, root)
    } catch {
      /* 恢复失败不阻塞写入；下一次再试 */
    }
    return doWrite(db, root, target, args, mode)
  })
}

function doWrite(db, root, target, args, mode) {
  const abs = assertInside(root, target.filePath)
  if (!existsSync(abs)) throw layerError('E_MISSING_FILE', `文件不存在: ${target.filePath}`)
  const buf = readFileSync(abs)
  if (buf.includes(0)) throw layerError('E_BINARY', `拒绝写二进制文件: ${target.filePath}`)
  const content = buf.toString('utf8')
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const trailing = content.endsWith('\n')
  const lines = content.split(/\r?\n/)
  if (trailing) lines.pop()

  let from = target.from
  let to = target.to
  let nextContent
  if (mode === 'literal') {
    const old = args.old
    if (typeof old !== 'string' || old.length === 0) throw layerError('E_BAD_ARGS', 'mode=literal 需要 old（要替换的原文）')
    const first = content.indexOf(old)
    if (first < 0) throw layerError('E_NO_MATCH', '文件里找不到 old 原文', '确认文本逐字一致（含空白与换行）')
    if (content.indexOf(old, first + old.length) >= 0) {
      const line = content.slice(0, first).split('\n').length
      throw layerError('E_AMBIGUOUS', `old 在文件中出现多次（首处约在第 ${line} 行）`, '给更长的上下文使匹配唯一')
    }
    const expected = args.expect ?? sha256(old)
    if (String(expected) !== sha256(old)) {
      throw layerError('E_STALE', `old 已变化（期望 ${String(expected).slice(0, 12)}…，实际 ${sha256(old).slice(0, 12)}…）`, '重新读取该片段并带上新的 expect')
    }
    from = content.slice(0, first).split('\n').length
    to = content.slice(0, first + old.length).split('\n').length
    nextContent = content.slice(0, first) + String(args.text) + content.slice(first + old.length)
  } else {
    if (mode === 'append') {
      from = lines.length + 1
      to = lines.length
    } else {
      if (!Number.isInteger(from) || !Number.isInteger(to)) {
        throw layerError('E_BAD_ARGS', `mode=${mode} 需要 unit 或 from/to 指定行区间`)
      }
      if (from < 1 || to < from || to > lines.length) {
        throw layerError('E_BAD_ARGS', `行区间 L${from}-${to} 超出文件范围（共 ${lines.length} 行）`)
      }
    }

    const unitText = mode === 'append' ? '' : lines.slice(from - 1, to).join('\n')
    const actual = sha256(unitText)
    if (args.expect != null && String(args.expect) !== actual) {
      throw layerError('E_STALE', `片段已变化（期望 ${String(args.expect).slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`, '重新读取该片段并带上新的 expect')
    }

    const newLines = String(args.text).split(/\r?\n/)
    let merged
    switch (mode) {
      case 'replace':
        // text 为空串 = 删除该行区间（不留下空行）
        merged = String(args.text) === '' ? [...lines.slice(0, from - 1), ...lines.slice(to)] : [...lines.slice(0, from - 1), ...newLines, ...lines.slice(to)]
        break
      case 'before':
        merged = [...lines.slice(0, from - 1), ...newLines, ...lines.slice(from - 1)]
        break
      case 'after':
        merged = [...lines.slice(0, to), ...newLines, ...lines.slice(to)]
        break
      default:
        merged = [...lines, ...newLines]
    }
    nextContent = merged.length === 0 ? '' : merged.join(eol) + (trailing ? eol : '')
  }
  const nextBuf = Buffer.from(nextContent, 'utf8')
  const oldHash = sha256(buf)
  const newHash = sha256(nextBuf)
  const txid = `${Date.now()}-${randomBytes(4).toString('hex')}`
  const dir = walDir(root)
  mkdirSync(dir, { recursive: true })
  const intentFile = join(dir, `${txid}.json`)
  writeFileSync(intentFile, JSON.stringify({ txid, path: target.filePath, old_hash: oldHash, new_hash: newHash, created_at: nowIso() }))

  try {
    writeAtomic(abs, nextBuf)
  } catch (err) {
    try {
      unlinkSync(intentFile)
    } catch {
      /* ignore */
    }
    throw err
  }

  try {
    return tx(db, () => {
      const now = nowIso()
      const attrs = JSON.parse(db.prepare('SELECT attrs FROM node WHERE key = ?').get(target.fileKey)?.attrs ?? '{}')
      let mtimeNs = null
      try {
        mtimeNs = String(statSync(abs, { bigint: true }).mtimeNs)
      } catch {
        /* stat 失败则不写 mtime，下次 adopt 会自然失效 */
      }
      db.prepare('UPDATE node SET content_hash = ?, updated_at = ?, attrs = ? WHERE key = ?').run(
        newHash,
        now,
        JSON.stringify({ ...attrs, size: nextBuf.length, ...(mtimeNs ? { mtime_ns: mtimeNs } : {}) }),
        target.fileKey,
      )
      const chunks = attrs.lang ? syncFileChunks(db, target.fileKey, target.filePath, nextContent, attrs.lang) : { chunks: 0, edges: 0 }
      const fts = reindexFile(db, root, target.fileKey)
      unlinkSync(intentFile)
      return {
        file: target.filePath,
        mode,
        from: mode === 'append' ? null : from,
        to: mode === 'append' ? null : to,
        expect: args.expect ?? null,
        old_hash: oldHash,
        new_hash: newHash,
        bytes: nextBuf.length,
        chunks,
        fts,
      }
    })
  } catch (err) {
    // 文件已更新但数据库未提交：保留 intent，下一次写回时由 recoverWal 补账
    throw err
  }
}
