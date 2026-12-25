/**
 * event-text.js —— 从会话事件里取纯文本与「算不算人话」的纯工具函数。
 *
 * 2026-12-25：从旧 lib/extract.js 迁出。旧 extract.js 负责「规则打分自动写记忆卡」，
 * 随旧卡引擎一起删除；这里只保留事件正文提取、来源判断、桥接信封剥离等纯函数，
 * 供全量日记流水采集、锚点信号、语气空轮判断、宿主自检继续使用。
 * 不 import store / memory / state，永不引入模块环。
 */
import { isSubagentAgent } from './core/host.js'

/** 宿主自己注入的上下文来源 —— 这些 user/message 不是人在说话。 */
const INJECTED_SOURCES = new Set([
  'runtime-context', 'time-context', 'time-sampled', 'system-reminder', 'system',
  'skill-catalog', 'user-approval', 'compact-checkpoint', 'tool-registry', 'model', 'plugin',
  'soul-tone'
])

/** 人在说话的来源：真人直接说的，或桥接进来的人话（QQ 桥等）。 */
const HUMAN_SOURCES = new Set(['user', 'qq', 'qq-bridge', 'fishbuddy', 'speak-up'])

export function isOwnerMessage(text) {
  const body = String(text ?? '')
  if (/群友「/.test(body)) return false
  if (/·QQ \d+）/.test(body) && !/用户本人/.test(body)) return false
  return true
}

export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block?.type === 'text' ? String(block.text ?? '') : ''))
    .join('')
    .trim()
}

export function messageContentOf(event) {
  const holder = event?.payload !== undefined ? event.payload : event?.data
  if (holder === undefined || holder === null) return undefined
  return holder.content ?? holder.message?.content
}

export function sourceKindOf(event) {
  const holder = event?.payload !== undefined ? event.payload : event?.data
  return String(holder?.source?.kind ?? '')
}

export function isHumanEvent(event) {
  const kind = sourceKindOf(event)
  if (kind === '') return true
  if (INJECTED_SOURCES.has(kind)) return false
  if (HUMAN_SOURCES.has(kind)) return true
  if (/^(subagent|goal|tool-|system-|schedule)/.test(kind)) return false
  return false
}

const ENVELOPE_RE = /^\s*[（(]([^（）()\n]{0,80})[）)]\s*/
const TRIGGER_HINTS = /主动搭话|定时任务|距上次说话|qq_pass|系统提示|请判断|这一轮不是/

export function unwrapBridgeText(raw) {
  const body = String(raw ?? '').trim()
  if (body === '') return { text: '', drop: true, reason: '空' }

  const matched = body.match(ENVELOPE_RE)
  if (matched !== null) {
    if (TRIGGER_HINTS.test(matched[1])) return { text: '', drop: true, reason: '主动搭话/定时任务的触发模板' }
    return { text: body.slice(matched[0].length).trim(), drop: false }
  }
  if (TRIGGER_HINTS.test(body.slice(0, 120))) return { text: '', drop: true, reason: '触发模板（无信封）' }
  return { text: body, drop: false }
}

const skeletonOf = (s) => String(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '')

export function isEchoOfAssistant(text, assistantTexts = []) {
  const a = skeletonOf(text)
  if (a.length < 4) return false
  for (const other of assistantTexts) {
    const b = skeletonOf(other)
    if (b.length === 0) continue
    if (a === b) return true
    if (a.length >= 6 && b.length >= 6 && (b.includes(a) || a.includes(b))) return true
  }
  return false
}

export function currentUserText(agent, { lookback = 200 } = {}) {
  const session = agent?.session
  if (session === undefined || session === null) return ''
  let events = []
  try {
    if (typeof session.snapshotEvents === 'function' && typeof session.seq === 'number') {
      const to = session.seq + 1
      const first = typeof session.firstLiveSeq === 'number' ? session.firstLiveSeq : 0
      const from = Math.max(first, session.seq - Math.max(1, Number(lookback) || 200))
      events = session.snapshotEvents(from, to)
    } else if (Array.isArray(session.events)) {
      events = session.events.slice(-Math.max(1, Number(lookback) || 200))
    }
  } catch {
    return ''
  }
  if (!Array.isArray(events) || events.length === 0) return ''

  const assistantTexts = []
  for (const event of events) {
    if ((event?.type ?? event?.kind) !== 'assistant/message') continue
    const said = textOfContent(messageContentOf(event))
    if (said !== '') assistantTexts.push(said)
  }

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if ((event?.type ?? event?.kind) !== 'user/message') continue
    if (sourceKindOf(event) !== 'user') continue
    if (!isHumanEvent(event)) continue
    const raw = textOfContent(messageContentOf(event))
    if (raw === '') continue
    const unwrapped = unwrapBridgeText(raw)
    if (unwrapped.drop) continue
    if (isEchoOfAssistant(unwrapped.text, assistantTexts)) return ''
    if (unwrapped.text.replace(/\s+/g, '').length < 4) return ''
    if (unwrapped.text !== '') return unwrapped.text
  }
  return ''
}

export function eventsSince(agent, fromSeq) {
  try {
    const session = agent?.session
    if (session === undefined || session === null) return []
    if (typeof session.snapshotEvents === 'function') {
      const first = typeof session.firstLiveSeq === 'number' ? session.firstLiveSeq : 0
      const from = Math.max(Number(fromSeq) || 0, first)
      const to = typeof session.seq === 'number' ? session.seq + 1 : undefined
      const list = to !== undefined ? session.snapshotEvents(from, to) : session.snapshotEvents(from)
      return Array.isArray(list) ? list : []
    }
    if (Array.isArray(session.events)) {
      return session.events.filter((event) => Number(event?.seq) > Number(fromSeq))
    }
  } catch {
    /* 读不到就算了 */
  }
  return []
}

export function maxSeqOf(agent) {
  try {
    const session = agent?.session
    if (session !== undefined && session !== null && typeof session.seq === 'number') return session.seq
  } catch {
    /* 忽略 */
  }
  const events = eventsSince(agent, -1)
  return events.reduce((max, event) => Math.max(max, Number(event?.seq) || 0), 0)
}

export function isSubagentSession(agent) {
  return isSubagentAgent(agent)
}

/** session/event 回调里的 session 参数 → 子会话判断（包成 { session } 走同一判据）。 */
export function isSubagentHeader(header) {
  return isSubagentAgent({ session: { header } })
}

/**
 * 助手消息的正文：只取 text 块，不回退 reasoning / tool-call。
 * 入参 holder 是事件里的 data / payload（或直接含 content 的对象）。
 */
export function assistantTextOf(holder) {
  const content = holder?.message?.content ?? holder?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join(' ').trim()
}
