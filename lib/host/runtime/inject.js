/**
 * 宿主装配 · inject.js
 * 由 lib/host/runtime.js 按职责拆出（2026-11-06 模块化重构），函数体保持原样。
 */
import { ECHO_LINE_MAX_CHARS, ECHO_SECTION_MAX_CHARS, STICKY_MAX_SESSIONS } from '../meta.js'
import { loadConfig, moodState } from '../../store.js'
import { readRecentChat, renderSelfSection, todayKey } from '../../diary.js'
import { hasHumanInputThisTurn, isFirstTurnOfSession } from './turns.js'
import { isSubagentSession } from '../../event-text.js'
import { note } from '../../env.js'
import { randomUUID } from 'node:crypto'
import { recentInjectBySession } from './state.js'
import { DEFAULTS } from '../../config-defaults.js'
import { takeTone, toneLevelOf } from '../../tone.js'
import { mark } from '../../evidence.js'
import { diaryJsonlPath, diarySelfMonthPath } from '../../paths.js'
import { fileSignature } from './segment-cache.js'



/**
 * 把缓冲里的条目渲染成一个小节；没有条目时返回空串。
 *
 * @param {Array<{ text: string }>} items takeEcho 的返回值
 * @returns {string}
 */
export function renderEchoSection(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const lines = []
  for (const item of items) {
    // 换行折成空格：一条记忆里就算带了换行，回执也必须是一行，否则列表结构会断。
    const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const shown = text.length > ECHO_LINE_MAX_CHARS ? `${text.slice(0, ECHO_LINE_MAX_CHARS)}…` : text
    lines.push(`- ${shown}`)
  }
  if (lines.length === 0) return ''
  // 数据边界已移除：回执按「我记得刚说过」自然叙述，先扣标题开销再裁正文。
  const header = '我记得刚说过：\n'
  const budgetForBody = Math.max(0, ECHO_SECTION_MAX_CHARS - header.length)
  let body = lines.join('\n')
  if (body.length > budgetForBody) {
    body = budgetForBody > 1 ? `${body.slice(0, budgetForBody - 1)}…` : ''
  }
  if (body === '') return ''
  return `${header}${body}`
}



/**
 * 新会话第一轮额外注入的「最近」（2026-10-31）。
 *
 * 补的是这条断层：树树不会在一个对话里做完所有事 —— 修插件、QQ 聊天、
 * 闲聊是分开的会话。记忆卡给的是零碎事实（「树树大二」「不喜欢机械」），
 * 日记又只写到「昨天」。所以新开一个对话时，她不知道今天早些时候
 * 在别的对话里做过什么，也不知道昨天具体是怎么过的。
 *
 * 这里有两块：
 *   ① 今天到目前为止的流水（conversations/<今天>.jsonl 是所有会话汇总的）
 *   ② 最近几次心里话（2026-11-21 / 0.10.2）：她自己写的 `diary/self/*.md`，
 *      最近 selfInjectDays 天、每条正文前 selfInjectChars 字，只读文件、不调模型
 *
 * 只在第一轮注入，不每轮重复。
 *
 * 2026-11-21 / 0.10.1：**摘录不再进上下文**。
 * 原来这里并两块（前几天摘录 + 今天的流水），但摘录和记忆卡重复得厉害：
 * 摘录里「对方讲了某某设定」这种条目，记忆卡里本来就有一条一模一样的事实，
 * 而上下文里还有今天的流水 —— 三份东西讲同一件事，白烧 token。
 * 定下的口径：**摘录只是日志，给人翻，不给模型读。**
 * 记忆回答「他是什么样的人」，摘录回答「那天干了什么」，后者不进提示词。
 *
 * @returns {string} 空串 = 没有可注入的内容
 */
