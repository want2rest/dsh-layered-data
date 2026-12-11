import { createRequire } from 'node:module'
import MarkdownIt from 'markdown-it'
import { parseTree as jsoncParseTree } from 'jsonc-parser'
import { parseAllDocuments } from 'yaml'

const require = createRequire(import.meta.url)

const MAX_CHUNK_LINES = 40
const MAX_CHUNK_CHARS = 1000

const mdIt = new MarkdownIt({ html: true })

/**
 * Block-level Markdown chunker (markdown-it token stream). Emits non-overlapping
 * leaf blocks: heading / paragraph / code / table / list_item / html.
 * Inline nodes are not chunks (they would overlap their parent block).
 */
export function markdownChunks(text) {
  const tokens = mdIt.parse(String(text), {})
  const out = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    switch (t.type) {
      case 'heading_open': {
        const end = closeOf(tokens, i, 'heading_close')
        push(t, 'heading', { level: Number(t.tag.slice(1)), name: inlineText(tokens, i + 1, end) })
        i = end
        break
      }
      case 'paragraph_open': {
        const end = closeOf(tokens, i, 'paragraph_close')
        push(t, 'paragraph')
        i = end
        break
      }
      case 'fence': {
        if (!t.map) break
        const start = t.map[0] + 2
        const stop = t.map[1] - 1
        if (stop >= start) {
          const lang = String(t.info ?? '').trim().split(/\s+/)[0] || null
          out.push({ type: 'code', lang, start, end: stop, name: lang })
        }
        break
      }
      case 'code_block':
        push(t, 'code')
        break
      case 'table_open': {
        const end = closeOf(tokens, i, 'table_close')
        let rows = 0
        for (let j = i + 1; j < end; j++) if (tokens[j].type === 'tr_open') rows++
        push(t, 'table', { rows })
        i = end
        break
      }
      case 'list_item_open': {
        const end = closeOf(tokens, i, 'list_item_close')
        push(t, 'list_item', { name: inlineText(tokens, i + 1, end).slice(0, 60) })
        i = end
        break
      }
      case 'html_block':
        push(t, 'html')
        break
      case 'hr':
        break
      default:
        break
    }
  }
  return out

  function push(token, type, extra = {}) {
    if (!token.map) return
    const [start, end] = token.map
    if (end <= start) return
    out.push({ type, start: start + 1, end, ...extra })
  }
}

function closeOf(tokens, from, type) {
  for (let i = from + 1; i < tokens.length; i++) if (tokens[i].type === type) return i
  return tokens.length - 1
}

function inlineText(tokens, from, to) {
  for (let i = from; i <= to && i < tokens.length; i++) {
    if (tokens[i].type === 'inline') return String(tokens[i].content ?? '').replace(/\s+/g, ' ').trim()
  }
  return ''
}

/** Fallback: blank-line paragraph blocks (also used for unknown languages). */
export function heuristicChunks(text, chunkLines = MAX_CHUNK_LINES, chunkChars = MAX_CHUNK_CHARS) {
  const lines = String(text).split(/\r?\n/)
  const out = []
  let start = 0
  let buf = []
  const flush = (end) => {
    if (!buf.length) return
    out.push({ type: 'paragraph', start: start + 1, end })
    buf = []
  }
  lines.forEach((line, i) => {
    if (!line.trim()) {
      flush(i)
      start = i + 1
    } else {
      if (!buf.length) start = i
      buf.push(line)
      if (buf.join('\n').length >= chunkChars || buf.length >= chunkLines) {
        flush(i + 1)
        start = i + 1
      }
    }
  })
  flush(lines.length)
  return out
}

// ---------------------------------------------------------------------------
// 数据格式：JSON/JSONC（jsonc-parser）、YAML（yaml CST）、TOML/CSV（启发式）、
// INI/CSS（复用已有 tree-sitter wasm；未就绪时回退启发式）。
// ---------------------------------------------------------------------------

function lineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

