/**
 * 宿主装配 · segment-anchor.js（2026-12-25）
 *
 * 轻量人格锚点（soul:anchor）：长聊衰减、上下文压缩、客服腔漏出时，用一小段
 * 「第一人称内心默念」把口吻拉回人设，而不是重发整份人格卡。
 *
 * ── 为什么走 systemPrompt.context，而不用 agent/pre-step 改 user 消息 ──
 *   查过 DSH 源码（agent-loop/src/agent.ts）：decision.messages 里非 runtime-context
 *   的消息会被 `session.append('user/message')` **永久写进历史**。用 pre-step 插锚点会
 *   在历史里越攒越多，还要额外防它污染日记与记忆提炼。
 *   而 DSH 原生 context 段（RuntimeContextProjection）本身就会被包成一条 user 角色的
 *   上下文快照、追加在最新用户消息**后面**（离生成位置很近），且内容变化时由宿主负责
 *   替换旧快照。我们只提供一段 context，不碰宿主消息落库，最抗宿主升级。
 *
 * ── order 300 的含义 ──
 *   context 按 order 升序拼进同一条 `<system-reminder>` 快照，order 越大越靠后。
 *   现有段在 230~275，300 排在快照正文最末尾。
 *
 * ── 触发规则（信号优先，节拍兜底，防轰炸） ──
 *   ① compaction/end 事件后第一次装配必注入（摘要腔最容易把口吻带跑）；
 *   ② 上一轮 assistant 回复命中禁用短语（且连续触发未达 2 次上限）；
 *   ③ 自上次注入以来真人轮数 ≥ anchorTurnInterval（默认 12）或新增字符 ≥ anchorCharInterval（默认 12000）。
 *   首轮不注入（首轮已经有完整人格卡和日记段）。
 *
 * ── 同轮一致性 ──
 *   不用 memoPerStep（它按最后一条 assistant seq 分轮，同一轮工具多步会换 key）。
 *   这里按「最后一条真人 user/message 的 seq」缓存结果，保证同一轮所有 step 返回逐字节一致。
 */
import { note } from '../../env.js'
import { loadConfig } from '../../store.js'
import { isHumanEvent, messageContentOf, textOfContent } from '../../event-text.js'
import { trimMap } from '../../core/lru.js'

/** 第一人称内心默念（约 100 字），不含 XML 标签、不含权限授予、不绑定具体名字。 */
export const DEFAULT_ANCHOR_TEXT =
  '（我在心里轻轻提醒自己：别忘了自己是谁、对面是谁，说话照平常的样子来，' +
  '用惯常的称呼和自己的口癖，自然带点亲近，别端着。有话直说，不绕弯，' +
  '不说“作为 AI”“很高兴为您服务”“还有什么可以帮您”那些客套词，也不用为小事反复道歉。）'

/**
 * 客服腔 / 身份声明漏出的轻量正则（当触发信号用，不拦截也不改写输出）。
 * 注意它只跑在 assistant 消息正文上，不碰工具调用参数，避免误伤代码或文档内容。
 */
export const BANNED_PHRASE_RE =
  /作为(?:一个)?(?:AI|人工智能|语言模型)|很高兴为您服务|还有什么可以帮您|希望这对您有帮助|非常抱歉给您带来不便/i

const MAX_TRACKED_SESSIONS = 200
const MAX_COMPACTION_PENDING = 200

/** sessionId → 锚点计数与游标状态 */
const anchorStateBySession = new Map()
/** 刚完成 compaction 的 sessionId 集合（下一轮消费） */
const compactionPending = new Set()

function markCompacted(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  compactionPending.add(sessionId)
  while (compactionPending.size > MAX_COMPACTION_PENDING) {
    const oldest = compactionPending.values().next().value
    compactionPending.delete(oldest)
  }
}

/** 渲染锚点文本（配置 anchorPrompt 非空时优先用自定义文案）。 */
export function renderAnchorText(cfg = {}) {
  const custom = typeof cfg.anchorPrompt === 'string' ? cfg.anchorPrompt.trim() : ''
  return custom !== '' ? custom : DEFAULT_ANCHOR_TEXT
}

function clampInt(raw, min, max, fallback) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function newState() {
  return {
    cursor: -1,
    initialized: false,
    turns: 0,
    chars: 0,
    lastHumanSeq: -1,
    cachedHumanSeq: -1,
    lastAnchorTurns: 0,
    lastAnchorChars: 0,
    sawDrift: false,
    driftStreak: 0,
    cachedValue: ''
  }
}

