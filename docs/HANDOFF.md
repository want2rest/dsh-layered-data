# HANDOFF — dsh-layered-data 0.0.1

> 给“新会话/接手者”的最小上下文。详细设计见 `docs/DETAIL.md`；本文只记录**当前状态、入口、验证方法与已知边界**。

## 1. 当前状态

- 插件：`dsh-layered-data@0.0.1`，已安装到 `C:\Users\tao20\.dsh\profiles\web`（入口 `include:layered-data`）。
- 发布物：`C:\Users\tao20\.dsh\releases\dsh-layered-data-0.0.1.tgz`。
- 源码仓库：`C:\Users\tao20\AppData\IDE\DSH\Explore\Layered_Data_Format`。
- 上下文说明为“最终描述版”：不含版本历史；工具名为 `ld_*`（`ld_project/ld_define/ld_link/ld_read/ld_edit/ld_rm/ld_remove`）。
- **升级/改名后必须重开会话**：旧会话的工具调用表按启动时的函数名分发，会得到 `unknown tool`。

## 2. 目录结构

```
index.js                 # 插件入口：apply / inject / 逐工具注册
cordis.patch.yml         # bundle patch（insert layered-data）
lib/
  project.js             # 项目发现/创建/移除/adopt/export 配置
  registry.js            # kind/slot 注册表（schema/v1.json 驱动）
  schema-gen.js          # 读 schema 配置 → DDL + seed
  schema/v1.json         # 冻结的数据模型配置
  store.js               # 节点/边批量增删、移动、校验
  query.js               # schema/stats/ls/tree/find/cat/rows/route/paths/cycles/subgraph/outline/invariants
  write.js               # 行区间写回（replace/before/after/append/literal）、intent WAL、原子 rename
  search.js              # FTS5 trigram 索引（find q 用）
  invariants.js          # 不变量：哈希、span、循环、重复名、孤儿、手改
  export.js              # JSON 导出
  ast/index.js           # 分块：markdown-it / tree-sitter / jsonc / yaml / ini / css / toml / csv
  db.js / path.js / util.js / queue.js
test/                    # selftest / writecheck / gatecheck / pathtest / nestcheck / filterscheck
docs/DETAIL.md           # 完整设计说明（数据模型、AST、写回、过滤、库命名）
```

## 3. 工具与语义

- **默认根**：未传 `workdir` 时取会话工作区（`exec.agent.session.header.cwd`），不再回落到宿主进程 cwd。
- **门控**：`projectGate` 按 cwd 查找项目；有项目才暴露 `ld_*`（`ld_project` 永久可用），2s 缓存；`LAYERED_GATE=off` 可强制全开。
- **数据模型**：`kind`（folder/file/chunk + 自定义）→ `slot`（composition/association）→ `node`（key=`kind:path`，attrs JSON）→ `edge`（from,slot,to 唯一）。
- **内容不落库**：文件存 `content_hash`；chunk 存 `attrs.span={start_line,end_line}` 与 `text_hash`。
- **写回**：`ld_edit` 按行区间 + `expect`（片段 sha256，不含行尾换行）；literal 模式默认 `expect=sha256(old)`；写后自动重切受影响的 chunk 并更新 FTS。
- **读**：`ld_read kind=cat` 返回行区间内容（默认 4096 字符上限）；`outline` 返回块列表（含嵌套 `parent`）。

## 4. 验证命令（应全 PASS）

```bash
node test/selftest.mjs     # 15 项核心
node test/writecheck.mjs   # 15 项写回
node test/gatecheck.mjs    # 3 项门控
node test/pathtest.mjs     # 8 项路径/库命名
node test/nestcheck.mjs    # 嵌套 chunk 树
node test/filterscheck.mjs # include/exclude
```

## 5. 发布步骤

```bash
npm pack                                  # 产 dsh-layered-data-<ver>.tgz
cp dsh-layered-data-<ver>.tgz ~/.dsh/releases/
# 用 plugin_manager install_bundle target=file:<绝对路径>
```

## 6. 已知边界（按重要性）

1. **无跨进程写锁**：两个进程同时写同一文件时是 last-write-wins；靠 `expect` 哈希与 intent WAL 补账兜底，不保证强一致。
2. **无 schema 迁移**：`schema/v1.json` 冻结；改模型需 `export → create 新库 → adopt`，没有自动迁移器。
3. **adopt 是“扫描器”**：过滤不持久化；删除文件的节点不会自动清理（需后续 prune 设计）。
4. **`.samples/` 被外部进程锁住**（`AGENTS.sqlite` 报 `Device or resource busy`）；其中的 md/js 样本已被误删，只剩 DB；必要时重启 IDE/占用进程后重建。
5. **Windows**：rename 有 EBUSY/EPERM 重试；长路径与大小写不敏感文件系统未做特殊处理。
6. **FTS 为 trigram**：2 字符中文查询走 LIKE 回退，较慢。

## 7. 关键决策（一句话版）

SQLite 是唯一数据源；不生成 Markdown；写回按行区间 + 哈希守卫；文件内容不落库（只存 span/哈希）；AST 用于索引而非语义理解；工具名短前缀、描述为最终版；门控按项目存在性动态暴露。
