/** 层状数据工具的对外入口：7 个 ld_* 工具 + 参数 Schema + handler 映射。 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { layerError } from './util.js'
import { discover, listProjects, createProject, adoptProject, removeProject, openProject, closeProject, dbFile, isLayeredProject } from './project.js'
import { createKind, createSlot, removeSlotOrKind } from './registry.js'
import { addBatch, deleteBatch } from './store.js'
import { tx } from './db.js'
import * as q from './query.js'
import { exportDb } from './export.js'
import { writeSplice } from './write.js'
import { checkInvariants } from './invariants.js'
import { rebuildSearch, reindexFile } from './search.js'
import { findNode, normPath, assertInside } from './path.js'

const PATH_PROP = { type: 'string', description: '相对 workdir 的子路径；缺省项目根' }
const WORKDIR_PROP = { type: 'string', description: '项目根绝对路径；缺省会话工作区' }

/** P4：用法约定（ld_project action: usage 返回）。 */
export const USAGE_TEXT = [
    'Layered Data 用法约定：',
    '1. 新目录先 ld_project create，或直接 adopt（自动建库）。',
    '2. 浏览用 ld_read：outline/ls/tree/find/cat。',
    '3. 已登记文件改内容用 ld_edit（行区间 + expect 哈希）；未登记/项目外文件用 OPS 的 edit/write。',
    '4. 关系与类型用 ld_link/ld_define，删除用 ld_rm。',
    '5. 写后索引自动同步，不需要手动 reindex。',
].join('\n')

/** 在项目内打开数据库并执行，结束后关闭（async 安全）。 */
async function withProject(path, fn) {
    const project = openProject(path)
    try {
        return await fn(project.db, project.root)
    } finally {
        closeProject(project)
    }
}

function definedProject(path) {
    const found = discover(path)
    if (!found || !found.found) {
        throw layerError('E_NOT_FOUND', `未找到层状数据项目（${path || process.cwd()}）`, '先执行 ld_project action=create 或 action=adopt')
    }
    return found
}

const gateCache = new Map()

/** 会话工作区（默认根）：来自工具执行上下文，缺省时退回进程 cwd。 */
function sessionCwd(exec) {
    return exec?.agent?.session?.header?.cwd || exec?.agent?.session?.meta?.cwd || ''
}

/** 步骤级门控：cwd 所在项目存在且未禁用时才暴露其余 layered_* 工具（2s 缓存）。 */
export function projectGate(context) {
    try {
        const cwd = sessionCwd(context) || process.cwd()
        if (process.env.LAYERED_GATE === 'off') return true
        const now = Date.now()
        const hit = gateCache.get(cwd)
        if (hit && now - hit.at < 2000) return hit.ok
        const found = discover(cwd)
        const ok = Boolean(found && found.found && !found.disabled)
        gateCache.set(cwd, { at: now, ok })
        return ok
    } catch {
        return true
    }
}

function makeTool(name, description, parameters, handler) {
    return {
        name,
        description,
        parameters,
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args, exec) {
            try {
                return await handler(args || {}, exec)
            } catch (err) {
                if (err && typeof err.code === 'string') {
                    if (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_LOCKED') {
                        throw layerError('E_BUSY', '数据库被其他进程占用（SQLITE_BUSY）', '稍后重试；避免两个进程同时写同一项目')
                    }
                    if (err.code.startsWith('SQLITE_')) {
                        throw layerError('E_DB', `SQLite 错误: ${err.message}`)
                    }
                    if (err.code === 'EBUSY' || err.code === 'EPERM') {
                        throw layerError('E_FS_BUSY', `文件被占用: ${err.path ?? ''}`, '关闭占用该文件的程序后重试')
                    }
                }
                throw err
            }
        },
    }
}

function parseSpan(text) {
    const m = /^L?(\d+)\s*[-:]\s*L?(\d+)$/i.exec(String(text ?? '').trim())
    if (!m) throw layerError('E_BAD_ARGS', `span 需形如 L10-20，收到 "${text}"`)
    const start = Number(m[1])
    const end = Number(m[2])
    if (end < start) throw layerError('E_BAD_ARGS', `span 结束行 ${end} 小于开始行 ${start}`)
    return [start, end]
}

