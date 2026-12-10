/** DSH 插件入口：注册层状数据工具。 */
import { buildTools } from './lib/tools.js'
import { warmCodeAst } from './lib/ast/index.js'

export const name = 'layered-data'
export const inject = ['tools']

export function apply(ctx, config) {
    warmCodeAst().catch(() => {}) // 预热 tree-sitter 语法；失败则代码文件退回启发式分块
    const tools = buildTools(config || {})
    ctx.effect(() => {
        const disposers = tools.map((tool) => ctx.tools.register(tool))
        return () => {
            for (const dispose of disposers) {
                try {
                    dispose()
                } catch {
                    // 已卸载或未被接受
                }
            }
        }
    }, 'layered-data tools')
}

apply.inject = ['tools']

export default { name, inject, apply }