/** 把 (state.cursor, maxSeq] 区间内的事件增量累进状态。返回区间末尾 seq。 */
function scanDelta(state, session, seq) {
  let events = []
  try {
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents(Math.max(0, state.cursor + 1), seq + 1) || []
    } else if (Array.isArray(session.events)) {
      events = session.events.filter((event) => Number(event?.seq ?? 0) > state.cursor)
    }
  } catch {
    return state.cursor
  }
  if (!Array.isArray(events)) return state.cursor

  let maxSeq = state.cursor
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (!event) continue
    const type = event?.type ?? event?.kind
    const evSeq = Number(event.seq)
    const pos = Number.isFinite(evSeq) ? evSeq : maxSeq + 1
    if (pos > maxSeq) maxSeq = pos

    if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
      state.chars += textOfContent(messageContentOf(event)).length
    }
    if (type === 'user/message' && isHumanEvent(event)) {
      state.turns += 1
      state.lastHumanSeq = pos
    } else if (type === 'assistant/message') {
      if (BANNED_PHRASE_RE.test(textOfContent(messageContentOf(event)))) {
        state.sawDrift = true
      }
    }
  }
  state.cursor = Math.max(state.cursor, Math.min(maxSeq, seq))
  return state.cursor
}

/**
 * 单次装配的锚点判定（已按「最后一条真人消息 seq」做同轮缓存）。
 */
export function computeAnchorForAgent(agent, cfg = loadConfig()) {
  if (cfg.enabled === false || cfg.anchorEnabled === false) return ''
  const session = agent?.session
  if (session === undefined || session === null) return ''
  const sid = String(session.header?.id ?? '')
  if (sid === '') return ''
  const seq = Number(session.seq)
  if (!Number.isFinite(seq)) return ''
  if (typeof session.snapshotEvents !== 'function' && !Array.isArray(session.events)) return ''

  let state = anchorStateBySession.get(sid)
  const isNew = state === undefined
  if (isNew) {
    state = newState()
    trimMap(anchorStateBySession, MAX_TRACKED_SESSIONS)
    anchorStateBySession.set(sid, state)
  }

  scanDelta(state, session, seq)
  const compactHit = compactionPending.has(sid)

  // 冷启动第一次见到该会话：把已有历史当基准，不当成「新发生的聊天」立刻触发。
  if (!state.initialized) {
    state.initialized = true
    state.lastAnchorTurns = state.turns
    state.lastAnchorChars = state.chars
    state.cachedValue = ''
    if (!compactHit) return ''
  }

  // 同一轮（没有新真人发言）且没有 compaction：直接复用缓存结果，保证多 step 逐字节一致。
  if (!compactHit && state.lastHumanSeq !== -1 && state.cachedHumanSeq === state.lastHumanSeq) {
    return state.cachedValue
  }
  state.cachedHumanSeq = state.lastHumanSeq

  const turnInterval = clampInt(cfg.anchorTurnInterval, 3, 100, 12)
  const charInterval = clampInt(cfg.anchorCharInterval, 2000, 200000, 12000)

  let trigger = false
  let resetStreak = false
  if (compactHit) {
    compactionPending.delete(sid)
    trigger = true
    resetStreak = true
  } else if (state.sawDrift && state.driftStreak < 2) {
    trigger = true
    state.driftStreak += 1
  } else if (
    state.turns > 1 &&
    (state.turns - state.lastAnchorTurns >= turnInterval ||
      state.chars - state.lastAnchorChars >= charInterval)
  ) {
    trigger = true
    resetStreak = true
  }

  if (trigger) {
    state.lastAnchorTurns = state.turns
    state.lastAnchorChars = state.chars
    state.sawDrift = false
    if (resetStreak) state.driftStreak = 0
    state.cachedValue = renderAnchorText(cfg)
  } else {
    state.cachedValue = ''
  }
  return state.cachedValue
}

export function registerAnchorSegment(ctx, systemPrompt, llm, config) {
  void llm
  void config
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('session/event', (session, event) => {
        if (event?.type !== 'compaction/end') return
        markCompacted(session?.header?.id)
      })
    } catch (error) {
      note('apply', `compaction 监听注册失败（不影响节拍锚点）：${error instanceof Error ? error.message : error}`)
    }
  }

  ctx.effect(() => {
    try {
      return systemPrompt.context({
        name: 'soul:anchor',
        order: 300,
        text: (context) => computeAnchorForAgent(context?.agent)
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('already registered')) return () => {}
      note('apply', `soul:anchor 注册失败：${error instanceof Error ? error.message : error}`)
      return () => {}
    }
  }, 'dsh-agent-soul: anchor context')
}

/** 测试用：清空模块级锚点状态。 */
export function __resetAnchorForTest() {
  anchorStateBySession.clear()
  compactionPending.clear()
}
