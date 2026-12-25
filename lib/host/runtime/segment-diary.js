/**
 * 宿主装配 · segment-diary.js（2026-12-25）
 *
 * 日记独立成段，按「前几天发生过这些」的第一人称叙述代入。
 *
 * 为什么单独开一段、且只在会话首轮注入：
 *   · 之前摘录不进模型（「只是日志」），但树树要日记能自然代入；
 *   · 日记每天变，若每轮重算会打断系统前缀缓存，还会把旧事当成刚发生；
 *   · 放尾部动态锚点（order 275，排在记忆 250 之后），首轮给一次背景，
 *     之后撤掉，当前会话自己聊过什么以会话历史为准。
 */
import { todayKey } from '../../diary/completion.js'
import { readRecentExcerpts } from '../../diary/history.js'
import { note } from '../../env.js'
import { loadConfig } from '../../store.js'
import { configPath, diaryExcerptDir, diaryExcerptPath } from '../../paths.js'
import { fileSignature, renderCached } from './segment-cache.js'
import { isFirstTurnOfSession } from './turns.js'

/** 缓存兜底轮数（非首轮走空串分支，这里只保证同轮不重算）。 */
const DIARY_CACHE_TURNS = 7

/** 把最近几天的摘录渲染成自然叙述，空列表返回空串。 */
export function renderDiaryBlock({ today, days = 3, maxChars = 600 } = {}) {
  const rows = readRecentExcerpts(today, days)
  if (rows.length === 0) return ''
  const lines = ['前几天发生过这些：']
  for (const entry of rows) {
    const items = (Array.isArray(entry.lines) ? entry.lines : []).slice(0, 4)
    if (items.length === 0) continue
    const parts = String(entry.date ?? '').split('-')
    const label = parts.length === 3 ? `${Number(parts[1])}月${Number(parts[2])}日` : entry.date
    lines.push(`${label}：${items.join('；')}`)
  }
  if (lines.length === 1) return ''
  let out = lines.join('\n')
  if (out.length > maxChars) out = `${out.slice(0, Math.max(0, maxChars - 1))}…`
  return out
}

function diarySignature(now, days) {
  const files = [fileSignature(diaryExcerptDir(), configPath())]
  for (let i = 1; i <= days; i += 1) {
    files.push(diaryExcerptPath(todayKey(now - i * 24 * 60 * 60 * 1000)))
  }
  return files.join('|')
}

export function registerDiarySegment(ctx, systemPrompt, llm, config) {
  void llm
  void config
  ctx.effect(() => {
    try {
      return systemPrompt.context({
        name: 'soul:diary',
        order: 275,
        text: (context) => {
          const cfg = loadConfig()
          if (cfg.enabled === false || cfg.diaryInjectEnabled === false) return ''
          const agent = context?.agent
          if (!isFirstTurnOfSession(agent)) return ''
          const now = Date.now()
          const days = Math.max(1, Math.min(14, Math.trunc(Number(cfg.diaryInjectDays) || 3)))
          const maxChars = Math.max(100, Math.min(4000, Math.trunc(Number(cfg.diaryInjectMaxChars) || 600)))
          return renderCached(agent, 'diary', () => {
            return renderDiaryBlock({ today: todayKey(now), days, maxChars })
          }, {
            sig: diarySignature(now, days),
            everyTurns: DIARY_CACHE_TURNS,
            maxAgeMs: 0
          })
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('already registered')) return () => {}
      note('diary', `注入段注册失败：${error instanceof Error ? error.message : error}`)
      return () => {}
    }
  }, 'dsh-agent-soul: diary context')
}