function lineAt(starts, offset) {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

function spanOf(starts, startOffset, endOffset) {
  const start = lineAt(starts, Math.max(0, startOffset))
  const end = Math.max(start, lineAt(starts, Math.max(startOffset, endOffset - 1)))
  return { start, end }
}

/** JSON / JSONC / .ipynb: 顶层属性（或数组元素）各成一块，name 用 JSON 路径。 */
export function jsonChunks(text) {
  let tree
  try {
    tree = jsoncParseTree(text, [])
  } catch {
    return null
  }
  if (!tree) return null
  const starts = lineStarts(text)
  const out = []
  if (tree.type === 'object') {
    for (const prop of tree.children ?? []) {
      if (prop.type !== 'property') continue
      const keyNode = prop.children?.[0]
      const key = typeof keyNode?.value === 'string' ? keyNode.value : keyNode?.text ?? '?'
      out.push({ type: 'json.property', name: '$.' + key, ...spanOf(starts, prop.offset, prop.offset + prop.length) })
    }
  } else if (tree.type === 'array') {
    const items = tree.children ?? []
    for (let i = 0; i < items.length; i++) {
      const el = items[i]
      out.push({ type: 'json.item', name: '$[' + i + ']', ...spanOf(starts, el.offset, el.offset + el.length) })
    }
  }
  if (!out.length) {
    out.push({ type: tree.type === 'array' ? 'json.array' : 'json.object', name: '$', ...spanOf(starts, tree.offset, tree.offset + tree.length) })
  }
  return out
}

/** YAML / YML: 顶层映射键各成一块；多文档加 docN: 前缀；name 用点路径。 */
export function yamlChunks(text) {
  let docs
  try {
    docs = parseAllDocuments(text, { keepSourceTokens: false })
  } catch {
    return null
  }
  const starts = lineStarts(text)
  const out = []
  docs.forEach((doc, di) => {
    const c = doc.contents
    if (!c) return
    const prefix = docs.length > 1 ? `doc${di + 1}:` : ''
    const isMap = Array.isArray(c.items) && c.items.length > 0 && c.items[0] && c.items[0].key !== undefined
    if (isMap) {
      for (const pair of c.items) {
        const keyNode = pair.key
        const key = keyNode && typeof keyNode.value !== 'undefined' ? keyNode.value : keyNode?.source ?? '?'
        const startOff = keyNode?.range?.[0] ?? 0
        const valueNode = pair.value
        const endOff = valueNode?.range?.[1] ?? keyNode?.range?.[1] ?? startOff
        out.push({ type: 'yaml.key', name: prefix + String(key), ...spanOf(starts, startOff, endOff) })
      }
    } else if (Array.isArray(c.items)) {
      c.items.forEach((item, i) => {
        const r = item?.range
        out.push({ type: 'yaml.item', name: `${prefix}[${i}]`, ...spanOf(starts, r?.[0] ?? 0, r?.[1] ?? 0) })
      })
    } else {
      const r = c.range
      out.push({ type: 'yaml.doc', name: prefix || '$', ...spanOf(starts, r?.[0] ?? 0, r?.[1] ?? 0) })
    }
  })
  return out
}

/** TOML: 按 [table] 节切；无节时整文件一块。 */
export function tomlChunks(text) {
  const lines = text.split('\n')
  const out = []
  let cur = null
  lines.forEach((line, i) => {
    const m = /^\s*\[\[?([^\]]+)\]\]?\s*$/.exec(line)
    if (m) {
      if (cur) out.push({ type: 'toml.table', name: cur.name, start: cur.start, end: i })
      cur = { type: 'toml.table', name: m[1].trim(), start: i + 1 }
    }
  })
  if (cur) out.push({ type: 'toml.table', name: cur.name, start: cur.start, end: lines.length })
  return out
}

/** CSV / TSV: 每 200 行一块。 */
export function csvChunks(text) {
  const lines = text.split('\n')
  if (lines.length < 3) return null
  const out = []
  const step = 200
  for (let i = 0; i < lines.length; i += step) {
    const end = Math.min(i + step, lines.length)
    out.push({ type: 'csv.block', name: `rows ${i + 1}-${end}`, start: i + 1, end })
  }
  return out
}