export function renderRecentSection(cfg, now = Date.now()) {
  try {
    const rawMax = Number(cfg?.memoryRecentInjectMaxChars)
    const maxChars = Number.isFinite(rawMax)
      ? Math.max(0, Math.trunc(rawMax))
      : DEFAULTS.memoryRecentInjectMaxChars
    // 0 = 关闭「最近」段（与独立预算开关同一口径）。
    if (maxChars <= 0) return ''
    const chatChars = Number(cfg.memoryRecentChatChars)
    const today = todayKey(now)
    const parts = []

    if (Number.isFinite(chatChars) && chatChars > 0) {
      // 2026-11-04：流水里主人怎么标也跟着配置走（空 = 中性的「对方」）
      const chat = readRecentChat(today, Math.min(Math.trunc(chatChars), 12000), cfg.ownerName)
      if (typeof chat === 'string' && chat.trim() !== '') {
        parts.push(`今天早些时候：\n${chat.trim()}`)
      }
    }

    // 心里话（2026-11-21 / 0.10.2）：只读她写的按月文件，不调模型。
    // 空 / 关闭时返回空串，不占位。
    const selfSection = renderSelfSection(cfg, now)
    if (selfSection !== '') parts.push(selfSection)

    if (parts.length === 0) return ''
    const out = `\n\n最近想起来的：\n${parts.join('\n\n')}`
    if (out.length <= maxChars) return out
    // 按行从尾部裁剪，尽量不留半句话；只有单行本身超预算时才硬截。
    const lines = out.split('\n')
    while (lines.length > 1 && lines.join('\n').length > maxChars) lines.pop()
    const clipped = lines.join('\n')
    return clipped.length > maxChars ? `${clipped.slice(0, Math.max(0, maxChars - 1))}…` : clipped
  } catch (error) {
    note('memory', `注入「最近」失败：${error instanceof Error ? error.message : error}`)
    return ''
  }
}


/**
 * 今天流水 / 心里话的廉价指纹（2026-12-16 整改 P4）。
 * 只在「距上次注入 ≥ gap 分钟」时才拿它判断内容有没有变。
 */
export function recentFingerprint(cfg, now = Date.now()) {
  const today = todayKey(now)
  const month = today.slice(0, 7)
  return [
    fileSignature(diaryJsonlPath(today), diarySelfMonthPath(month)),
    String(cfg?.memoryRecentChatChars ?? ''),
    String(cfg?.ownerName ?? ''),
    String(cfg?.selfEnabled ?? ''),
    String(cfg?.selfInjectDays ?? ''),
    String(cfg?.selfInjectChars ?? ''),
    String(cfg?.memoryRecentInjectMaxChars ?? '')
  ].join('|')
}


/**
 * 这一轮要不要注入「最近」（2026-12-16 整改 P4）。
 * 条件：会话首轮；或距上次注入 ≥ gap 分钟且流水指纹变了。
 * gapMinutes=0 = 恢复旧行为（只在首轮注入）。
 */
export function shouldInjectRecent(agent, { now = Date.now(), gapMinutes = 30, fingerprint = '', firstTurn } = {}) {
  const first = firstTurn === undefined ? isFirstTurnOfSession(agent) : firstTurn
  if (first) return true
  const id = String(agent?.session?.header?.id ?? '')
  if (id === '') return true
  const gap = Math.max(0, Number(gapMinutes) || 0)
  if (gap <= 0) return false
  const last = recentInjectBySession.get(id)
  // 没有上次注入记录（例如进程重启后接着旧会话）：宁可这轮不补，也不重复注入。
  if (last === undefined) return false
  if (now - Number(last.at || 0) < gap * 60_000) return false
  return last.fingerprint !== String(fingerprint)
}


/** 记录这次「最近」注入的时间与指纹（只在真的注入了非空内容后调用）。 */
export function markRecentInjected(agent, { now = Date.now(), fingerprint = '' } = {}) {
  const id = String(agent?.session?.header?.id ?? '')
  if (id === '') return
  recentInjectBySession.delete(id)
  recentInjectBySession.set(id, { at: now, fingerprint: String(fingerprint) })
  if (recentInjectBySession.size > STICKY_MAX_SESSIONS) {
    const oldest = recentInjectBySession.keys().next().value
    if (oldest !== undefined && oldest !== id) recentInjectBySession.delete(oldest)
  }
}



