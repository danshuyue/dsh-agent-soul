/**
 * prompt-guard.js —— 提示词出入口的模板降级（2026-12-25 起）。
 *
 * 数据边界（<untrusted_data nonce=…> 包裹 + DATA_BOUNDARY_POLICY 声明）已整体移除：
 * 记忆、笔记、日记、心里话统一按「她自己的经历」直接注入，人格按「她是谁」直接注入。
 * 本文件保留导出形状以维持契约，wrapUntrusted 现在是直通函数，
 * neutralizeUntrusted 只清控制字符与零宽字符、不再改写正文里的标签。
 *
 * 仍然保留的核心防线是 defuseTemplate + hardenSystemPrompt：
 * DSH 把 {{名字}} 当模板变量严格展开，用户正文里出现 {{user}} 会抛
 * unknown prompt variable 并打死整轮，所以所有段落出门前统一降级成 {xxx}。
 */

import { randomBytes } from 'node:crypto'

/**
 * 零宽字符（ZWSP/ZWNJ/ZWJ/WORD JOINER/BOM）。
 * 这类字符在正常记忆/日记里没有存在价值，直接清掉免得干扰模型分词。
 */
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g
/** 控制字符（不含 \t \n \r），日志与提示里都不该出现。 */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0080-\u009F\u2028\u2029]/g

/** 历史导出名，保留占位；已不再产生边界标签。 */
export const BOUNDARY_TAG = 'untrusted_data'

/** 历史导出名，保留占位。 */
export function randomNonceForTest() {
  return randomBytes(6).toString('hex')
}

/**
 * 只清理控制字符与零宽字符，正文原样保留。
 * @param {unknown} text
 * @param {string} [_nonce] 兼容旧签名，已不再使用
 */
export function neutralizeUntrusted(text, _nonce = '') {
  void _nonce
  return String(text ?? '').replace(CONTROL, '').replace(ZERO_WIDTH, '')
}

/**
 * 把 `{{xxx}}` 降级成 `{xxx}`。
 *
 * 为什么：DSH 的提示词装配器把 `{{名字}}` 当模板变量展开，未注册的名字直接抛
 * `unknown prompt variable "user" in context "soul:memory"` —— **整轮失败**，
 * 而报错只指到段落名，指不到数据来源。
 *
 * 2026-11-21 从 persona.js 搬到这里：原来只有人格段用了它，笔记 / 记忆 / 目的
 * 都没护住，于是任何一段数据里出现 `{{user}}`（中文角色扮演圈很常见）就会打死
 * 整个回合。现在它是「所有段落出入口」的公共防线（见 hardenSystemPrompt）。
 */
export function defuseTemplate(text) {
  // 2026-11-06 审计 P2-5：单次替换不够。
  // `{{{x}}}` 替换一次变成 `{{x}}` —— 仍然是双花括号，正是要防的那个东西。
  // 改成反复替换到不动点（最多 8 轮，防病态输入）。
  let out = String(text ?? '')
  for (let i = 0; i < 8; i += 1) {
    const next = out.replace(/\{\{([^{}]{1,64})\}\}/g, '{$1}')
    if (next === out) break
    out = next
  }
  return out
}

/**
 * 给宿主的 systemPrompt 服务套一层「出入口降级」（2026-12-14 / 0.10.7）。
 *
 * 为什么不在每个段里各写一遍：段有 6 个，以后还会加；漏一个就是一个「整轮失败」的
 * 入口，而且只在特定用户数据下才触发 —— 这种漏最难被发现。所以卡在**唯一**的
 * 注册口：所有段文本出门前都过一遍 defuseTemplate。
 *
 * 用 `Object.create(raw)` 而不是展开拷贝：其它方法/字段照旧能走原型链找到，
 * 不会因为包装而丢功能。
 *
 * @param {{context: Function, section?: Function}} raw 宿主给的 systemPrompt 服务
 * @returns 包装后的服务（形状不变）
 */
export function hardenSystemPrompt(raw) {
  if (raw === null || raw === undefined) return raw
  const hasContext = typeof raw.context === 'function'
  const hasSection = typeof raw.section === 'function'
  if (!hasContext && !hasSection) return raw
  const proxy = Object.create(raw)
  const hardenDefinition = (definition, register) => {
    if (definition === null || typeof definition !== 'object') return register(definition)
    const original = definition.text
    return register({
      ...definition,
      text: (context) => defuseTemplate(typeof original === 'function' ? original(context) : original)
    })
  }
  if (hasContext) {
    proxy.context = (definition) => hardenDefinition(definition, (def) => raw.context(def))
  }
  if (hasSection) {
    // 2026-12-16 整改 P2：人格等静态段落改走 section() 进 system prompt。
    // 段落正文同样过降级，并强制 interpolate:false —— soul 的段落全是人格/数据，
    // 不应让宿主把里面的 `{{名字}}` 当模板变量求值（0.10.7 的线上事故就是这个）。
    proxy.section = (definition) => hardenDefinition(definition, (def) => raw.section({
      ...def,
      interpolate: false
    }))
  }
  return proxy
}

/**
 * 历史导出名：数据边界已移除，直通返回正文。
 * @param {string} [_label] 兼容旧签名，已不再使用
 */
export function wrapUntrusted(_label, text) {
  void _label
  return neutralizeUntrusted(text)
}

/** 历史导出名：人格前置声明已移除，保留空串。 */
export const PERSONA_GUARD = ''

/** 历史导出名：数据边界声明已移除，保留空串。 */
export const DATA_BOUNDARY_POLICY = ''
