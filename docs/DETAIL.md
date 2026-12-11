# 分层项目图谱（layered-data）

把“项目结构 + 关系 + 状态”存进项目根目录的 `AGENTS.sqlite`（或 `.layered/config.json` 的 `db` 指定的相对路径）：数据库是唯一数据源，不生成 Markdown；需要备份时导出 JSON。读写都走工具：读按行区间取文件片段，写按行区间替换/插入并校验内容哈希。

## 数据模型

- `kind`：节点类型（内置 `folder`/`file`/`chunk`，可扩展）。
- `slot`：某种 kind 的具名后继关系；`class=composition`（结构边，每个子节点单父）或 `association`（依赖边，可多父）。
- `node`：`key = "<kind>:<path>"`，`attrs` 为 JSON（如 chunk 的 `span`）。
- `edge`：`(from, slot, to)` 唯一的邻接表；按 slot 注册遍历规则，不深拷贝内容。
- 内容不落库：文件只记 `hash`，chunk 只记 `attrs.span={start_line,end_line}` 与 `text_hash`；`cat` 时按行号从磁盘取。

## 分块引擎（AST）

- Markdown → `markdown-it` token 流（`:engine=markdown-it`）：heading（带 `level`/`name`）、paragraph、code（围栏内容行 + 语言）、table（`rows` 计数）、list_item、html 各成 chunk，块级不重叠；比 mdast 快约 10 倍。
- 代码 → `web-tree-sitter` + `@vscode/tree-sitter-wasm`（`:engine=tree-sitter`）：function/class 节点成 chunk，`name` 取语法树 `name` 字段；支持 python/javascript/typescript/tsx/go/rust/java/csharp/cpp/c/ruby/shell/php。
- JSON/JSONC/.ipynb → `jsonc-parser`（`:engine=jsonc`）：顶层属性成 chunk（`json.property`，`name` 为 `$.key`），数组元素为 `json.item`，支持注释与尾逗号。
- YAML → `yaml` 包 CST（`:engine=yaml`）：顶层映射键成 chunk（`yaml.key`），多文档加 `docN:` 前缀。
- INI/.env/.editorconfig、CSS → 复用 tree-sitter wasm（`:engine=tree-sitter`）：`ini.section`/`ini.key`、`css.rule`/`css.at-rule`；解析器未预热时退回启发式。
- TOML → 按 `[table]` 节切（`:engine=toml`）；CSV/TSV → 每 200 行一块（`:engine=csv`）。
- 其余文本 → 空行段落（`:engine=heuristic`，40 行/1000 字符封顶）。
- `layered_query kind:outline` 按文件列出 chunk 的 `type/level/lang/engine/span`，可用 `types` 过滤。
- tree-sitter 语法由插件启动时 `warmCodeAst()` 预热；未就绪时代码文件退回启发式分块。

## 工具

| 工具 | 作用 |
|---|---|
| `layered_project` | discover / list / create / adopt / reindex / export / remove；adopt 对未初始化的目录一步式建库 |
| `layered_create` / `layered_remove` | 注册或移除 nodetype、slot；create target=route 绑定文件路径 |
| `layered_add` | 批量 nodes / edges / moves，事务内原子；支持 JSONL/JSON 导入 |
| `layered_delete` | 删节点（级联 composition 子树）或边 |
| `layered_query` | schema / stats / ls / tree / outline / find / cat / route / paths / cycles / subgraph / invariants / rows |
| `layered_edit` | 写回：行区间 replace / before / after / append 或字面量唯一替换（mode=literal，old/text），`expect` 校验片段哈希；写后自动重建该文件的 chunk 与 FTS。`layered_write` 为兼容别名 |

## 约束落点

- 邻居与层级：`edge` 邻接表 + `out_deg/in_deg`，深度 ≥3 由索引支撑的递归 CTE 遍历。
- 写冲突：写回前校验 `expect`（片段 sha256），不符抛 `E_STALE`；同一文件的写入在进程内按文件键队列串行，跨进程由 intent WAL 与原子 rename 兜底。
- 可迁移：配置只在项目内 `.layered/config.json`，无绝对路径依赖。