export function buildTools(config = {}) {
    const rootDefault = (exec) => sessionCwd(exec) || config.root || process.cwd()

    function baseRoot(a, exec) {
        const wd = typeof a.workdir === 'string' && a.workdir.trim() ? a.workdir.trim() : ''
        const absPath = typeof a.path === 'string' && isAbsolute(a.path)
        const legacy = wd ? '' : absPath ? a.path : ''
        const root = resolve(wd || legacy || rootDefault(exec))
        const sub = !legacy && typeof a.path === 'string' && a.path.trim() && !absPath ? a.path.trim() : ''
        return { root, sub, legacy: Boolean(legacy) }
    }
    function targetRoot(a, exec) {
        const b = baseRoot(a, exec)
        return b.sub ? join(b.root, b.sub) : b.root
    }

    return [
        makeTool(
            'ld_project',
            "项目入口：create 初始化（可指定库文件）、adopt 扫描纳入（自动建库）、discover 向上查找、list、reindex、export、remove。项目就绪后，其余 ld_* 工具自动出现在上下文中。",
            {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['discover', 'list', 'create', 'adopt', 'reindex', 'export', 'remove', 'usage'], description: '操作（usage 返回用法约定）' },
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    dir: { type: 'string', description: 'list 的起始目录（默认同 path）' },
                    force: { type: 'boolean', description: 'create 覆盖已有库' },
                    max_files: { type: 'integer', description: 'adopt 文件上限（3000）' },
                    max_depth: { type: 'integer', description: 'adopt 深度（8）' },
                    blocks: { type: 'boolean', description: 'adopt 是否切块（true）' },
                    nested: { type: 'boolean', description: 'adopt 是否进入嵌套项目（false）' },
                    include: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'adopt/reindex 只纳入（前缀或通配：* 单段、** 任意、? 单字符）',
                    },
                    exclude: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'adopt/reindex 排除（优先于 include）',
                    },
                    db_file: {
                        type: 'string',
                        description: 'create 的库相对路径：根或 .layered/ 下（默认 AGENTS.sqlite）',
                    },
                    purge: { type: 'boolean', description: 'remove 时彻底删除' },
                    confirm: { type: 'string', description: 'purge 需 "DELETE"' },
                },
                required: ['action'],
                additionalProperties: false,
            },
            (a, exec) => {
                const base = baseRoot(a, exec)
                const target = base.root
                const workTarget = base.sub ? join(base.root, base.sub) : base.root
                switch (a.action) {
                    case 'usage':
                        return { usage: USAGE_TEXT }
                    case 'discover': {
                        const found = discover(workTarget)
                        if (!found.found) return { found: false, visited: found.visited?.slice(-5) ?? [] }
                        return { found: true, root: found.path, db: dbFile(found.path), disabled: found.disabled }
                    }
                    case 'list':
                        return { projects: listProjects(a.dir || workTarget) }
                    case 'create':
                        return createProject(workTarget, { force: a.force === true, dbFile: a.db_file })
                    case 'adopt': {
                        // 一步式：非空目录没有分层数据库时先初始化
                        if (!isLayeredProject(base.root)) createProject(base.root)
                        return withProject(base.root, async (db, root) => {
                            const stats = await adoptProject(workTarget, {
                                projectRoot: base.root,
                                maxFiles: a.max_files,
                                maxDepth: a.max_depth,
                                chunks: a.blocks !== false,
                                nested: a.nested === true,
                                include: a.include,
                                exclude: a.exclude,
                            })
                            // 增量索引：只为本次变更的文件重建 FTS（P2）
                            let files = 0
                            let bytes = 0
                            for (const key of stats.changed ?? []) {
                                try {
                                    const row = db.prepare('SELECT attrs FROM node WHERE key = ?').get(key)
                                    const attrs = JSON.parse(row?.attrs ?? '{}')
                                    if (attrs.path) bytes += statSync(assertInside(root, attrs.path)).size
                                    files++
                                    reindexFile(db, root, key)
                                } catch {
                                    /* 文件在 adopt 与索引之间消失时跳过 */
                                }
                            }
                            return {
                                ...stats,
                                changed: (stats.changed ?? []).slice(0, 20),
                                changed_total: (stats.changed ?? []).length,
                                index: { files, bytes },
                            }
                        })
                    }
                    case 'export':
                        return withProject(base.root, (db) => exportDb(db))
                    case 'reindex':
                        return withProject(base.root, (db, root) => rebuildSearch(db, root, { include: a.include, exclude: a.exclude }))
                    case 'remove':
                        return removeProject(base.root, { purge: a.purge === true, confirm: a.confirm })
                    default:
                        throw layerError('E_ARGS', `未知 action: ${a.action}`)
                }
            },
        ),

        makeTool(
            'ld_define',
            "声明：target=kind 新类型；slot 新槽位（class=composition|association，to=逗号类型，*=任意）；route 绑定路径到节点。",
            {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['project', 'kind', 'slot', 'route'], description: '创建对象' },
                    name: { type: 'string', description: 'kind/slot 名称' },
                    kind: { type: 'string', description: 'slot 所属 kind；route 时节点 key' },
                    to: { type: 'string', description: 'slot 目标类型（逗号分隔）；route 时相对路径' },
                    class: { type: 'string', enum: ['composition', 'association'], description: '槽位类别（composition）' },
                    max_children: { type: 'integer', description: '子项上限（-1 不限）' },
                    description: { type: 'string', description: 'kind 描述' },
                    ord: { type: 'integer', description: '排序（100）' },
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                },
                required: ['target'],
                additionalProperties: false,
            },
            (a, exec) => {
                if (a.target === 'project') return createProject(targetRoot(a, exec), {})
                return withProject(baseRoot(a, exec).root, (db) => {
                    if (a.target === 'kind') {
                        createKind(db, a.name, a.description)
                        return { created: 'kind', name: a.name }
                    }
                    if (a.target === 'slot') {
                        const spec = {
                            name: a.name,
                            class: a.class || 'composition',
                            to: String(a.to || '*').split(',').map((s) => s.trim()).filter(Boolean),
                            max_children: a.max_children,
                            ord: a.ord,
                        }
                        createSlot(db, a.kind, spec)
                        return { created: 'slot', kind: a.kind, name: a.name, class: spec.class, to: spec.to }
                    }
                    if (a.target === 'route') {
                        const node = findNode(db, a.kind)
                        const attrs = { ...node.attrs, route: normPath(a.to) }
                        db.prepare('UPDATE node SET attrs = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), new Date().toISOString(), node.id)
                        return { routed: node.key, to: a.to }
                    }
                    throw layerError('E_ARGS', `未知 target: ${a.target}`)
                })
            },
        ),

        makeTool(
            'ld_remove',
            "移除声明：kind（内置 E_BUILTIN；含节点需 purge+confirm）、slot、project。",
            {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['kind', 'slot', 'project'], description: '移除对象' },
                    name: { type: 'string', description: 'kind/slot 名称' },
                    kind: { type: 'string', description: 'slot 所属 kind' },
                    purge: { type: 'boolean', description: '级联删除' },
                    confirm: { type: 'string', description: 'purge 需 "DELETE"' },
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                },
                required: ['target'],
                additionalProperties: false,
            },
            (a, exec) => {
                if (a.target === 'project') return removeProject(baseRoot(a, exec).root, { purge: a.purge === true, confirm: a.confirm })
                const target = a.target === 'kind' ? 'nodetype' : a.target
                return withProject(baseRoot(a, exec).root, (db) => removeSlotOrKind(db, target, a.name, a.kind, { purge: a.purge === true, confirm: a.confirm }))
            },
        ),

        makeTool(
            'ld_link',
            "只写关系：nodes 建/更新节点、edges 建边、moves 移动节点；不写文件文本；整批原子，dry_run 预览。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    nodes: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{kind,name,ord?,attrs?}]' },
                    edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{from,slot,to,ord?,attrs?}]' },
                    moves: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{node,to_parent}]' },
                    import: {
                        type: 'object',
                        properties: {
                            file: { type: 'string', description: '绝对路径或相对项目根' },
                            format: { type: 'string', enum: ['jsonl', 'json'], description: 'jsonl 每行一个；json={nodes,edges,moves}' },
                            chunk: { type: 'integer', description: '每批行数（500）' },
                        },
                        required: ['file'],
                        additionalProperties: false,
                        description: '批量导入（单事务）',
                    },
                    dry_run: { type: 'boolean', description: '副本试算（false）' },
                },
                additionalProperties: false,
            },
            (a, exec) => {
                const root = definedProject(baseRoot(a, exec).root).path
                const nodes = normalizeNodes(Array.isArray(a.nodes) ? a.nodes : [])
                let edges = Array.isArray(a.edges) ? a.edges : []
                let moves = Array.isArray(a.moves) ? a.moves : []
                if (a.import) {
                    const parsed = parseImport(root, a.import)
                    nodes.push(...normalizeNodes(parsed.nodes))
                    edges = edges.concat(parsed.edges)
                    moves = moves.concat(parsed.moves)
                }
                const input = { nodes, edges, moves }
                if (a.dry_run) {
                    const dir = mkdtempSync(join(tmpdir(), 'layered-dry-'))
                    try {
                        const copy = join(dir, 'copy.sqlite')
                        copyFileSync(dbFile(root), copy)
                        const db = new DatabaseSync(copy)
                        try {
                            ensureCopy(db)
                            if (a.import) {
                                return { ...tx(db, () => applyChunks(db, input, a.import.chunk)), dry_run: true }
                            }
                            return { ...addBatch(db, input), dry_run: true }
                        } finally {
                            db.close()
                        }
                    } finally {
                        rmSync(dir, { recursive: true, force: true })
                    }
                }
                return withProject(root, (db) => {
                    if (!a.import) return addBatch(db, input)
                    return tx(db, () => applyChunks(db, input, a.import.chunk))
                })
            },
        ),

        makeTool(
            'ld_rm',
            "删除：nodes 节点（级联 composition 子树）、edges 边；批量需 confirm=\"DELETE\"，purge 才允许级联。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    nodes: { type: 'array', items: { type: 'string' }, description: '节点 key（kind:name）' },
                    edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{from,slot,to}]' },
                    confirm: { type: 'string', description: '必须为 "DELETE"' },
                },
                additionalProperties: false,
            },
            (a, exec) => withProject(baseRoot(a, exec).root, (db) => deleteBatch(db, { nodes: a.nodes, edges: a.edges }, { confirm: a.confirm })),
        ),

        makeTool(
            'ld_read',
            "只读查询：kind=schema|stats|ls|tree|find|cat|rows|route|paths|cycles|subgraph|outline|invariants；无副作用。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    kind: {
                        type: 'string',
                        enum: ['schema', 'stats', 'ls', 'tree', 'find', 'cat', 'route', 'paths', 'cycles', 'subgraph', 'invariants', 'rows', 'outline'],
                        description: '查询类型',
                    },
                    target: { type: 'string', description: 'ls/tree/cat/route/subgraph 的根（key 或路径）' },
                    slots: { type: 'array', items: { type: 'string' }, description: 'ls 只列这些槽位' },
                    all: { type: 'boolean', description: 'ls 含隐藏槽位' },
                    depth: { type: 'integer', description: 'tree/subgraph 深度（2/3）' },
                    max_nodes: { type: 'integer', description: 'tree/subgraph 上限（500/300）' },
                    types: { type: 'array', items: { type: 'string' }, description: 'outline 只取这些类型' },
                    direction: { type: 'string', enum: ['out', 'in', 'both'], description: 'subgraph 方向（out）' },
                    pattern: { type: 'string', description: 'find 名称模式（LIKE）' },
                    q: { type: 'string', description: 'find 全文关键词（FTS5）' },
                    kinds: { type: 'array', items: { type: 'string' }, description: 'find kind 过滤；rows 取第一个' },
                    under: { type: 'string', description: 'find 限定路径之下' },
                    keys: { type: 'array', items: { type: 'string' }, description: 'cat 节点 key（≤10）' },
                    span: { type: 'string', description: 'cat 片段：L10-20' },
                    max_chars: { type: 'integer', description: 'cat 上限（4096）' },
                    from: { type: 'string', description: 'paths 起点' },
                    to: { type: 'string', description: 'paths 终点' },
                    max_depth: { type: 'integer', description: 'paths 最大深度（4）' },
                    limit: { type: 'integer', description: '结果上限（50，最大 500）' },
                    offset: { type: 'integer', description: '分页偏移（0）' },
                },
                required: ['kind'],
                additionalProperties: false,
            },
            (a, exec) => withProject(baseRoot(a, exec).root, (db, root) => runQuery(db, root, a)),
        ),

        ...(() => {
            const editTool = makeTool(
            'ld_edit',
            "写回已登记文件的行区间：replace/before/after/append；支持按旧文本字面匹配（from+to）与 expect 哈希校验；写后同步索引。未登记或项目外文件请用 OPS 的 edit/write。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    file: { type: 'string', description: 'file:/a.py 或 chunk:/a.py#L1-10' },
                    unit: { type: 'string', description: '要替换的 chunk key（同文件）' },
                    from: { type: 'integer', description: '起始行（1-based）' },
                    to: { type: 'integer', description: '结束行（含）' },
                    expect: { type: 'string', description: '片段 sha256（行区间必填，append 可省；literal 默认 sha256(old)）' },
                    text: { type: 'string', description: '新文本；空串删除片段' },
                    old: { type: 'string', description: 'literal 原文（需唯一匹配）' },
                    mode: { type: 'string', enum: ['replace', 'before', 'after', 'append', 'literal'], description: '写回方式（replace）' },
                },
                required: ['file', 'text'],
                additionalProperties: false,
            },
            (a, exec) => withProject(baseRoot(a, exec).root, (db, root) => writeSplice(db, root, a)),
            )
            return [editTool]
        })(),
    ]
}

