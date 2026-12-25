/**
 * 宿主装配 · clean-host-prompt.js
 *
 * 去掉 DSH 内置提示词里「你是 AI / 编程助手 / 进度播报」这类时刻提醒模型
 * 「自己是个机器」的出戏文案，让人格段成为唯一身份来源。
 *
 * 为什么走 `system-prompt/assemble` waterfall 而不是逐个注册同名空 section：
 *   · waterfall 在全局层与 agent 作用域层合并之后运行，能压住 preset 在
 *     agent scope 注册的同名段；
 *   · 一次同时处理 sections 与 contexts；
 *   · 不动工具 guidance（tool:* 的操作规则与「你是 AI」无关，清掉会让工具退化）。
 *
 * 已知边界：preset 声明 `complete: true` 时，DSH 会在 waterfall 之后恢复
 * 那一段完整系统提示，本钩子对它无效；此时应改用配置层或换 preset。
 */
import { note } from '../../env.js'
import { isSoulSessionContext } from '../session-gate.js'

/** 按段名直接清空的宿主自带身份/播报段。 */
export const HOST_CLEAR_SECTIONS = Object.freeze([
  'harness:identity',
  'deployment:persona-prefix',
  'deployment:persona-suffix',
  'behavior:progress-updates'
])

/** 兜底匹配：万一某个 preset 换了段名又塞了同样的话。 */
export const HOST_IDENTITY_PATTERNS = Object.freeze([
  /You are an AI agent powered by DeepSeek Harness\.?/i,
  /You are a coding agent powered by [^.\n]*model\.?/i,
  /Send the user a 1[–-]2 sentence update before starting/i
])

function hitsIdentity(text) {
  const s = String(text ?? '')
  return HOST_IDENTITY_PATTERNS.some((re) => re.test(s))
}

/**
 * 清洗一次装配结果，返回被清空的段名清单。
 * 空文本会撤回已提交的对应指令，因此老会话也不会残留旧身份句。
 */
export function cleanAssembly(assembly) {
  const cleared = []
  if (assembly === null || typeof assembly !== 'object') return cleared
  for (const section of Array.isArray(assembly.sections) ? assembly.sections : []) {
    if (section === null || typeof section !== 'object') continue
    if (HOST_CLEAR_SECTIONS.includes(section.name) || hitsIdentity(section.text)) {
      if (String(section.text ?? '') !== '') cleared.push(section.name)
      section.text = ''
      section.interpolate = false
    }
  }
  for (const entry of Array.isArray(assembly.contexts) ? assembly.contexts : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (hitsIdentity(entry.text)) {
      if (String(entry.text ?? '') !== '') cleared.push(entry.name)
      entry.text = ''
      entry.interpolate = false
    }
  }
  return cleared
}

let lastCleared = null

/** 在装配 waterfall 末尾挂清洗；与 recordAssembly 证词共存（证词在最外层）。 */
export function registerHostPromptCleanup(ctx) {
  if (typeof ctx.on !== 'function') return
  try {
    ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const result = await next()
      try {
        if (isSoulSessionContext(context)) {
          const cleared = cleanAssembly(result)
          const key = cleared.join('、')
          // 只在清除集合变化时打一行，避免每轮刷日志。
          if (key !== '' && key !== lastCleared) note('clean', `已清除宿主出戏文案：${key}`)
          lastCleared = key
        }
      } catch (error) {
        note('clean', `清洗失败：${error instanceof Error ? error.message : error}`)
      }
      return result
    })
  } catch (error) {
    note('clean', `装配清洗注册失败：${error instanceof Error ? error.message : error}`)
  }
}

/** 测试用：重置日志去重状态。 */
export function __resetCleanForTest() {
  lastCleared = null
}
