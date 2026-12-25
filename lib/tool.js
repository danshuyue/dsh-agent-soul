/**
 * tool.js —— 给 agent 的两个工具（记忆 + 惦记的事）。
 *
 * ── 工具设计遵循的几条硬规则（来自 DSH 问题库 Q39 / Q07） ──
 *   ① `parameters` 必须是**编译好的 JSON Schema**，`required` 是数组 ——
 *      不能用 defineTool 那套 DSL，否则工具在列表里但模型永远传不对参数。
 *   ② 必须声明 `output: { schema, render }`，否则 register 直接抛 must declare output。
 *   ③ 不 import `@deepseek-ai/dsh-tools`：本地 link 安装时解析不到那个包，整块会崩。
 *   ④ 注册失败必须在 catch 里打日志 —— 被吞掉的注册失败只会表现成「她没有这个工具」。
 *   ⑤ 挂 disposer，否则热重载会 duplicate tool。
 *
 * ── 为什么只有两个工具，而且要合并 action ──
 *   工具 schema 是**每轮重发**的常驻成本（不进压缩）。一个工具一个动作，
 *   五个工具五套 schema，光定义就上千字符。合并成「两个工具 + action 枚举」，
 *   既能覆盖全部能力，又只付两份定义的钱。
 */
import { resolve } from 'node:path'
import { note, serviceOf } from './env.js'
import {
  closeGoal,
  addGoal,
  openGoals,
  GOAL_KINDS,
  NEED_LABEL
} from './purpose.js'
import { loadConfig, purposeState, savePurposeState } from './store.js'
import {
  DEFAULT_TOPIC,
  forgetMemory,
  listMemoryEntries,
  listMemoryFiles,
  memoryStatsOf,
  readMemory,
  readMemoryFile,
  updateMemoryIndex,
  writeMemoryEntry
} from './md-memory.js'
import { appendNote, deleteNote, listNotes, readNote, renameNote, writeNote } from './notes.js'
import { normalizePathKey } from './paths.js'
import { todayKey, yesterdayKey } from './diary/completion.js'
import { readConversationRows } from './diary/feed.js'
// 2026-11-04：写入成功后的「回声」—— 让同一会话下一轮能看见刚记下的这条。
import { pushEcho } from './core/echo.js'

/** 工具执行时的 cwd：优先取宿主传的上下文，退化到「最近一次注入的 cwd」。 */
let fallbackCwd = ''
export function setFallbackCwd(cwd) {
  if (typeof cwd === 'string' && cwd.trim() !== '') fallbackCwd = cwd
}

/** 设置页等场景拿兜底 cwd（注入时记下的「最近一次会话的工作目录」）。 */
export function getFallbackCwd() {
  return fallbackCwd
}

function cwdOf(context) {
  const fromContext = context?.agent?.session?.header?.cwd
    ?? context?.session?.header?.cwd
    ?? context?.cwd
  return typeof fromContext === 'string' && fromContext.trim() !== '' ? fromContext : fallbackCwd
}

/**
 * 工具执行时的 session id（2026-11-04）。
 *
 * 只跟 cwdOf 同源：从宿主传进来的 context 上取会话头，**没有全局兜底**。
 * 有些宿主（或测试里的直接调用）拿不到会话 → 返回空串 → 调用方据此不入回声。
 * 为什么宁可丢回执也不能兜底：回声里是刚写下的私事，猜一个 key 就等于把它
 * 塞进别人的提示词。
 */
function sessionIdOf(context) {
  const fromContext = context?.agent?.session?.header?.id
    ?? context?.session?.header?.id
  return typeof fromContext === 'string' && fromContext.trim() !== '' ? fromContext.trim() : ''
}

// ---------------------------------------------------------------------------
// 复盘会话跨工作区写记忆的白名单（targetCwd）
// ---------------------------------------------------------------------------

let excerptAllowedCwds = new Set()

/** 复盘投递前由 scheduler 注入允许复盘的工作区列表（绝对路径数组）。 */
export function setExcerptAllowedCwds(list) {
  const next = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const raw = String(item ?? '').trim()
    if (raw !== '') next.add(normalizePathKey(resolve(raw)))
  }
  excerptAllowedCwds = next
}

