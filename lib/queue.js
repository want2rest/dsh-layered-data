/**
 * 文件键单写入队列：同一文件的写回串行，不同文件并行。
 * 进程内实现；跨进程仍由 SQLite 事务与 content_hash 兜底。
 */

const tails = new Map()

/**
 * 按 key 串行执行 task。
 * @param {string} key 队列键（通常是 `<root>:<file key>`）
 * @param {() => Promise<T>|T} task
 * @returns {Promise<T>}
 */
export function enqueue(key, task) {
    const prev = tails.get(key) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(() => task())
    const tail = run.catch(() => {})
    tails.set(key, tail)
    const cleanup = () => {
        if (tails.get(key) === tail) tails.delete(key)
    }
    tail.then(cleanup, cleanup)
    return run
}

/** 当前等待中的队列键（调试/测试用）。 */
export function queueSize() {
  return tails.size
}