## 安装 / 卸载

插件是一个普通 npm 包（`dsh-layered-data`），不依赖全局安装：

- 安装：`plugin_manager install_bundle`，target 指向本包目录（含 `package.json` 的绝对路径）。
- 卸载：`plugin_manager remove_bundle`，target=`dsh-layered-data`；工具立即消失，profile 依赖与 bundle 条目一并回滚。
- 重装：再次 `install_bundle` 同一路径即可；插件无持久化全局状态，项目数据只在其 `AGENTS.sqlite`。

## 冒烟测试

已在本机通过多轮真实工具调用：建库/adopt/stats/ls → add（dry_run、chunk）/cycle/多父/deps/paths/delete 级联/invariants → 卸载后工具失效、重装后恢复。v0.2.0-dev 起另有 `test/selftest.mjs` 覆盖写回、队列、一步式 adopt 与导出。

## 内容检索与批量导入（v0.1.1）

- `layered_query kind=find q=...`：有索引时走 FTS5 trigram（`search_doc` + `search_fts`，外部内容表），按 `bm25` 排序；`[...q].length < 3`（如 2 字中文）自动回退 `LIKE`。**一个文件只返回首个命中**（同一文档取第一次出现）。
- 索引由 `layered_project action=adopt` 自动建立，`action=reindex` 全量重建（上限 5000 文件 / 单文件 2MB）；文件改动后索引**不会自动同步**，需 reindex。
- `layered_add import={file,format:'jsonl'|'json',chunk}`：整批一个事务，失败全回滚（JSONL 解析错误带行号 `E_IMPORT`）。每行按形状分类：`from+to` → 边，`node+to_parent` → 移动，其余 → 节点；`dry_run=true` 同样适用于导入。
- `layered_create target=route`：把文件系统路径写到节点 `attrs.route`；`layered_query kind=route target=/routes/x` 反查节点（也接受节点 key 与文件路径）。

## 通用写回（v0.2.0-dev）

- `layered_edit`：`file` 可为 `file:`/`chunk:` key；`unit` 指定要替换的 chunk；或用 `from`/`to` 行区间。`mode=replace`（默认）/`before`/`after`/`append`；`mode=literal` 时用 `old`/`text` 做唯一匹配替换（无需先读，重复匹配抛 `E_AMBIGUOUS`，无匹配抛 `E_NO_MATCH`，默认 `expect=sha256(old)`）。
- 并发：同文件写入通过 `lib/queue.js` 的文件键队列串行（跨进程另由 SQLite 事务 + intent WAL 兜底）；不同文件并行。
- 落盘：先写 `.layered/wal/<txid>.json` intent，原子 `rename` 覆盖文件，数据库事务里更新 file hash、重建 chunk、重建 FTS 行，最后删 intent；进程崩溃后下一次写回由 `recoverWal` 补账。
- 读：`layered_query kind=cat` 支持 `keys`（≤10）与 `span:L10-20`，从磁盘按行区间取；写回后用同一批次会话即可定位新 chunk。
- 初始化：`layered_project action=adopt` 对非空目录自动 `create`（一步式）；重复 adopt 先删旧 chunk 再重建，不会留下幽灵块；`skipped_sample` 列出被跳过的文件及原因。
- 备份：`layered_project action=export` 返回 `{schema_version, exported_at, nodes, edges}`，纯 JSON，不写 Markdown、不写文件。

## 低成本优化（v0.6.1）