function excerptAllowedSet() {
  const out = new Set(excerptAllowedCwds)
  const now = Date.now()
  try {
    for (const key of [todayKey(now), yesterdayKey(now)]) {
      for (const row of readConversationRows(key, 0)) {
        const wd = String(row?.wd ?? '').trim()
        if (wd !== '') out.add(normalizePathKey(resolve(wd)))
      }
    }
  } catch { /* 流水读不到就只用手动注入的白名单 */ }
  return out
}

/**
 * 解析本次工具调用实际要操作的 cwd。
 * 默认当前会话工作区；跨工作区必须同时满足：
 *   ① 当前会话是配置里的摘录/日志总结会话（excerptSessionId）；
 *   ② targetCwd 在允许复盘的工作区白名单里。
 */
function resolveMemoryCwd(args, context) {
  const baseCwd = cwdOf(context)
  const rawTarget = String(args?.targetCwd ?? '').trim()
  if (rawTarget === '') return { ok: true, cwd: baseCwd }
  const target = resolve(rawTarget)
  if (baseCwd !== '' && normalizePathKey(target) === normalizePathKey(resolve(baseCwd))) {
    return { ok: true, cwd: target }
  }
  const excerptSessionId = String(loadConfig().excerptSessionId ?? '').trim()
  if (excerptSessionId === '' || sessionIdOf(context) !== excerptSessionId) {
    return { ok: false, message: '只有日志/摘录总结会话可以指定 targetCwd 读写其它工作区的记忆' }
  }
  if (!excerptAllowedSet().has(normalizePathKey(target))) {
    return { ok: false, message: `targetCwd 不在本次可复盘的工作区白名单里：${target}` }
  }
  return { ok: true, cwd: target }
}

/**
 * 注册记忆工具 `soul_memory`（markdown 文件版：write / read / forget / list）。
 * @returns {Function|undefined} disposer
 */
const MAX_READ_FULL_CHARS = 12000

/** 按行截断整篇原文：不把半句话硬塞给模型，并如实告知剩余未显示字符数。 */
function clipFullTextByLines(text, maxChars = MAX_READ_FULL_CHARS) {
  const body = String(text ?? '')
  if (body.length <= maxChars) return { text: body, truncated: false, hiddenChars: 0 }
  const lines = body.split('\n')
  const kept = []
  let used = 0
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 ? 1 : 0)
    if (kept.length > 0 && used + cost > maxChars - 120) break
    kept.push(line)
    used += cost
  }
  const shown = kept.join('\n')
  return { text: shown, truncated: true, hiddenChars: Math.max(0, body.length - shown.length) }
}