/** INI / .env / .editorconfig: tree-sitter-ini 的 section/setting 节点。 */
export function iniChunks(text) {
  const parser = parsers.get('ini')
  if (!parser) return null
  // The INI grammar needs a trailing newline; adopt trims it before chunking.
  const src = text.endsWith('\n') ? text : text + '\n'
  const tree = parser.parse(src)
  if (!tree || tree.rootNode?.hasError) return null
  const out = []
  for (const node of tree.rootNode.namedChildren ?? []) {
    if (node.type === 'section') {
      const nameNode = node.namedChildren?.find((c) => c.type === 'section_name')?.namedChildren?.[0]
      out.push({ type: 'ini.section', name: nameNode?.text?.trim() ?? 'section', start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    } else if (node.type === 'setting') {
      const nameNode = node.namedChildren?.find((c) => c.type === 'setting_name')
      out.push({ type: 'ini.key', name: (nameNode?.text ?? '').trim() || '?', start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    }
  }
  tree.delete?.()
  return out.length ? out : null
}

/** CSS: 顶层 rule_set / at-rule 各成一块。 */
export function cssChunks(text) {
  const parser = parsers.get('css')
  if (!parser) return null
  const src = text.endsWith('\n') ? text : text + '\n'
  const tree = parser.parse(src)
  if (!tree || tree.rootNode?.hasError) return null
  const out = []
  for (const node of tree.rootNode.namedChildren ?? []) {
    if (node.type === 'rule_set') {
      const sel = node.namedChildren?.find((c) => c.type === 'selectors')
      const name = (sel?.text ?? node.text).split('\n')[0].trim().slice(0, 60)
      out.push({ type: 'css.rule', name, start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    } else if (node.type === 'media_statement' || node.type === 'supports_statement' || node.type === 'keyframes_statement') {
      out.push({ type: 'css.at-rule', name: node.text.split('\n')[0].trim().slice(0, 60), start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    }
  }
  tree.delete?.()
  return out.length ? out : null
}

// ---------------------------------------------------------------------------
// 代码侧：web-tree-sitter（WASM）。异步初始化一次；未就绪时调用方用启发式。
// ---------------------------------------------------------------------------

const CODE_LANGS = {
  python: ['function_definition', 'class_definition'],
  javascript: ['function_declaration', 'class_declaration', 'method_definition'],
  typescript: ['function_declaration', 'class_declaration', 'method_definition', 'interface_declaration', 'type_alias_declaration'],
  tsx: ['function_declaration', 'class_declaration', 'method_definition'],
  go: ['function_declaration', 'method_declaration', 'type_declaration'],
  rust: ['function_item', 'struct_item', 'impl_item', 'enum_item', 'trait_item'],
  java: ['method_declaration', 'class_declaration', 'interface_declaration'],
  cpp: ['function_definition', 'class_specifier', 'struct_specifier'],
  c: ['function_definition', 'struct_specifier'],
  ruby: ['method', 'class', 'module'],
  shell: ['function_definition'],
  csharp: ['method_declaration', 'class_declaration'],
  php: ['function_definition', 'class_declaration'],
}

const WASM_BY_LANG = {
  python: 'tree-sitter-python.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  go: 'tree-sitter-go.wasm',
  rust: 'tree-sitter-rust.wasm',
  java: 'tree-sitter-java.wasm',
  cpp: 'tree-sitter-cpp.wasm',
  c: 'tree-sitter-cpp.wasm',
  ruby: 'tree-sitter-ruby.wasm',
  shell: 'tree-sitter-bash.wasm',
  csharp: 'tree-sitter-c-sharp.wasm',
  php: 'tree-sitter-php.wasm',
  ini: 'tree-sitter-ini.wasm',
  css: 'tree-sitter-css.wasm',
}

let ts = null
let tsInit = null
const parsers = new Map()

/** Initialize tree-sitter once. Returns false when unavailable (missing deps). */
export function initCodeAst() {
  if (!tsInit) {
    tsInit = (async () => {
      try {
        const mod = await import('web-tree-sitter')
        const Parser = mod.Parser ?? mod.default?.Parser
        const Language = mod.Language ?? mod.default?.Language
        if (!Parser || !Language) return false
        await Parser.init()
        ts = { Parser, Language }
        return true
      } catch {
        return false
      }
    })()
  }
  return tsInit
}

async function parserFor(lang) {
  if (parsers.has(lang)) return parsers.get(lang)
  if (!ts) return null
  try {
    const pkg = require.resolve('@vscode/tree-sitter-wasm/package.json')
    const wasm = require('node:path').join(require('node:path').dirname(pkg), 'wasm', WASM_BY_LANG[lang])
    const language = await ts.Language.load(wasm)
    const parser = new ts.Parser()
    parser.setLanguage(language)
    parsers.set(lang, parser)
    return parser
  } catch {
    return null
  }
}

/** Tree-sitter chunker for code: functions/classes/methods as chunks. */
export function codeChunksSync(text, lang) {
  const parser = parsers.get(lang)
  if (!parser) return null
  const types = CODE_LANGS[lang]
  if (!types) return null
  const tree = parser.parse(text)
  if (!tree || tree.rootNode?.hasError) return null
  const out = []
  const seen = new Set()
  const visit = (node) => {
    if (types.includes(node.type)) {
      const id = `${node.startIndex}-${node.endIndex}`
      if (!seen.has(id)) {
        seen.add(id)
        const nameNode = node.childForFieldName?.('name') ?? (node.namedChildren ?? []).find((c) => c.type === 'name' || c.type === 'identifier')
        const name = nameNode ? nameNode.text.slice(0, 80) : node.type
        out.push({
          type: node.type.includes('class') ? 'class' : node.type.includes('interface') || node.type.includes('type_alias') ? 'type' : 'function',
          name,
          start: node.startPosition.row + 1,
          end: node.endPosition.row + 1,
        })
      }
    }
    for (const child of node.namedChildren ?? []) visit(child)
  }
  visit(tree.rootNode)
  tree.delete?.()
  return out.length ? out : null
}

/**
 * 按行区间包含关系建立嵌套：父块严格包含子块（起止相同视为兄弟）。
 * 返回对象仍保持原数组顺序；父块用 parent 引用指向同一数组中的块对象。
 * 注意：markdown 块本身是平的，不会产生父块；tree-sitter 的嵌套函数/方法会成为子块。
 */
export function nestBlocks(blocks) {
  const items = blocks.map((block) => ({ ...block, parent: null }))
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end)
  const stack = []
  const contains = (outer, inner) =>
    outer.start <= inner.start &&
    outer.end >= inner.end &&
    !(outer.start === inner.start && outer.end === inner.end)
  for (const block of sorted) {
    while (stack.length && !contains(stack[stack.length - 1], block)) stack.pop()
    if (stack.length) block.parent = stack[stack.length - 1]
    stack.push(block)
  }
  return items
}

/**
 * Parse a file into chunks synchronously.
 * - markdown: markdown-it token stream (block spans)
 * - known code language: tree-sitter if initialized, else heuristic
 * - everything else: heuristic paragraphs
 */
export function chunkFile(text, lang) {
  const raw = String(text)
  if (lang === 'markdown') return { engine: 'markdown-it', chunks: markdownChunks(raw) }
  const dataChunkers = {
    json: { engine: 'jsonc', fn: jsonChunks },
    jsonc: { engine: 'jsonc', fn: jsonChunks },
    ipynb: { engine: 'jsonc', fn: jsonChunks },
    yaml: { engine: 'yaml', fn: yamlChunks },
    yml: { engine: 'yaml', fn: yamlChunks },
    toml: { engine: 'toml', fn: tomlChunks },
    csv: { engine: 'csv', fn: csvChunks },
    tsv: { engine: 'csv', fn: csvChunks },
    ini: { engine: 'tree-sitter', fn: iniChunks },
    env: { engine: 'tree-sitter', fn: iniChunks },
    editorconfig: { engine: 'tree-sitter', fn: iniChunks },
    css: { engine: 'tree-sitter', fn: cssChunks },
  }
  const spec = dataChunkers[lang]
  if (spec) {
    const chunks = spec.fn(raw)
    if (chunks) return { engine: spec.engine, chunks }
  }
  if (WEB_LANG_SET.has(lang)) {
    const chunks = codeChunksSync(raw, lang)
    if (chunks) return { engine: 'tree-sitter', chunks }
  }
  return { engine: 'heuristic', chunks: heuristicChunks(raw) }
}

const WEB_LANG_SET = new Set(Object.keys(CODE_LANGS))

const WARM_LANGS = ['python', 'javascript', 'typescript', 'go', 'rust', 'java', 'ini', 'css']

/** Pre-load grammars so later chunkFile() calls are synchronous tree-sitter parses. */
export async function warmCodeAst(langs = WARM_LANGS) {
  if (!(await initCodeAst())) return false
  // Sequential load: web-tree-sitter's Language.load is not safe to run
  // concurrently for many grammars (observed intermittent load failures).
  for (const lang of langs) await parserFor(lang)
  return true
}
