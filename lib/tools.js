/** 层状数据工具的对外入口：7 个工具（layered_edit 另带 layered_write 兼容别名）+ 参数 Schema + handler 映射。 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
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

const PATH_PROP = { type: 'string', description: '项目根目录（含 AGENTS.sqlite）；省略则从当前目录向上查找' }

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
        throw layerError('E_NOT_FOUND', `未找到层状数据项目（从 ${path || process.cwd()} 向上）`, '先执行 layered_project action=create 或 action=adopt')
    }
    return found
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
        async execute(args) {
            try {
                return await handler(args || {})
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
    const rootDefault = () => config.root || process.cwd()

    return [
        makeTool(
            'layered_project',
            '项目级操作（入口工具，不直接写结构）：discover 向上查找 AGENTS.sqlite；list 列出发现的层状项目；create 初始化项目；adopt 把现有目录纳入管理（目录非空且尚未初始化时自动 create，扫描文件、增量切块，并只重建变化文件的内容索引）；reindex 只重建 FTS5 内容索引；export 导出 JSON（不生成 Markdown）；remove 解除管理（默认软禁用，purge 需 confirm="DELETE"）。读数据走 layered_query，写结构走 layered_add/layered_create。',
            {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['discover', 'list', 'create', 'adopt', 'reindex', 'export', 'remove'], description: '操作类型' },
                    path: PATH_PROP,
                    dir: { type: 'string', description: 'action=list 时扫描的起始目录（默认同 path）' },
                    force: { type: 'boolean', description: 'create 覆盖已有 AGENTS.sqlite' },
                    max_files: { type: 'integer', description: 'adopt 文件上限（默认 3000）' },
                    max_depth: { type: 'integer', description: 'adopt 目录递归深度（默认 8）' },
                    blocks: { type: 'boolean', description: 'adopt 是否切分文本块（默认 true）' },
                    nested: { type: 'boolean', description: 'adopt 是否索引嵌套子项目（自带 AGENTS.sqlite 的目录；默认 false 跳过）' },
                    include: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'adopt/reindex 只纳入这些相对路径（前缀或通配：* 单段、** 任意、? 单字符；如 ["src", "docs/*.md"]）',
                    },
                    exclude: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'adopt/reindex 排除这些相对路径（优先级高于 include，如 ["dist", "*.lock"]）',
                    },
                    db_file: {
                        type: 'string',
                        description: 'create 时的数据库相对路径（默认 AGENTS.sqlite；允许子目录如 db/index.sqlite，禁止绝对路径与 ..）',
                    },
                    purge: { type: 'boolean', description: 'remove 时彻底删除（默认软禁用）' },
                    confirm: { type: 'string', description: 'purge 时需为 "DELETE"' },
                },
                required: ['action'],
                additionalProperties: false,
            },
            (a) => {
                const target = a.path || rootDefault()
                switch (a.action) {
                    case 'discover': {
                        const found = discover(target)
                        if (!found.found) return { found: false, visited: found.visited?.slice(-5) ?? [] }
                        return { found: true, root: found.path, db: dbFile(found.path), disabled: found.disabled }
                    }
                    case 'list':
                        return { projects: listProjects(a.dir || target) }
                    case 'create':
                        return createProject(target, { force: a.force === true, dbFile: a.db_file })
                    case 'adopt': {
                        // 一步式：非空目录没有分层数据库时先初始化
                        if (!isLayeredProject(target)) createProject(target)
                        return withProject(target, async (db, root) => {
                            const stats = await adoptProject(target, {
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
                        return withProject(target, (db) => exportDb(db))
                    case 'reindex':
                        return withProject(target, (db, root) => rebuildSearch(db, root, { include: a.include, exclude: a.exclude }))
                    case 'remove':
                        return removeProject(definedProject(target).path, { purge: a.purge === true, confirm: a.confirm })
                    default:
                        throw layerError('E_ARGS', `未知 action: ${a.action}`)
                }
            },
        ),

        makeTool(
            'layered_create',
            '声明式创建：target=kind 新建节点类型；target=slot 在 kind 上新建槽位（class=composition 构成/association 交叉引用，to 为逗号分隔的类型名，* 表示任意）；target=route 把文件系统路径绑定到节点（kind 传节点 key，to 传相对路径）；target=project 等价 layered_project create。',
            {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['project', 'kind', 'slot', 'route'], description: '创建对象' },
                    name: { type: 'string', description: 'kind/slot 名称' },
                    kind: { type: 'string', description: 'slot 所属 kind；route 时为节点 key（如 file:index.js）' },
                    to: { type: 'string', description: 'slot 允许的目标类型（逗号分隔）；route 时为文件系统相对路径' },
                    class: { type: 'string', enum: ['composition', 'association'], description: 'slot 类别（默认 composition）' },
                    max_children: { type: 'integer', description: '槽位子项上限（-1 不限；composition 默认 1）' },
                    description: { type: 'string', description: 'kind 描述' },
                    ord: { type: 'integer', description: '槽位排序（默认 100）' },
                    path: PATH_PROP,
                },
                required: ['target'],
                additionalProperties: false,
            },
            (a) => {
                if (a.target === 'project') return createProject(a.path || rootDefault(), {})
                return withProject(a.path || rootDefault(), (db) => {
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
                        const attrs = { ...node.attrs, route: a.to }
                        db.prepare('UPDATE node SET attrs = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), new Date().toISOString(), node.id)
                        return { routed: node.key, to: a.to }
                    }
                    throw layerError('E_ARGS', `未知 target: ${a.target}`)
                })
            },
        ),

        makeTool(
            'layered_remove',
            '移除声明：target=kind 删除自定义类型（内置抛 E_BUILTIN，含节点时需 purge+confirm）；target=slot 删除自定义槽位；target=project 等价 layered_project remove。',
            {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['kind', 'slot', 'project'], description: '移除对象' },
                    name: { type: 'string', description: 'kind/slot 名称' },
                    kind: { type: 'string', description: 'slot 所属 kind' },
                    purge: { type: 'boolean', description: '级联删除（默认只删声明）' },
                    confirm: { type: 'string', description: 'purge 时需为 "DELETE"' },
                    path: PATH_PROP,
                },
                required: ['target'],
                additionalProperties: false,
            },
            (a) => {
                if (a.target === 'project') return removeProject(definedProject(a.path || rootDefault()).path, { purge: a.purge === true, confirm: a.confirm })
                const target = a.target === 'kind' ? 'nodetype' : a.target
                return withProject(a.path || rootDefault(), (db) => removeSlotOrKind(db, target, a.name, a.kind, { purge: a.purge === true, confirm: a.confirm }))
            },
        ),

        makeTool(
            'layered_add',
            '批量写结构（默认原子）：nodes 按 kind+name 幂等 upsert；edges 追加边（from 的 slot 指向 to，composition 强制单父并查环）；moves 换父；import 从 JSONL/JSON 文件批量导入（整体一个事务）。dry_run=true 在数据库副本上试算，返回同样的统计而不改动项目。',
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    nodes: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{kind,name,ord?,attrs?,content_hash?}]' },
                    edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{from,slot,to,ord?,attrs?}]，from/to 为 name 或 kind:name' },
                    moves: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{node,to_parent}]' },
                    import: {
                        type: 'object',
                        properties: {
                            file: { type: 'string', description: '绝对路径或相对项目根' },
                            format: { type: 'string', enum: ['jsonl', 'json'], description: 'jsonl=每行一个对象；json={nodes,edges,moves} 或数组' },
                            chunk: { type: 'integer', description: '每批行数（默认 500）' },
                        },
                        required: ['file'],
                        additionalProperties: false,
                        description: '从文件批量导入节点/边/移动（整体一个事务，失败全回滚）',
                    },
                    dry_run: { type: 'boolean', description: '在副本上试算（默认 false）' },
                },
                additionalProperties: false,
            },
            (a) => {
                const root = definedProject(a.path || rootDefault()).path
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
            'layered_delete',
            '批量删除（原子，需 confirm="DELETE"）：nodes 级联删除 composition 子树；edges 只删边。',
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    nodes: { type: 'array', items: { type: 'string' }, description: '节点 key（kind:name）' },
                    edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{from,slot,to}]' },
                    confirm: { type: 'string', description: '必须为 "DELETE"' },
                },
                additionalProperties: false,
            },
            (a) => withProject(a.path || rootDefault(), (db) => deleteBatch(db, { nodes: a.nodes, edges: a.edges }, { confirm: a.confirm })),
        ),

        makeTool(
            'layered_query',
            '只读查询（kind 必填）：schema（类型/槽位声明）、stats、ls（列子节点）、tree（构成子树）、find（名称/全文/类型过滤）、cat（取节点与块，可带 span 片段）、route（文件路径→节点）、paths（最短关系链）、cycles、subgraph（子图）、invariants（完整校验）、rows（按 kind 列表）。',
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    kind: {
                        type: 'string',
                        enum: ['schema', 'stats', 'ls', 'tree', 'find', 'cat', 'route', 'paths', 'cycles', 'subgraph', 'invariants', 'rows', 'outline'],
                        description: '查询类型',
                    },
                    target: { type: 'string', description: 'ls/tree/cat/route/subgraph 的根（节点 key 或路径）' },
                    slots: { type: 'array', items: { type: 'string' }, description: 'ls 只列这些槽位' },
                    all: { type: 'boolean', description: 'ls 包含隐藏槽位' },
                    depth: { type: 'integer', description: 'tree/subgraph 深度（默认 2/3）' },
                    max_nodes: { type: 'integer', description: 'tree/subgraph 节点上限（默认 500/300）' },
                    types: { type: 'array', items: { type: 'string' }, description: 'outline 只返回这些元素类型（heading/paragraph/code/table/...）' },
                    direction: { type: 'string', enum: ['out', 'in', 'both'], description: 'subgraph 方向（默认 out）' },
                    pattern: { type: 'string', description: 'find 名称模式（LIKE）' },
                    q: { type: 'string', description: 'find 全文关键词（FTS5 按块）' },
                    kinds: { type: 'array', items: { type: 'string' }, description: 'find 的 kind 过滤；rows 只取第一个' },
                    under: { type: 'string', description: 'find 限定在某个路径之下' },
                    keys: { type: 'array', items: { type: 'string' }, description: 'cat 的节点 key（≤10）' },
                    span: { type: 'string', description: 'cat 片段：L10-20' },
                    max_chars: { type: 'integer', description: 'cat 输出上限（默认 4096）' },
                    from: { type: 'string', description: 'paths 起点' },
                    to: { type: 'string', description: 'paths 终点' },
                    max_depth: { type: 'integer', description: 'paths 最大深度（默认 4）' },
                    limit: { type: 'integer', description: '结果上限（默认 50）' },
                    offset: { type: 'integer', description: '分页偏移（默认 0）' },
                },
                required: ['kind'],
                additionalProperties: false,
            },
            (a) => withProject(a.path || rootDefault(), (db, root) => runQuery(db, root, a)),
        ),

        ...(() => {
            const editTool = makeTool(
            'layered_edit',
            '写回文件片段（不是整文件覆盖）：行区间模式用 unit 或 from/to + expect（当前片段 sha256，不符抛 E_STALE）；字面量模式 mode=literal 用 old/text，在文件内唯一匹配后替换，无需先读，默认 expect=sha256(old)。mode=replace 替换 [from,to]、before/after 在区间前后插入、append 追加到文件尾。同一文件写入在进程内串行（文件键队列），跨进程由 intent WAL 与原子 rename 兜底。写后自动重建该文件的 chunk 与 FTS 行。',
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    file: { type: 'string', description: '文件节点 key（file:/src/a.py）或 chunk key（chunk:/src/a.py#L1-10）' },
                    unit: { type: 'string', description: '可选：要替换的 chunk key（跨文件则报错）' },
                    from: { type: 'integer', description: '起始行（1-based），与 to 成对出现' },
                    to: { type: 'integer', description: '结束行（含）' },
                    expect: { type: 'string', description: '当前片段的 sha256（行区间模式必填，append 可省；literal 默认 sha256(old)）' },
                    text: { type: 'string', description: '新文本；传空串表示删除该片段' },
                    old: { type: 'string', description: 'literal 模式：要替换的原文（必须唯一匹配）' },
                    mode: { type: 'string', enum: ['replace', 'before', 'after', 'append', 'literal'], description: '写回方式（默认 replace；literal=按字面量唯一替换）' },
                },
                required: ['file', 'text'],
                additionalProperties: false,
            },
            (a) => withProject(a.path || rootDefault(), (db, root) => writeSplice(db, root, a)),
            )
            return [editTool, { ...editTool, name: 'layered_write', description: '（兼容别名）layered_edit 的旧名，请优先使用 layered_edit。' }]
        })(),
    ]
}

function ensureCopy(db) {
    const has = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='node'").get()
    if (!has) throw layerError('E_SCHEMA', 'AGENTS.sqlite 结构缺失')
}

function runQuery(db, root, a) {
    const limit = a.limit
    switch (a.kind) {
        case 'schema':
            return q.schema(db)
        case 'stats':
            return q.stats(db, root)
        case 'ls':
            return q.ls(db, a.target || 'folder:/', { slots: a.slots, all: a.all === true, limit: limit || 200 })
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