/**
 * 每轮算一次心情档位（计数器语义见 tone.js），该发的时候在当前消息后追加一条。
 *
 * 只在 `soul:memory` 的 text() 里调用，那是每轮必经之路。
 */
export function registerToneForTurn(agent, llm) {
  const cfg = loadConfig()
  if (cfg.enabled === false || cfg.moodEnabled === false) return
  if (agent === null || agent === undefined) return
  if (isSubagentSession(agent)) return

  const session = agent.session
  const id = String(session?.header?.id ?? '')
  if (id === '') return

  // 心情状态按 cwd 读（跟主注入同源），档位是纯查表，很便宜
  const cwd = session?.header?.cwd ?? ''
  let state = null
  try {
    state = moodState(cwd)
  } catch (error) {
    // 2026-11-04：原来是裸 `catch { return }`。正因为什么都不留，
    // 「moodState 没导入」这个错误整整藏了一个多月 —— 每轮都抛 ReferenceError，
    // 每轮都被这里吞掉，三个语气配置项全是摆设而日志一片干净。
    // 静默兜底和静默失效只差一行日志，这行必须有。
    note('mood', `读心情失败，这轮不注入语气：${error instanceof Error ? error.message : error}`)
    return
  }
  const level = toneLevelOf(state, cfg)
  if (level === 'low' || level === 'high') {
    // 只有真要挂的时候才检查 —— 中档本来就不投，不必扫事件。
    // 空轮不投，而且**不计入节流计数**（takeTone 根本不会被调用），
    // 否则「定时任务撞了几次空轮」会把本该隔 3 轮的语气提前触发。
    if (hasHumanInputThisTurn(agent) === false) return
  }
  const { emit, text } = takeTone(id, level, cfg)
  if (emit === false || text === '') return

  // 投一条 user 消息（不是 assistant）—— 它是「当时的心情」，属于对话的一部分。
  //
  // ── 字段名是 role，不是 type（2026-11-04 三次修，这次是线上事故）──
  // 宿主序列化发给模型的 messages 时要求 `role` 字段。我前两版写的是
  // `type: 'user'` —— 那是**事件**（session.append）的字段名，消息体用的是 role。
  // 后果不是静默失败，而是整轮对话直接 500：
  //   Failed to deserialize the JSON body: messages[202]: missing field `role`
  // 而且这条坏消息已经进了会话历史，之后每一轮都会带着它一起失败。
  //
  // 教训：拼消息体不要靠猜。优先走 llm.createUserMessage（宿主自己补全字段），
  // 兜底手拼时字段名照抄 dsh-onebot-channel/deliver.js:80 ——
  // 那是唯一一处已经被线上验证过的写法。
  try {
    const inbox = agent.inbox
    if (inbox === null || inbox === undefined || typeof inbox.append !== 'function') return
    const blocks = [{ type: 'text', text }]
    let message
    if (llm !== null && llm !== undefined && typeof llm.createUserMessage === 'function') {
      message = llm.createUserMessage({ content: blocks, source: { kind: 'soul-tone' } })
      if (message !== null && typeof message === 'object' && typeof message.id !== 'string') {
        message = { ...message, id: randomUUID() }
      }
    } else {
      message = {
        id: randomUUID(),
        role: 'user',
        content: blocks,
        source: { kind: 'soul-tone', plugin: 'dsh-agent-soul' }
      }
    }
    inbox.append('next-step', message)
    // 2026-11-10 R18-C：动态证据 —— 语气**真的进了她的收件箱**（不是「开关开着」）
    mark('moodTone', `挂了「${text.slice(0, 12)}」`)
    note('mood', `语气注入：${level}`)
  } catch (error) {
    note('mood', `语气注入失败：${error instanceof Error ? error.message : error}`)
  }
}
