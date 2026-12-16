/**
 * host/session-gate.js —— soul 工具与提示词可按会话限定（配置项 gateSessionId）。
 *
 * 2026-12-16：树树要求 soul 只在指定的 QQ 对话里启用，同时这个插件是开源的，
 * 所以不能把某个人的 session id 写死在代码里：
 *   · 配置 `gateSessionId` 为空（默认）→ 保持旧行为，所有会话都能看到 soul 工具和提示词；
 *   · 配置了某个会话 id → 只有那个会话能看到；其它会话的提示词返回空串，
 *     且不执行原 text()（原函数里有 tick/采集/心情判断等副作用），工具则通过
 *     `agent.ctx.tools.restrict({ deny })` 隐藏。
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

let activeGate = null

/**
 * 给非指定会话挂上隐藏 soul 工具的限制，并处理已经存活的 agent 与之后创建/恢复的 agent。
 * 配置为空时不做限制（保持开源默认行为）。
 * @returns {() => void} 卸载时调用的清理函数
 */
export function installSoulToolGate(ctx, options = {}) {
  const note = options.note ?? defaultNote
  const explicitAllowed = Object.prototype.hasOwnProperty.call(options, 'allowedSessionIds')
    ? options.allowedSessionIds
    : undefined
  const allowed = () => (explicitAllowed === undefined ? configuredSessionIds() : toAllowedSet(explicitAllowed))
  const states = new WeakMap() // agent -> disposer
  const offs = new Set()
  let disposed = false

  const gate = (agent) => {
    if (disposed || !agent) return
    const id = String(agent?.session?.header?.id ?? agent?.id ?? '')
    const ids = allowed()
    const shouldRestrict = ids.size > 0 && !ids.has(id)
    if (!shouldRestrict) {
      const off = states.get(agent)
      if (typeof off === 'function') {
        states.delete(agent)
        offs.delete(off)
        try { off() } catch { /* agent 已销毁 */ }
      }
      return
    }
    if (states.has(agent)) return
    const tools = agent.ctx?.tools
    if (!tools || typeof tools.restrict !== 'function') {
      note('tool-gate', `session=${id || '(no id)'} 没有 tools.restrict，soul 工具未隐藏`)
      return
    }
    try {
      const restricted = () => tools.restrict({ deny: SOUL_TOOL_NAMES })
      const off = typeof agent.ctx.effect === 'function'
        ? agent.ctx.effect(restricted, 'dsh-agent-soul: hide soul tools')
        : restricted()
      if (typeof off === 'function') {
        states.set(agent, off)
        offs.add(off)
      }
    } catch (error) {
      note('tool-gate', `session=${id || '(no id)'} 隐藏 soul 工具失败：${error instanceof Error ? error.message : error}`)
    }
  }

  const release = (agent) => {
    const off = states.get(agent)
    if (typeof off !== 'function') return
    states.delete(agent)
    offs.delete(off)
    try { off() } catch { /* agent 已销毁 */ }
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
