/**
 * host/session-gate.js —— soul 工具与提示词可按会话限定（配置项 gateSessionId）。
 *
 * 2026-12-16 / 2026-12-25 门控口径：
 *   · 提示词（gateSoulSystemPrompt / isSoulSessionContext）：gateSessionId 为空时全员放行；
 *     非空时只有 gateSessionId 会话看到提示词。全量流水采集已改到 entry.js 的全局
 *     session/event 监听，不再依赖提示词段执行，因此非 QQ 会话的对话流水照样进日记素材。
 *   · 工具（installSoulToolGate）按角色区分：gateSessionId 给全部 4 个 soul 工具；
 *     excerptSessionId（日志/摘录总结会话）放行 soul_diary + soul_memory（收摘录用，
 *     并能在复盘时给各工作区补记/清理记忆）；其余会话隐藏全部 soul 工具。
 *
 * 提示词是每次装配时检查配置（改设置后下一回合就生效）；工具限制是挂在每个
 * agent 上的，配置变化后由 API 保存路径调用 refreshSoulToolGate() 重新核对/刷新。
 */
import { note as defaultNote, serviceOf } from '../env.js'
import { loadConfig } from '../store.js'

export const SOUL_TOOL_NAMES = Object.freeze([
  'soul_memory',
  'soul_goal',
  'soul_note',
  'soul_diary'
])

function configuredSessionIds() {
  const id = String(loadConfig().gateSessionId ?? '').trim()
  return id === '' ? new Set() : new Set([id])
}
function toAllowedSet(allowed) {
  if (allowed === undefined || allowed === null) return configuredSessionIds()
  if (allowed instanceof Set) return allowed
  const out = new Set()
  for (const id of Array.isArray(allowed) ? allowed : [allowed]) {
    const text = String(id ?? '').trim()
    if (text !== '') out.add(text)
  }
  return out
}

function sessionIdOf(source) {
  if (typeof source === 'string') return source
  return String(
    source?.agent?.session?.header?.id
    ?? source?.session?.header?.id
    ?? source?.agent?.id
    ?? source?.session?.id
    ?? source?.header?.id
    ?? source?.id
    ?? ''
  )
}

/**
 * 是否允许这个上下文看到 soul 内容。
 * - 没有配置 gateSessionId（或 allowed 为空）→ 全部放行（开源默认行为）；
 * - 没有 session id 的装配上下文（设置页预览/测试空 context）→ 放行，不误伤；
 * - 配置了 → 只允许列出的会话 id。
 */
export function isSoulSessionContext(context, allowed) {
  const ids = toAllowedSet(allowed)
  if (ids.size === 0) return true
  const id = sessionIdOf(context)
  if (id === '') return true
  return ids.has(id)
}

function gateText(text, allowed) {
  return (context) => {
    if (!isSoulSessionContext(context, allowed)) return ''
    if (typeof text === 'function') return text(context)
    return text === undefined || text === null ? '' : String(text)
  }
}

/**
 * 包住 systemPrompt 注册口，让所有 soul 段落按会话返回空串。
 * 不改变方法的其它形状；section 不存在时不伪造 section（人格段会走 context 回退）。
 */
export function gateSoulSystemPrompt(systemPromptRaw, allowed) {
  if (systemPromptRaw === null || systemPromptRaw === undefined) return systemPromptRaw
  const proxy = Object.create(systemPromptRaw)
  if (typeof systemPromptRaw.context === 'function') {
    proxy.context = (definition) => {
      if (definition === null || typeof definition !== 'object') return systemPromptRaw.context(definition)
      return systemPromptRaw.context({ ...definition, text: gateText(definition.text, allowed) })
    }
  }
  if (typeof systemPromptRaw.section === 'function') {
    proxy.section = (definition) => {
      if (definition === null || typeof definition !== 'object') return systemPromptRaw.section(definition)
      return systemPromptRaw.section({ ...definition, text: gateText(definition.text, allowed) })
    }
  }
  return proxy
}

/**
 * 按角色计算某个会话要 deny 的 soul 工具列表（纯函数）。
 * - gateSessionId 为空（或显式 allowedSessionIds 为空集合）→ 全员不限制（开源默认）；
 * - gateSessionId 对应会话（QQ 主会话）→ 不限制，四个工具全给；
 * - excerptSessionId 对应会话（日志/摘录总结会话）→ 只放行 soul_diary 和 soul_memory
 *   （deny soul_goal / soul_note：它可以给各工作区补记/清理记忆、写摘录，但不替主人定目标或写笔记）；
 * - 其余会话 → deny 全部四个 soul 工具。
 */