function ensureCopy(db) {
    const has = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='node'").get()
    if (!has) throw layerError('E_SCHEMA', '数据库结构缺失')
}

function runQuery(db, root, a) {
    const limit = Number.isInteger(a.limit) ? Math.min(Math.max(a.limit, 1), 500) : 0
    switch (a.kind) {
        case 'schema':
            return q.schema(db)
        case 'stats':
            return q.stats(db, root)
        case 'ls':
            return q.ls(db, a.target || 'folder:/', { slots: a.slots, all: a.all === true, limit: limit || 50, offset: a.offset || 0 })
        case 'tree':
            return q.tree(db, a.target || 'folder:/', { depth: a.depth ?? 2, maxNodes: a.max_nodes ?? 500 })
        case 'find':
            return q.find(db, { root, under: a.under, pattern: a.pattern ?? null, q: a.q ?? null, kinds: a.kinds ?? null, limit: limit || 50, offset: a.offset || 0 })
        case 'outline':
            if (!a.target) throw layerError('E_BAD_ARGS', 'outline 需要 target（file key 或路径）')
            return q.outline(db, a.target, { types: a.types ?? null, limit: limit || 200 })
        case 'rows':
            return q.rows(db, { kind: (a.kinds && a.kinds[0]) || null, name: a.pattern ?? null, limit: limit || 100, offset: a.offset || 0 })
        case 'cat': {
            const keys = Array.isArray(a.keys) && a.keys.length > 0 ? a.keys : a.target ? [a.target] : null
            if (!keys) throw layerError('E_BAD_ARGS', 'cat needs keys:[...] or target:"<key|path>"', 'e.g. target:"file:/src/a.py", span:"L10-20"')
            return q.cat(db, root, { keys, span: a.span ? parseSpan(a.span) : null, maxChars: a.max_chars || 4096 })
        }
        case 'route':
            return q.route(db, a.target)
        case 'paths':
            return q.paths(db, { from: a.from, to: a.to, maxDepth: a.max_depth ?? 4, limit: limit || 10 })
        case 'cycles':
            return q.cycles(db)
        case 'subgraph':
            return q.subgraph(db, { from: a.target || '/', depth: a.depth ?? 3, direction: a.direction || 'out', maxNodes: a.max_nodes ?? 300 })
        case 'invariants':
            return checkInvariants(db, root)
        default:
            throw layerError('E_BAD_ARGS', `未知查询 kind: ${a.kind}`)
    }
}

