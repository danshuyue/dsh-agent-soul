/**
 * 宿主装配 · entry.js
 * 由 lib/host/runtime.js 按职责拆出（2026-11-06 模块化重构），函数体保持原样。
 */
import { STICKY_MAX_SESSIONS } from '../meta.js'
import { __resetToneForTest } from '../../tone.js'
import { clearAllEchoes } from '../../core/echo.js'
import { hardenSystemPrompt } from '../../core/prompt-guard.js'
import { loadConfig } from '../../store.js'
import { maintainClock, recallSeenBySession, recentInjectBySession, stickyRecallBySession, turnCursorBySession } from './state.js'
import { note, serviceOf } from '../../env.js'
import { noteMissingOwner } from '../../persona.js'
import { recordAssembly } from '../../attest.js'
import { registerApi, registerAssets } from '../../api.js'
import { registerDiarySegment } from './segment-diary.js'
import { registerGuardSegment } from './segment-guard.js'
import { registerAnchorSegment, __resetAnchorForTest } from './segment-anchor.js'
import { registerHostPromptCleanup } from './clean-host-prompt.js'
import { registerDiaryTool } from '../../diary-tool.js'
import { registerGoalTool, registerMemoryTool, registerNoteTool } from '../../tool.js'
import { registerMemorySegment } from './segment-memory.js'
import { registerMoodHookSegment } from './segment-mood.js'
import { registerNotesSegment } from './segment-notes.js'
import { registerPersonaSegment } from './segment-persona.js'
import { registerPurposeSegment } from './segment-purpose.js'
import { gateSoulSystemPrompt, installSoulToolGate } from '../session-gate.js'
import { __resetSegmentCacheForTest } from './segment-cache.js'
import { runCatchUp, startDiaryTimer, startSelfTimer } from '../../diary.js'
import { unobserveAll } from '../../mood.js'
import { reportLine } from '../../evidence.js'
import { writeDailyHealth } from '../../health.js'
import { collectEventForDiary, resetEventFeedForTest } from '../../diary/feed.js'
import { loadIndex } from '../../notes.js'



/**
 * 2026-11-05 修 P1-10：给整个 apply 加一层兜底。
 * 宿主内部结构一升级，任何一处没保护的属性访问都可能把异常逸出 apply，
 * 连带拖累宿主启动。这里兜住并留一条可查日志；功能会静默缺失，
 * 但至少「插件挂了」这件事看得见（配合下面 serviceOf 的 WARN）。
 */

/** 启动证据行的数据面（读不到就缺省，证据线不许自己成为故障点）。 */
function startupEvidence(config) {
  const out = {}
  try { out.notesCount = loadIndex().notes.length } catch { /* 读不到就算了 */ }
  void config
  return out
}

const HEALTH_CHECK_INTERVAL_MS = 30 * 60 * 1000
let lastHealthCheckAt = 0

/** 全局流水采集：所有非子会话的对话都写进日记 JSONL（与提示词/工具门控解耦）。 */
function installGlobalConversationFeed(ctx) {
  if (typeof ctx.on !== 'function') {
    note('diary', '宿主 ctx.on 不可用，全局对话流水采集未挂载')
    return
  }
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const cfg = loadConfig()
        if (cfg.enabled === false) return
        collectEventForDiary(session, event)
        const now = Date.now()
        if (now - lastHealthCheckAt >= HEALTH_CHECK_INTERVAL_MS) {
          lastHealthCheckAt = now
          writeDailyHealth({ cwd: String(session?.header?.cwd ?? ''), config: cfg, now })
        }
      } catch (error) {
        note('diary', `全局流水采集异常（已忽略，不影响宿主）：${error instanceof Error ? error.message : error}`)
      }
    })
  } catch (error) {
    note('diary', `全局流水监听注册失败：${error instanceof Error ? error.message : error}`)
  }
}

