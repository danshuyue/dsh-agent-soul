/**
 * 摘录素材预算分配（2026-12-25）。
 *
 * 为什么单独成模块：
 *   全量流水把「所有会话」的对话都汇进同一份 conversations/*.jsonl。如果超预算时直接
 *   feedText.slice(-inputMax)，排在时间线靠前的会话会被整段砍掉，日志总结会话永远看不到它们。
 *   这里按「工作区 → 会话」分组：先保证每个会话至少贡献最近一条，再在各组剩余条目之间
 *   按「最新优先、轮流一轮一条」分配剩余预算，最后回到原始时间顺序格式化输出。
 * 零副作用、纯函数，便于单测钉死「每个会话都进素材」。
 */
import { groupSessions } from '../core/session-groups.js'
import { formatConversations } from './feed.js'

const ROW_OVERHEAD = 14 // `[HH:mm] 对方：` 与换行的大致开销

function rowCost(row) {
  return String(row?.text ?? '').length + ROW_OVERHEAD
}

/**
 * 按分组预算把 JSONL 行渲染成素材文本。
 * @param {Array<object>} rows readConversationRows 返回的结构化行
 * @param {number} inputMax 正文字数预算（<=0 视为不限）
 * @returns {string}
 */
export function budgetConversationRows(rows, inputMax) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r !== null && typeof r === 'object')
  if (list.length === 0) return ''
  const budget = Math.trunc(Number(inputMax) || 0)
  const fullText = formatConversations(list)
  if (budget <= 0 || fullText.length <= budget) return fullText

  const groups = groupSessions(list)
  const picked = new Set()
  const queues = new Map()
  let used = 0

  // ① 每个会话保底最近一条（这是「每个会话都进摘录素材」的底线，不受组大小歧视）
  for (const group of groups) {
    const rowsInGroup = Array.isArray(group.rows) ? group.rows : []
    if (rowsInGroup.length === 0) continue
    const last = rowsInGroup[rowsInGroup.length - 1]
    picked.add(last)
    used += rowCost(last)
    // 剩余候选按「最新优先」排进该组队列
    queues.set(group, rowsInGroup.slice(0, -1).reverse())
  }

  // ② 剩余预算在各组之间轮流分配（本轮取不下的超长行跳过，继续看该组更短的旧行）
  let progressed = true
  while (progressed) {
    progressed = false
    for (const group of groups) {
      const q = queues.get(group)
      if (!q || q.length === 0) continue
      while (q.length > 0) {
        const candidate = q.shift()
        const cost = rowCost(candidate)
        if (used + cost <= budget) {
          picked.add(candidate)
          used += cost
          progressed = true
          break
        }
      }
    }
  }

  // ③ 回到原始时间正序，保留「## 工作区」与「### 对话 N」分组头
  const ordered = list.filter((row) => picked.has(row))
  return formatConversations(ordered)
}