export function registerMemoryTool(ctx) {
  try {
    const tools = serviceOf(ctx, 'tools')
    if (tools === undefined || tools === null || typeof tools.register !== 'function') {
      note('tool', '宿主没有 tools 服务，记忆工具未注册')
      return undefined
    }

    const dispose = tools.register({
      name: 'soul_memory',
      description:
        `你的长期记忆，存在工作区 memory-md/ 下的主题 md 文件里（不带衰减，也不会自动变模糊）。默认操作当前工作区（默认主题「${DEFAULT_TOPIC}」）。`
        + '【五个动作】①write：往 topic 主题追加一条「- 一句话」；②read：传 topic 读该主题整篇原文（含说明段落、小标题；topic="_index" 读总索引原文），不传 topic 只传 query 时按关键词搜条目、手写段落和主题名（结果带出处）；③update_index：整体写入 _index.md 完整文本，用来维护「## 置顶常驻」小节和触发指针措辞，写后插件会自动补漏指针、清死指针（最多 150 行）；④forget：先归档再删除（可按 id、text 片段或整个 topic，整主题删除也会归档完整原文）；⑤list：列出最近条目（可按 topic 过滤），不带参数看有哪些主题文件。'
        + '【索引指针格式】在 update_index 的文本里用列表链接行写触发指针，例如 `- [口味偏好](口味偏好.md) — 聊到点餐/外卖/聚餐时翻`（插件只认这种格式或 `- 口味偏好.md` 列表行来清死指针与补漏；置顶常驻区写在「## 置顶常驻」小节下，不会被覆盖）。'
        + '【看索引→读全文闭环】注入提示里看到某篇主题相关时，优先用 read + topic 把整篇读出来核对，不要只靠关键词猜。'
        + '【什么时候记】该记：①对方明确说「记住…」；②跨场景稳定成立的偏好、习惯、目标、雷点、关系与约定；③有证据支撑、以后还能复用的经验或教训。'
        + '不该记：临时任务进度、带日期的一次性状态快照、对话原文转录、密码/密钥/验证码、没有证据的猜测；代码仓库里能直接查到的实现细节和代码任务过程也不要记。'
        + '【怎么更新】对方当场纠正你的话 > 旧规则 > 旧记忆。同一件事变了，先 forget 旧那条再 write 新的，不要留两条互相打架的。'
        + '【主题与划界】topic 用简短中文主题名（如「口味偏好」「作息习惯」），不带斜杠、不以 _ 开头。'
        + '一句话说得完的进这里；要分段落的第一人称长文、观察与随笔写进 soul_note 笔记。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['write', 'read', 'forget', 'list', 'update_index'],
            description: 'write 记一条；read 读全文(topic)或按关键词(query)回想；update_index 整体更新 _index.md（置顶区/指针措辞）；forget 先归档再忘掉；list 看最近记了什么'
          },
          topic: { type: 'string', description: 'write 时的主题名（中文短词，默认「日常」）；read 传 topic 读整篇原文（传 "_index" 读总索引）；list/forget 按 topic 过滤或整主题先归档再删' },
          text: { type: 'string', description: 'write 时的正文（一句话说清事实/偏好/约定）；update_index 时传完整的 _index.md markdown 文本；forget 时可传 text 片段定位要删的条目' },
          query: { type: 'string', description: 'read 且未传 topic 时的检索关键词，两三个词就够（主题名和手写段落也能搜到）' },
          id: { type: 'string', description: 'forget 时的记忆 id（read 或 list 会返回）' },
          targetCwd: { type: 'string', description: '可选；仅日志/摘录总结会话复盘时可用，指定要补记/清理/读哪个已登记工作区的记忆目录' }
        },
        required: ['action']
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            text: { type: 'string' },
            items: { type: 'array', items: { type: 'object' } }
          }
        },
        render: (args, value) => {
          if (value?.ok === false) return [{ type: 'text', text: `没成功：${value?.message ?? '未知原因'}` }]
          if (typeof value?.text === 'string' && value.text !== '') {
            return [{ type: 'text', text: `${value?.message ?? ''}\n${value.text}`.trim() }]
          }
          const items = Array.isArray(value?.items) ? value.items : []
          if (items.length === 0) return [{ type: 'text', text: value?.message ?? '好了。' }]
          const lines = items.map((item) => `[${item.id}] ${item.text}`)
          return [{ type: 'text', text: `${value?.message ?? ''}\n${lines.join('\n')}`.trim() }]
        }
      },
      execute: async (args, context) => {
        const action = String(args?.action ?? '').trim()
        const target = resolveMemoryCwd(args, context)
        if (!target.ok) return { ok: false, message: target.message }
        const cwd = target.cwd

        if (action === 'write') {
          const text = String(args?.text ?? '').trim()
          if (text === '') return { ok: false, message: 'text 不能为空' }
          const result = writeMemoryEntry({ cwd, topic: args?.topic, text })
          if (result.ok !== true) return { ok: false, message: result.reason ?? '写入失败' }
          const sessionId = sessionIdOf(context)
          if (sessionId !== '') pushEcho(sessionId, String(result.text ?? text))
          return {
            ok: true,
            message: result.deduped === true
              ? `这条已经在《${result.slug}》里记着了：`
              : `记住了（写进 ${result.slug}.md）：`,
            items: [{ id: result.id, text: result.text }]
          }
        }

        if (action === 'read') {
          const topicArg = String(args?.topic ?? '').trim()
          if (topicArg !== '') {
            const full = readMemoryFile(cwd, topicArg)
            if (full.ok !== true) return { ok: false, message: full.reason ?? '读取文件失败' }
            const clipped = clipFullTextByLines(full.text)
            return {
              ok: true,
              message: clipped.truncated
                ? `《${full.name}》内容较长，先显示前面部分（后面还有约 ${clipped.hiddenChars} 字未显示，可用 read + query 搜关键词定位）：`
                : `《${full.name}》全文如下：`,
              text: clipped.text
            }
          }
          const query = String(args?.query ?? '').trim()
          if (query === '') return { ok: false, message: 'read 需要传 topic（读整篇原文）或 query（按关键词搜），也可以先用 list 看有哪些主题' }
          const found = readMemory(cwd, query, { limit: 8 })
          return {
            ok: true,
            message: found.items.length === 0 ? `关于「${query}」没想起什么（想看某篇全文可传 topic 再 read）。` : `关于「${query}」找到 ${found.items.length} 条：`,
            items: found.items.map((item) => ({
              id: item.id,
              text: `${item.text}${item.kind === 'paragraph' ? '（段落原文，全文用 read+topic 读）' : ''}（出处：${item.file}）`
            }))
          }
        }

        if (action === 'update_index') {
          const rawText = String(args?.text ?? '')
          if (rawText.trim() === '') return { ok: false, message: 'update_index 需要传 text（完整的 _index.md 内容）' }
          const updated = updateMemoryIndex(cwd, rawText)
          if (updated.ok !== true) return { ok: false, message: updated.reason ?? '索引更新失败（未写入）' }
          return {
            ok: true,
            message: `索引已更新（共 ${updated.lines} 行；插件兜底：新补 ${updated.added} 条漏登记指针、清掉 ${updated.removed} 条死指针${updated.skipped > 0 ? `，另有 ${updated.skipped} 条因超 150 行没补上` : ''}）。当前索引全文：`,
            text: updated.text
          }
        }

        if (action === 'forget') {
          const result = forgetMemory({
            cwd,
            id: args?.id,
            text: args?.text,
            topic: args?.topic
          })
          if (result.ok !== true) {
            return { ok: false, message: result.reason ?? '删除失败（未删除任何内容）' }
          }
          note('tool', `记忆 forget：${result.message}`)
          return { ok: true, message: result.message }
        }

        if (action === 'list') {
          const topic = String(args?.topic ?? '').trim()
          const items = listMemoryEntries(cwd, { topic, limit: 30 })
            .map((entry) => ({ id: entry.id, text: `${entry.text}（出处：${entry.file}）` }))
          if (items.length === 0 && topic === '') {
            const files = listMemoryFiles(cwd)
            const stats = memoryStatsOf(cwd)
            return {
              ok: true,
              message: files.length === 0
                ? '这个工作区还没记下什么记忆。'
                : `共 ${stats.topics} 个主题、${stats.entries} 条记忆（文件：${files.map((f) => f.name).join('、')}）。`
            }
          }
          return {
            ok: true,
            message: items.length === 0 ? `主题「${topic}」下还没有条目。` : `最近记下的${topic !== '' ? `（${topic}）` : ''}：`,
            items
          }
        }

        return { ok: false, message: `不认识的 action：${action}（只支持 write / read / update_index / forget / list）` }
      }
    })

    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose, 'dsh-agent-soul: soul_memory tool')
    }
    note('tool', 'soul_memory 已注册')
    return dispose
  } catch (error) {
    note('tool', `soul_memory 注册失败：${error instanceof Error ? error.message : error}`)
    return undefined
  }
}