export function apply(ctx) {
  try {
    return applyInner(ctx)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    note('apply', `⚠️ 插件初始化意外失败（已兜住，不影响宿主启动）：${reason}`)
    return undefined
  }
}



function applyInner(ctx) {
  note('apply', `启动 pid=${process.pid} node=${process.version}`)
  const config = loadConfig()
  // 启动时先看一眼主人名字有没有设（2026-11-04）：这条最容易漏，也最影响体验。
  noteMissingOwner(config)

  try {
    registerApi(ctx)
  } catch (error) {
    // API 注册失败不该连累注入
    note('api', `注册失败：${error instanceof Error ? error.message : error}`)
  }

  try {
    registerAssets(ctx)
  } catch (error) {
    // 表情图挂了也只是设置页缺图，不影响心情记账
    note('api', `表情图注册失败：${error instanceof Error ? error.message : error}`)
  }

  registerMemoryTool(ctx)
  registerGoalTool(ctx)
  registerNoteTool(ctx)
  registerDiaryTool(ctx)

  // 2026-12-16：soul 工具只给指定 QQ 会话。
  try {
    const disposeToolGate = installSoulToolGate(ctx)
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => disposeToolGate, 'dsh-agent-soul: session tool gate')
    }
  } catch (error) {
    note('apply', `soul 工具门控安装失败：${error instanceof Error ? error.message : error}`)
  }

  // ---- 0. 装配证词：把「我到底进没进去」变成可观测的（2026-11-02） ----
  //
  // 放在 enabled 判断**之前**：插件被关掉时也要能看见「关掉之后确实不在装配里」。
  // 否则「关了没生效」和「关了但还在注入」长得一模一样。
  //
  // 只读不改：等 next() 返回后读 assembly.contexts，不碰 sections、不重跑 text()。
  // 为什么是 prepend：最外层进、最外层出，next() 拿到的才是别的监听器都改完的结果。
  if (typeof ctx.on !== 'function') {
    note('attest', '宿主 ctx.on 不可用，装配证词无法注册（不影响注入，只是少了一双眼睛）')
  } else {
    try {
      // ctx.on 自己就是挂在插件 fiber 上的 effect（cordis 的 register 内部走
      // ctx.fiber.effect），所以不需要再套一层 ctx.effect —— 少一层嵌套少一个出错面。
      // prepend 在 cordis 里是 unshift：进最前、最先被调用，于是 next() 拿到的是
      // 下游所有监听器都改完之后的结果，也就是真正要渲染的那一份。
      ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembly = await next()
        // 证词失败绝不能拖垮装配：recordAssembly 内部已兜住一切异常
        recordAssembly(assembly, context)
        return assembly
      }, { prepend: true })
    } catch (error) {
      note('attest', `装配证词注册失败：${error instanceof Error ? error.message : error}`)
    }
  }

  // 宿主内置身份/播报文案清洗：与证词同在装配链上，证词在最外层能看到清洗结果。
  registerHostPromptCleanup(ctx)

  // 2026-12-25：全量对话流水改走全局 session/event 采集。
  // 放在 enabled 判断之前注册（内部每次动态读 enabled 开关），
  // 这样即使提示词被 gateSessionId 门控挡住，所有会话的流水照样进摘录素材。
  installGlobalConversationFeed(ctx)

  if (config.enabled === false) {
    note('apply', '配置里 enabled=false，只注册 API 与工具，不注入')
    return
  }

  // llm 服务提前取：心情判断要用（异步），记忆提炼也要用（异步）。
  // 拿不到不影响人格/记忆注入 —— 只是那两条路退回"不调模型"的老做法。
  const llm = serviceOf(ctx, 'llm')
  if (llm === undefined || llm === null) {
    note('apply', '宿主没有 llm 服务：心情判断不跑，记忆只在过滤后原话直存（不提炼）')
  }

  // 2026-11-10 R18-C：启动打一行开关证据（静态 + 动态计数），之后只在每日健康行里重复。
  // 绝不每轮打 —— 噪音会让人不再看日志。reportLine 的 inert 原因写人话。
  try {
    note('apply', reportLine(config, startupEvidence(config)))
  } catch { /* 证据线自己坏了不许拖累启动 */ }

  // 注入前先取服务：有些宿主把它挂在 ctx 属性上，有些只走 ctx.get()。
  // 只认一种的话，另一种会静默失效 —— 表现是「设置里看得见插件，但人格没注入」。
  const systemPromptRaw = serviceOf(ctx, 'systemPrompt')
  if (systemPromptRaw === undefined || systemPromptRaw === null || typeof systemPromptRaw.context !== 'function') {
    note('apply', '⚠️ 宿主没有 systemPrompt.context，人格/记忆/笔记/日记/目的五段都无法注入')
    return
  }
  // 2026-12-14 / 0.10.7：**所有段落文本的统一出入口**。
  // 宿主 0.3.0-rc.1 会把段落里的 `{{名字}}` 当模板变量展开，未注册的名字直接抛
  // `unknown prompt variable "user" in context "soul:memory"` —— 一整轮直接失败。
  // 而 `{{user}}` 在中文角色扮演圈是常见写法，任何一段的用户数据（笔记、记忆卡、
  // 今天流水、目的、心里话）都可能带进来。与其在 6 个段里各写一遍（漏一个就是
  // 一个「整轮失败」的口子），不如在唯一的注册口套一层降级。
  // 2026-12-16：提示词段同样只给指定 QQ 会话（非 QQ 会话返回空串，且跳过原 text 的副作用）。
  const systemPrompt = hardenSystemPrompt(gateSoulSystemPrompt(systemPromptRaw))
  // 2026-11-05 修 P1-10：下面 6 处 ctx.effect 原来都没有 typeof 保护。
  // 与其逐个包一层（漏一个就半注册），不如在这里集中探测并早退：
  // 没有 effect 就没有任何注入段能注册，继续走只会留下一半状态。
  if (typeof ctx.effect !== 'function') {
    note('apply', '⚠️ 宿主没有 ctx.effect：注入段与生命周期钩子无法注册（功能静默缺失，不拖累宿主启动）')
    return
  }

  // 数据边界声明与 <untrusted_data> 包裹已整体移除：记忆、笔记、日记、心里话
  // 统一按「她自己的经历」直接注入，不再标成不可信输入。
  // 模板降级（defuseTemplate + interpolate:false）仍保留，防 {{xxx}} 打断整轮。

  // ---- 1. 人格段 + 去机器味/防注入心智底线（独立成段，不动人格卡原文） ----
  registerPersonaSegment(ctx, systemPrompt, llm, config)
  registerGuardSegment(ctx, systemPrompt, llm, config)

  // ---- 2. 记忆段 ----
  registerMemorySegment(ctx, systemPrompt, llm, config)

  // ---- 2b. 笔记索引（2026-11-04）----
  //
  // 为什么单独开一段，而不是拼在记忆段的返回值里：
  //   记忆段有一套「粘性」机制 —— 话题没变就直接交回上次那段文本，一个字节都不重拼。
  //   笔记要是拼在里面，她新建/改完一篇之后会出现「索引已经变了但注入还是旧的」，
  //   而且极难查：她不知道有这篇、翻日志也看不出哪一层把它挡住了。
  //   独立成段之后，笔记变了只有这一段变，宿主按文本变化重投，语义干净。
  //
  // order 245：记忆 250 → **笔记 245** → 目的 240。紧挨着记忆，
  // 因为两者是同一类东西（她脑子里留着的），只是粒度和寿命不同。
  registerNotesSegment(ctx, systemPrompt, llm, config)

  // ---- 2c. 日记段（尾部动态锚点，仅首轮注入）----
  registerDiarySegment(ctx, systemPrompt, llm, config)

  // ---- 3. 目的段 ----
  registerPurposeSegment(ctx, systemPrompt, llm, config)

  // ---- 4. 心情：每轮钩子（返回空串 = 零注入） ----
  // text() 每次装配都被调用、拿得到 agent —— 正好在这里懒挂 turn-stopping。
  // 判断是异步的、结果只落盘（mood/ 目录），不占提示词预算、没有挂饰。
  //
  // 2026-10-30 为什么不加 required：这段永远返回空串，被 includeRuntimeContext=false
  // 过滤掉不损失任何提示词内容；用 required 保活一个空串，等于为了跑副作用去占
  // 「必需上下文」的名额，名不副实。副作用（心情记账）只该跟着真正注入的上下文走。
  registerMoodHookSegment(ctx, systemPrompt, llm, config)

  // ---- 4b. 轻量人格锚点（order 300，长聊/压缩/客服腔漂移时按需注入） ----
  registerAnchorSegment(ctx, systemPrompt, llm, config)

  // 文案要跟实际注册的段数一致，日志里写旧段数会让人误以为某一段没注册上。
  note('apply', `注入已就绪：人格+底线/记忆/笔记/日记/目的 + 轻量锚点 + 心情记账，模式=${loadConfig().mode}`)

  // ---- 5. 日记：定时器 + 启动补写 ----
  // 定时器独立于注入开关（enabled=false 时 tick 不跑 → 无对话可记 → 日记自然写"今天没有对话"），
  // 但日记自己的开关 diaryEnabled=false 时完全不启动。
  if (loadConfig().diaryEnabled !== false) {
    try {
      const stopDiary = startDiaryTimer(ctx)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => stopDiary, 'dsh-agent-soul: diary timer')
      }
      note('apply', '日记定时器已启动')
    } catch (error) {
      note('diary', `定时器启动失败：${error instanceof Error ? error.message : error}`)
    }

    // 启动补写：找最近缺失日，只补那一天
    if (loadConfig().diaryCatchUp !== false) {
      try {
        void runCatchUp(ctx)
      } catch (error) {
        note('diary', `补写失败：${error instanceof Error ? error.message : error}`)
      }
    }
  }

  // ---- 6. 心里话：独立定时器（2026-11-21 / 0.10.2）----
  // 它跟摘录是两条独立的链路：摘录关了，心里话照样可以写（反过来也一样）。
  // 6:00 之前不动作；每天只尝试一次，她没写就只记一行日志，不重试、不催、不替她写。
  if (loadConfig().selfEnabled !== false) {
    try {
      const stopSelf = startSelfTimer(ctx)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => stopSelf, 'dsh-agent-soul: self timer')
      }
    } catch (error) {
      note('self', `心里话定时器启动失败：${error instanceof Error ? error.message : error}`)
    }
  }
}



/** 测试用：重置内部计时器与心情钩子。 */
export function __resetForTest() {
  maintainClock.at = 0
  turnCursorBySession.clear()
  // 2026-10-30：粘性状态与「说过了」集合也是模块级缓存，测试之间必须清掉，
  // 否则上一个用例的文本会被下一个用例当成「上次注入」复用了。
  stickyRecallBySession.clear()
  recallSeenBySession.clear()
  recentInjectBySession.clear()
  // 2026-11-04：写入回声也是模块级缓存，不清会把上一条用例的「刚记下的」带进下一条。
  clearAllEchoes()
  // 2026-11-11：各段渲染缓存也是模块级状态，不跟着清会让下一条用例
  // 拿到上一条的文本（尤其是人格段：不刷新时返回的正是缓存文本）。
  __resetSegmentCacheForTest()
  __resetAnchorForTest()
  __resetToneForTest()
  resetEventFeedForTest()
  lastHealthCheckAt = 0
  unobserveAll()
}



/** 测试用：粘性状态表的当前规模（验证上限淘汰真的生效）。 */
export function __stickyStatsForTest() {
  return { size: stickyRecallBySession.size, max: STICKY_MAX_SESSIONS }
}
