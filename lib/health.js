/**
 * health.js —— 每日健康一行（2026-11-04 建，2026-12-25 改为 md 记忆口径）。
 *
 * 每天在 soul.log 留一行给人看的工程指标，不进提示词、不影响人格/心情/目的。
 * 用 health.json 记 lastDate，保证同一天重复调用（全局 session/event 监听等）也只写一行。
 * 每项单独 try/catch，取不到的写 `-`，任何情况下都不许抛。
 */
import { readdirSync } from 'node:fs'
import { appendLogLine, cardWriteFailureCount, resetCardWriteFailureCount } from './env.js'
import { atomicWrite, diaryExcerptDir, exists, healthStatePath, notesIndexPath, readText } from './paths.js'
import { normalizeConfig } from './state/cache.js'
import { memoryStatsOf } from './md-memory.js'
import { diaryIsCompleteFor, todayKey } from './diary/completion.js'
import { reportLine } from './evidence.js'

function safe(fn, fallback = null) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function latestExcerptDate() {
  let latest = ''
  try {
    for (const name of readdirSync(diaryExcerptDir())) {
      const matched = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(String(name))
      if (matched !== null && matched[1] > latest) latest = matched[1]
    }
  } catch {
    return ''
  }
  return latest
}

function countNotes() {
  const file = notesIndexPath()
  if (!exists(file)) return 0
  const raw = readText(file)
  if (String(raw).trim() === '') return null
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed?.notes)) return null
  return parsed.notes.length
}

function diaryMetric(cfg) {
  const bound = String(cfg?.excerptSessionId ?? '').trim() !== ''
  const date = latestExcerptDate()
  if (!bound) return { date: date === '' ? '-' : date, state: '未绑' }
  if (date === '') return { date: '-', state: '缺' }
  return { date, state: diaryIsCompleteFor(date) ? '完整' : '缺' }
}

/** 拼健康行：只读文件计数，不改写任何状态文件。 */
export function renderHealthLine({ cwd = '', config = {}, now = Date.now() } = {}) {
  void now
  const cfg = safe(() => normalizeConfig(config), {})
  const mem = safe(() => memoryStatsOf(cwd), null)
  const memoryBlock = mem === null
    ? '记忆 -'
    : `记忆 主题=${mem.topics} 条目=${mem.entries}（${mem.chars} 字，索引 ${mem.indexLines} 行）`

  const noteCount = safe(() => countNotes(), null)
  const diary = safe(() => diaryMetric(cfg), null)
  const writeFailures = safe(() => cardWriteFailureCount(), null)

  const base = '[health] ' + [
    memoryBlock,
    `笔记 ${noteCount === null ? '-' : noteCount} 篇`,
    diary === null
      ? '摘录 最近=-'
      : `摘录 最近=${diary.date} ${diary.state}`,
    `写盘失败 ${writeFailures === null ? '-' : writeFailures}`
  ].join('｜')

  const evidenceSuffix = safe(() => {
    const memoryRecords = mem === null ? undefined : mem.entries
    return reportLine(cfg, { memoryRecords, notesCount: noteCount === null ? undefined : noteCount })
  }, '')
  return evidenceSuffix === '' ? base : `${base}｜${evidenceSuffix}`
}

function readLastHealthDate() {
  try {
    const raw = readText(healthStatePath())
    if (String(raw).trim() === '') return ''
    const parsed = JSON.parse(raw)
    return typeof parsed?.lastDate === 'string' ? parsed.lastDate : ''
  } catch {
    return ''
  }
}

function saveLastHealthDate(date) {
  try {
    const saved = atomicWrite(healthStatePath(), `${JSON.stringify({ lastDate: date })}\n`)
    return saved?.ok === true
  } catch {
    return false
  }
}

/** 每天写一行健康指标；写成功后才重置写盘失败计数。 */
export function writeDailyHealth({ cwd = '', config = {}, now = Date.now() } = {}) {
  let date = ''
  try {
    date = todayKey(now)
    if (readLastHealthDate() === date) return { written: false, date, line: '' }
    const line = renderHealthLine({ cwd, config, now })
    if (appendLogLine(line) !== true) return { written: false, date, line }
    saveLastHealthDate(date)
    safe(() => resetCardWriteFailureCount())
    return { written: true, date, line }
  } catch (error) {
    try {
      process.stderr.write(`[soul] 每日健康行写入失败：${error instanceof Error ? error.message : error}\n`)
    } catch {
      /* stderr 不可用就算了 */
    }
    return { written: false, date, line: '' }
  }
}