/**
 * 注册目标工具 `soul_goal` —— 「心里惦记的事」。
 *
 * 这是目的机制的入口：她自己往上加，做完了自己关掉。
 * 不加这个工具的话，目标只能靠自动从记忆里挖，她没法表达「我现在想弄这个」。
 */
export function registerGoalTool(ctx) {
  try {
    const tools = serviceOf(ctx, 'tools')
    if (tools === undefined || tools === null || typeof tools.register !== 'function') {
      note('tool', '宿主没有 tools 服务，目标工具未注册')
      return undefined
    }

    const kinds = Object.entries(GOAL_KINDS).map(([key, label]) => `${key}=${label}`).join('，')
    const dispose = tools.register({
      name: 'soul_goal',
      description:
        '你自己心里惦记的事（不是主人派的任务）。想到「这个我想弄明白」「这个答应过要做」时 add；'
        + '做完了或决定不做了用 done 关掉。这些会在之后的对话里提醒你，所以别把普通待办都塞进来。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['add', 'done', 'list'], description: 'add 记一件惦记的事；done 关掉；list 看还惦记着什么' },
          text: { type: 'string', description: 'add 时的内容。一句话，写清「想做什么」而不是「刚才聊了什么」' },
          kind: { type: 'string', enum: Object.keys(GOAL_KINDS), description: `可选；${kinds}。默认 curious` },
          id: { type: 'string', description: 'done 时的目标 id（list 会返回）' }
        },
        required: ['action']
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            items: { type: 'array', items: { type: 'object' } }
          }
        },
        render: (args, value) => {
          if (value?.ok === false) return [{ type: 'text', text: `没成功：${value?.message ?? '未知原因'}` }]
          const items = Array.isArray(value?.items) ? value.items : []
          if (items.length === 0) return [{ type: 'text', text: value?.message ?? '好了。' }]
          return [{ type: 'text', text: `${value?.message ?? ''}\n${items.map((item) => `[${item.id}] ${item.text}`).join('\n')}`.trim() }]
        }
      },
      execute: async (args) => {
        const action = String(args?.action ?? '').trim()
        const state = purposeState()

        if (action === 'add') {
          const result = addGoal(state, {
            text: String(args?.text ?? ''),
            kind: args?.kind,
            source: 'tool',
            weight: 60
          })
          if (result.ok !== true) return { ok: false, message: result.reason ?? '没加上' }
          // 2026-11-05：写盘失败不能回「记下了」。改动仍在内存缓存，可重试。
          const saved = savePurposeState(state)
          if (saved.ok !== true) return { ok: false, message: `目标写盘失败：${saved.error}（改动仍在内存）` }
          return { ok: true, message: `记下了，你会惦记着：${result.goal.text}` }
        }

        if (action === 'done') {
          const id = String(args?.id ?? '').trim()
          if (id === '') return { ok: false, message: 'id 不能为空（先 list 拿 id）' }
          if (!closeGoal(state, id)) return { ok: false, message: `没找到 id=${id} 的目标` }
          const saved = savePurposeState(state)
          if (saved.ok !== true) return { ok: false, message: `目标写盘失败：${saved.error}（改动仍在内存）` }
          return { ok: true, message: '这件事放下了。' }
        }

        if (action === 'list') {
          const open = openGoals(state, { limit: 20 })
          return {
            ok: true,
            message: open.length === 0 ? '现在心里没有特别惦记的事。' : `还惦记着 ${open.length} 件：`,
            items: open.map((goal) => ({
              id: goal.id,
              text: `${goal.text}（${GOAL_KINDS[goal.kind] ?? '想试试'}·权重 ${goal.weight}）`
            }))
          }
        }

        return { ok: false, message: `不认识的 action：${action}` }
      }
    })

    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose, 'dsh-agent-soul: soul_goal tool')
    }
    note('tool', 'soul_goal 已注册')
    return dispose
  } catch (error) {
    note('tool', `soul_goal 注册失败：${error instanceof Error ? error.message : error}`)
    return undefined
  }
}