- **adopt 增量切块 + 增量索引**：逐文件比对 `content_hash`，只对新增/变更文件切块并 `reindexFile`；返回 `changed:[fileKey...]` 与 `index:{files,bytes}`（仅统计本次重建的文件）。未变文件不再全库重建 FTS。
- **事务分批**：adopt 每 200 个条目 `COMMIT`/`BEGIN` 一次，WAL 不再无限增长；每 25 个条目 `setImmediate` 让出事件循环，长 adopt 期间其他工具调用仍可响应。
- **嵌套子项目跳过**：默认跳过自带 `AGENTS.sqlite` 的子目录（`skipped_sample` 标记 `nested-project`）；需要索引时传 `nested:true`。monorepo 根不再重复索引子项目。
- **路径越界拒绝**：所有磁盘访问经 `assertInside`（`lib/path.js`）校验，`file:/../x`、`cat`、`layered_edit`、intent 恢复一律抛 `E_PATH_ESCAPE`。
- **错误映射**：`SQLITE_BUSY/LOCKED` → `E_BUSY`，`EBUSY/EPERM` → `E_FS_BUSY`，其余 `SQLITE_*` → `E_DB`，均带 hint。
- **find 超时字段**：无索引回退扫描上限 3s，超时返回 `timed_out:true`（有界，不挂死调用）。
- 回归测试：`node test/perfcheck.mjs` 覆盖增量索引、嵌套跳过、两条路径越界、全量 reindex。

## 性能：O(N²) 消除（v0.6.2）

3,000 文件 / 6,000 块的基准（`node test/bench3.mjs`，临时目录，Windows + node:sqlite）：

| 场景 | 优化前 | 优化后 | 说明 |
|---|---|---|---|
| 首次 adopt（3000 文件） | 23.5s | **4.4s** | 5.3× |
| 未变更 re-adopt | 8.2s | **1.45s** | 5.6× |
| 单文件改动 re-adopt | 7.6s | **1.5s** | 约 0.5ms/文件 |
| chunkFile ×3000（纯切块） | — | 6.2ms | 切块本身不是瓶颈 |

两处 O(N²) 被消除：

1. **chunk 删除用范围扫描**：`key LIKE 'chunk:/x#L%'` 在默认大小写不敏感 LIKE 下无法走索引，每个文件都全表扫；改为 `key >= 'chunk:/x#L' AND key < 'chunk:/x#M'` 的索引范围删除。
2. **度数与边遍历去相关子查询**：`recomputeDegrees` 原先逐节点 `COUNT(*)`（3k 节点 × 9k 边）；改为一次 `GROUP BY` 聚合重建。`syncFileChunks` 也不再对每个 chunk 做边表计数，直接按刚插入的边设置 `in_deg/out_deg`。
3. 新增索引 `edge_from(from_id)`、`edge_to(to_id)`，用于按文件统计出度与按目标查边。

注意：`adopt` 返回的 `files` 是**本次新增**的文件数（未变文件不计），`changed` 是本次切块重建的文件列表。

## 性能：mtime 快路径 / 预编译语句 / 块级 diff（v0.6.3）

3,000 文件 / 6,000 块的基准（`node test/bench3.mjs`）继续下降：

| 场景 | v0.6.2 | v0.6.3 | 说明 |
|---|---|---|---|
| 首次 adopt（3000 文件） | 4.4s | **2.84s** | 预编译语句缓存 + 块级 diff |
| 未变更 re-adopt | 1.45s | **0.44s** | mtime 快路径：stat 未变不读文件 |
| 单文件改动 re-adopt | 1.5s | **0.44s** | 约 0.15ms/文件 |
| chunkFile ×3000（纯切块） | 6.2ms | 7.9ms | 切块本身不是瓶颈 |

三处改动：

