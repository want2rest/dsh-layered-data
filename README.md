# dsh-layered-data

[github.com/want2rest/dsh-layered-data](https://github.com/want2rest/dsh-layered-data)

DSH 插件：把“项目结构 + 关系 + 状态”存进项目根目录的 `AGENTS.sqlite`，让 Agent 按**行区间**读文件片段、按**行区间**写回，而不是整文件覆盖。数据库是唯一数据源，不生成 Markdown；备份用 `layered_project export` 导出 JSON。

## 安装

```bash
# 从 npm（公开发布后）
dsh plugin install dsh-layered-data

# 从本地目录 / tarball
dsh plugin install ./dsh-layered-data-0.7.0.tgz
```

安装后重启会话（或重载插件）即可看到 `layered_*` 工具。

## 快速开始

```text
layered_project action=create path=/path/to/project     # 建库（空目录）
layered_project action=adopt  path=/path/to/project     # 扫描现有文件、切块、建索引（一步式）
layered_query   kind=ls      target=folder:/             # 列子节点
layered_query   kind=outline target=file:/src/main.py    # 列出代码/文档块
layered_query   kind=cat     keys=["chunk:/src/main.py#L10-25"]
```

写回片段（行区间 + 内容哈希校验，防止并发覆盖）：

```text
layered_query   kind=cat keys=["chunk:/src/main.py#L10-25"]          # 先取 expect=sha256
layered_edit    file=chunk:/src/main.py#L10-25 expect=<sha256> text="..."
layered_edit    file=file:/src/main.py mode=literal old="old text" text="new text"
```

## 工具

| 工具 | 作用 |
|---|---|
| `layered_project` | discover / list / create / adopt / reindex / export / remove |
| `layered_create` / `layered_remove` | 注册/移除 nodetype、slot；`target=route` 绑定文件路径 |
| `layered_add` / `layered_delete` | 批量写结构：节点、边、换父；支持 JSONL/JSON 导入与 `dry_run` |
| `layered_query` | schema / stats / ls / tree / find / cat / route / paths / cycles / subgraph / invariants / rows / outline |
| `layered_edit` | 行区间或字面量写回，写后自动重建 chunk 与 FTS |

## 数据模型

- `kind`：节点类型，内置 `folder` / `file` / `chunk`，可用 `layered_create` 扩展。
- `slot`：kind 的具名后继；`composition` 结构边（单父），`association` 交叉引用（多父）。
- `node`：`key = "<kind>:<path>"`；文件只存 `hash`，chunk 只存 `span` 与 `text_hash`，**内容不落库**。
- `edge`：邻接表 `(from, slot, to)`；遍历由 slot 驱动。
- schema 定义在 `schema/v1.json`（v1 冻结）；改数据格式需升 `SCHEMA_VERSION` 并提供迁移。

## 已知限制

- 单写者假设：同一项目被多个进程同时写时，用内容哈希拦截（`E_STALE`），不是分布式锁。
- 文本/代码切块依赖 tree-sitter 语法；未预热的语言退回启发式分段。
- `adopt` 有文件上限（默认 3000），大仓请先调 `max_files`。
- Node ≥ 22.13（使用内置 `node:sqlite`）。

## 卸载

```bash
dsh plugin uninstall dsh-layered-data
```

卸载不影响项目里的 `AGENTS.sqlite`；不想保留索引时删除它即可（可先 `layered_project action=export` 备份）。

## License

MIT