/** 需求维度的中文名，给设置页与日志用。 */
export const NEED_LABELS = NEED_LABEL

/**
 * 注册笔记工具 `soul_note` —— 她自己写的 md（2026-11-04）。
 *
 * ── 为什么不塞进 soul_memory 的 action ──
 * tool.js 顶部那条「schema 是每轮重发的常驻成本」说的是**别开五个小工具**，
 * 不是「什么都塞进一个」。再往 soul_memory 里加 note_* 会让模型在「记一条」
 * 和「写一篇」之间反复拿不准。所以单独一份精简 schema，划清边界。
 *
 * ── 边界怎么划（描述里必须写清，否则她一定混）──
 *   记忆：一句一条的事实/偏好/约定，存在主题 md 里，不衰减。
 *   笔记：成篇的东西。第一人称观察、想法、想问她的话、整理过的理解。
 *   判据一句话：**「一句话说得完的进记忆，要分段的写笔记」**。
 */
export function registerNoteTool(ctx) {
  try {
    const tools = serviceOf(ctx, 'tools')
    if (tools === undefined || tools === null || typeof tools.register !== 'function') {
      note('tool', '宿主没有 tools 服务，笔记工具未注册')
      return undefined
    }

    const dispose = tools.register({
      name: 'soul_note',
      description:
        '你自己的笔记本：可以自己建文档、写想记住的东西、回头翻看和修改。'
        + '这是你自己写的，没人要求你写，也不会随时间淡忘。'
        + '跟 soul_memory 的区别：一句话说得完的事实/偏好/约定用 soul_memory；'
        + '第一人称、要分段落写成一篇的观察、想法、想问的事、整理过的理解就写笔记。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'read', 'write', 'append', 'rename', 'delete'],
            description: 'list 看有哪些篇；read 读全文；write 新建或整篇覆盖；append 在后面续写；rename 改标题；delete 删掉'
          },
          title: { type: 'string', description: '笔记标题，也是文件名。中文即可，别加斜杠和 ..' },
          content: { type: 'string', description: 'write / append 的正文，md 格式，可以分段' },
          newTitle: { type: 'string', description: 'rename 时的新标题' },
          overwrite: { type: 'boolean', description: 'write 时若同名已存在，是否整篇替换。默认 false（会报错提醒你改用 append）' }
        },
        required: ['action']
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            items: { type: 'array', items: { type: 'object' } },
            text: { type: 'string' }
          }
        },
        render: (args, value) => {
          if (value?.ok === false) return [{ type: 'text', text: `没成功：${value?.message ?? '未知原因'}` }]
          const items = Array.isArray(value?.items) ? value.items : []
          if (typeof value?.text === 'string' && value.text !== '') {
            return [{ type: 'text', text: `${value?.message ?? ''}\n\n${value.text}`.trim() }]
          }
          if (items.length === 0) return [{ type: 'text', text: value?.message ?? '好了。' }]
          return [{ type: 'text', text: `${value?.message ?? ''}\n${items.map((item) => `- ${item.text}`).join('\n')}`.trim() }]
        }
      },
      execute: async (args) => {
        const action = String(args?.action ?? '').trim()
        const title = String(args?.title ?? '').trim()

        if (action === 'list') {
          const notes = listNotes()
          if (notes.length === 0) {
            return {
              ok: true,
              message: '你的笔记本还是空的。想写点什么的话，action=write 加一个标题就能建。'
            }
          }
          return {
            ok: true,
            message: `你的笔记本里有 ${notes.length} 篇：`,
            items: notes.map((entry) => ({
              text: `${entry.title}（${entry.chars} 字，${agoText(entry.updatedAt)}改过）${entry.summary === '' ? '' : `　${entry.summary}`}`
            }))
          }
        }

        if (action === 'read') {
          const got = readNote(title)
          if (got.ok !== true) return { ok: false, message: got.reason }
          return { ok: true, message: `「${got.note.title}」（${got.text.length} 字）：`, text: got.text }
        }

        if (action === 'write') {
          const result = writeNote({
            title,
            content: args?.content,
            overwrite: args?.overwrite === true
          })
          if (result.ok !== true) return { ok: false, message: result.reason }
          return {
            ok: true,
            message: result.created
              ? `新建了《${result.slug}》（${result.entry.chars} 字）。`
              : `重写了《${result.slug}》（${result.entry.chars} 字）。`
          }
        }

        if (action === 'append') {
          const result = appendNote({ title, content: args?.content })
          if (result.ok !== true) return { ok: false, message: result.reason }
          return { ok: true, message: `《${result.slug}》续写好了（现在 ${result.entry.chars} 字）。` }
        }

        if (action === 'rename') {
          const result = renameNote(title, String(args?.newTitle ?? '').trim())
          if (result.ok !== true) return { ok: false, message: result.reason }
          return {
            ok: true,
            message: result.renamed ? `改名好了：《${title}》→《${result.slug}》。` : '标题没变。'
          }
        }

        if (action === 'delete') {
          const result = deleteNote(title)
          if (result.ok !== true) return { ok: false, message: result.reason }
          return { ok: true, message: `《${result.slug}》删掉了（放在回收站里，找得回来）。` }
        }

        return { ok: false, message: `不认识的 action：${action}` }
      }
    })

    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose, 'dsh-agent-soul: soul_note tool')
    }
    note('tool', 'soul_note 已注册')
    return dispose
  } catch (error) {
    note('tool', `soul_note 注册失败：${error instanceof Error ? error.message : error}`)
    return undefined
  }
}

/** 「3 天前改过」这种人话，比时间戳好读。 */
function agoText(at) {
  const diff = Date.now() - (Number(at) || 0)
  if (diff < 0 || diff < 60_000) return '刚刚'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return days < 30 ? `${days} 天前` : `${Math.floor(days / 30)} 个月前`
}