/** 节点规格规范化（补 key/path、清理 chunk 名）。 */
function normalizeNodes(list) {
    return list.map((spec) => {
        if (!spec || typeof spec !== 'object') return spec
        const out = { ...spec }
        if (out.content_hash !== undefined && out.hash === undefined) out.hash = out.content_hash
        if (!out.key && out.kind && (out.path || out.name)) {
            out.path = out.path || normPath(out.name)
            if (!out.name || String(out.name).includes('/')) out.name = String(out.path).split('/').pop()
        }
        if (out.kind === 'chunk' && typeof out.name === 'string' && /#L\d+-\d+$/.test(out.name)) out.name = undefined
        return out
    })
}

/** 读取导入文件，按对象形状分成节点/边/移动三类。 */
function parseImport(root, spec) {
    const file = String(spec.file || '')
    if (!file) throw layerError('E_IMPORT', 'import.file 不能为空')
    const abs = isAbsolute(file) ? file : join(root, file)
    let raw
    try {
        raw = readFileSync(abs, 'utf8')
    } catch (error) {
        throw layerError('E_IMPORT', `读取导入文件失败: ${error.message}`)
    }
    const format = spec.format || (abs.endsWith('.jsonl') ? 'jsonl' : 'json')
    const out = { nodes: [], edges: [], moves: [] }
    const push = (item, label) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw layerError('E_IMPORT', `${label}: 不是 JSON 对象`)
        if (item.type === 'edge' || (!item.type && item.from !== undefined && item.to !== undefined)) out.edges.push(item)
        else if (item.type === 'move' || (!item.type && item.node !== undefined && item.to_parent !== undefined)) out.moves.push(item)
        else out.nodes.push(item)
    }
    if (format === 'json') {
        let data
        try {
            data = JSON.parse(raw)
        } catch (error) {
            throw layerError('E_IMPORT', `JSON 解析失败: ${error.message}`)
        }
        if (Array.isArray(data)) data.forEach((item, i) => push(item, `json[${i}]`))
        else {
            for (const item of data.nodes ?? []) out.nodes.push(item)
            for (const item of data.edges ?? []) out.edges.push(item)
            for (const item of data.moves ?? []) out.moves.push(item)
        }
    } else {
        raw.split(/\r?\n/).forEach((line, i) => {
            const text = line.trim()
            if (!text || text.startsWith('//') || text.startsWith('#')) return
            let item
            try {
                item = JSON.parse(text)
            } catch (error) {
                throw layerError('E_IMPORT', `jsonl 第 ${i + 1} 行解析失败: ${error.message}`)
            }
            push(item, `jsonl 第 ${i + 1} 行`)
        })
    }
    return out
}

/** 分批应用导入内容（节点先于边，边先于移动），合并结果数组。 */
function applyChunks(db, input, size) {
    const chunk = Math.max(1, Number(size) || 500)
    const result = { nodes: [], edges: [], moves: [] }
    const run = (part) => {
        const list = input[part] ?? []
        for (let i = 0; i < list.length; i += chunk) {
            const partResult = addBatch(db, { [part]: list.slice(i, i + chunk) })
            result[part].push(...(partResult[part] ?? []))
        }
    }
    run('nodes')
    run('edges')
    run('moves')
    return result
}