1. **mtime 快路径**：adopt 用 `statSync(abs, { bigint: true })` 取 `mtimeNs`，与文件节点 `attrs.mtime_ns`、`attrs.size` 比对；命中则跳过读文件与 sha256。旧库没有这两个字段时自动退化为读文件算 hash；`layered_edit` 写回后同步 `attrs.mtime_ns`。
2. **预编译语句缓存**：`lib/db.js` 新增 `stmt(db, sql)`，用 `WeakMap<db, Map<sql, Statement>>` 缓存，adopt 热路径（`upsertNode`/`addEdge`/`syncFileChunks`）复用，避免每个文件重复 prepare。
3. **块级 diff**：`syncFileChunks` 先按 key 范围查出旧 chunk，按 `key` 对齐——同 key 同 hash 不动，同 key 异 hash 原地 UPDATE，新 key INSERT，消失的 key DELETE；返回 `{chunks, edges, inserted, updated, removed}`。行内编辑只更新受影响块（实测 `inserted:0, updated:1, removed:0`，其余 chunk id 不变）；行号位移时 key 变化，仍走删除+插入。

注意：`attrs.mtime_ns` 是 JSON 字段而非 schema 列，无需迁移；`layered_edit` 的 `expect` 校验仍是最终正确性兜底。

## Schema 配置（v1 冻结）

`AGENTS.sqlite` 的结构不再硬编码在 `lib/registry.js`，而是由 `schema/v1.json` 声明式生成：

- `schema/v1.json`：`schema_version`、`frozen: true`、`tables`（列/约束/`without_rowid`）、`indexes`、`kinds`、`slots`、`meta_defaults`。
- `lib/schema-gen.js`：`loadSchema(version)` → `buildDdl(config)` → `seedRegistry(db, config)`；`schema_version` 与代码不一致直接抛 `E_SCHEMA`。
- **冻结语义**：v1 的 DDL、索引、内置 kind/slot（名称、`to_kinds`、`max_children`、顺序）与旧硬编码版逐字节等价；改它等于改数据格式，必须升 `SCHEMA_VERSION` 并提供迁移脚本，而非改 `schema/v1.json`。
- 用户扩展不加配置文件：`layered_create target=kind/slot` 把新类型与槽位写入数据库（`builtin=0`）；配置文件只描述**内置**骨架。
- 新增 v2 时：复制 `schema/v1.json` 为 `v2.json` 修改，同时写 `lib/migrate.js`（`ALTER TABLE`/回填），`ensureSchema` 检测 `meta.schema_version` 并升级；旧库不重新 seed。

## adopt 过滤与数据库命名（v0.8.0）

- 数据库名不再写死：`.layered/config.json` 的 `db` 字段存相对路径（默认 `AGENTS.sqlite`）；`layered_project action:create` 的 `db_file` 可指定，例如 `db/index.sqlite`。允许子目录，禁止绝对路径与 `..`；一个项目根只允许一个库。
- 发现：`discover` / `openProject` 先读配置再取库；没有配置的旧项目回退 `AGENTS.sqlite`。不做“换名迁移”——换库请 `export` 后重新 `create` + `adopt`。
- adopt 会动态忽略数据库文件本身（含 `-wal` / `-shm`），自定义库名也不会被当作文本索引。
- adopt / reindex 新增 `include` / `exclude`（相对项目根）：无通配符按前缀匹配（`src` 命中整个子树）；`*` 单段、`**` 任意段、`?` 单字符；`exclude` 永远优先。include 只命中深层文件时，祖先目录建为容器并标 `attrs.partial=true`。
- 过滤不持久化、不改 schema，只影响本次扫描；统计新增 `filtered`（被过滤条数），`skipped_sample` 记录前 20 条原因。

### 幂等性与边界（v0.8.1）

- 单文件 adopt 可重复执行：节点按 key upsert，第二次 `files:0, chunks:0`，节点/边/块总数不变；块级 diff 只重建变化的块。
- `partial` 标记在目录被完整覆盖后清除（全量 adopt 或 include 覆盖整棵子树时）。
- 嵌套项目（含自己的 `AGENTS.sqlite` 或自定义库）默认跳过；显式 include 指向其目录也跳过。
- `layered_query kind:invariants` 新增 `W_CASE_DUPLICATE`：同一父节点下仅大小写不同的兄弟名（Windows 下会映射到同一文件）。
- 回归：`test/repeatcheck.mjs` 5 项 + `test/selftest.mjs` 13 项全 PASS。