export function soulToolDenyList(sessionId, { gateSessionId = '', excerptSessionId = '' } = {}) {
  const gate = String(gateSessionId ?? '').trim()
  if (gate === '') return []
  const id = String(sessionId ?? '').trim()
  if (id === gate) return []
  const excerpt = String(excerptSessionId ?? '').trim()
  if (excerpt !== '' && id === excerpt) {
    return SOUL_TOOL_NAMES.filter((name) => name === 'soul_goal' || name === 'soul_note')
  }
  return [...SOUL_TOOL_NAMES]
}

let activeGate = null

/**
 * 给非指定会话挂上隐藏 soul 工具的限制，并处理已经存活的 agent 与之后创建/恢复的 agent。
 * 配置 `gateSessionId` 为空时不做限制（保持开源默认行为）。
 * 角色配置变化后 refreshSoulToolGate() 会先释放旧限制再按新 deny 列表挂载。
 * @returns {() => void} 卸载时调用的清理函数
 */
export function installSoulToolGate(ctx, options = {}) {
  const note = options.note ?? defaultNote
  const explicitAllowed = Object.prototype.hasOwnProperty.call(options, 'allowedSessionIds')
    ? options.allowedSessionIds
    : undefined
  const explicitExcerpt = Object.prototype.hasOwnProperty.call(options, 'excerptSessionId')
    ? options.excerptSessionId
    : undefined
  const states = new WeakMap() // agent -> { key, off }
  const offs = new Set()
  let disposed = false

  const denyFor = (agent) => {
    const id = String(agent?.session?.header?.id ?? agent?.id ?? '')
    if (explicitAllowed !== undefined) {
      const ids = toAllowedSet(explicitAllowed)
      return ids.size > 0 && !ids.has(id) ? [...SOUL_TOOL_NAMES] : []
    }
    const cfg = loadConfig()
    return soulToolDenyList(id, {
      gateSessionId: cfg.gateSessionId,
      excerptSessionId: explicitExcerpt !== undefined ? explicitExcerpt : cfg.excerptSessionId
    })
  }

  const release = (agent) => {
    const entry = states.get(agent)
    if (entry === undefined) return
    states.delete(agent)
    if (typeof entry.off === 'function') {
      offs.delete(entry.off)
      try { entry.off() } catch { /* agent 已销毁 */ }
    }
  }

  const gate = (agent) => {
    if (disposed || !agent) return
    const id = String(agent?.session?.header?.id ?? agent?.id ?? '')
    const deny = denyFor(agent)
    const key = deny.join('\n')
    const prev = states.get(agent)
    if (prev !== undefined && prev.key === key) return
    if (prev !== undefined) release(agent)
    if (deny.length === 0) return
    const tools = agent.ctx?.tools
    if (!tools || typeof tools.restrict !== 'function') {
      note('tool-gate', `session=${id || '(no id)'} 没有 tools.restrict，soul 工具未隐藏`)
      return
    }
    try {
      const restricted = () => tools.restrict({ deny })
      const off = typeof agent.ctx.effect === 'function'
        ? agent.ctx.effect(restricted, 'dsh-agent-soul: hide soul tools')
        : restricted()
      if (typeof off === 'function') {
        states.set(agent, { key, off })
        offs.add(off)
      }
    } catch (error) {
      note('tool-gate', `session=${id || '(no id)'} 隐藏 soul 工具失败：${error instanceof Error ? error.message : error}`)
    }
  }

  const refresh = () => {
    if (disposed) return
    try {
      const agents = serviceOf(ctx, 'agents')
      if (agents && typeof agents.list === 'function') {
        for (const agent of agents.list()) gate(agent)
      }
    } catch (error) {
      note('tool-gate', `刷新 soul 工具门控失败：${error instanceof Error ? error.message : error}`)
    }
  }

  let offCreated = () => {}
  let offDisposed = () => {}
  try {
    refresh()
    if (typeof ctx.on === 'function') {
      offCreated = ctx.on('agent/created', ({ agent }) => gate(agent)) ?? (() => {})
      offDisposed = ctx.on('agent/disposed', ({ agent }) => release(agent)) ?? (() => {})
    }
  } catch (error) {
    note('tool-gate', `安装 soul 工具门控失败：${error instanceof Error ? error.message : error}`)
  }

  const gateHandle = { refresh }
  activeGate = gateHandle

  return () => {
    if (disposed) return
    disposed = true
    if (activeGate === gateHandle) activeGate = null
    try { offCreated?.() } catch { /* 已卸载 */ }
    try { offDisposed?.() } catch { /* 已卸载 */ }
    for (const off of offs) {
      try { off?.() } catch { /* 已卸载 */ }
    }
    offs.clear()
  }
}

/** 配置保存后刷新已有 agent 的工具限制（新增/取消限定会话立即生效）。 */
export function refreshSoulToolGate() {
  activeGate?.refresh()
}
