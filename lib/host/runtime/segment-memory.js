/**
 * 宿主装配 · segment-memory.js（2026-12-25：markdown 记忆版）
 *
 * 注入内容 = 一次性写回声（如有）+ `_index.md` 原文（含模型手写置顶区）
 *          + 当前这句话的 Top N 相关记忆摘录 + 「最近」段（首轮/间隔 ≥30 分钟且流水变化）。
 *
 * 流水采集已迁到 entry.js 的全局 `session/event` 监听（不再挂在注入段里）：
 * 提示词按 gateSessionId 门控时，非 QQ 会话的流水也照样收集。
 * 记忆不再按轮提取、不衰减、不维护卡片。
 */
import { DEFAULTS } from '../../config-defaults.js'
import { memoPerStep } from './turns.js'
import { currentUserText, isHumanEvent, isSubagentSession, messageContentOf, textOfContent } from '../../event-text.js'
import { loadConfig } from '../../store.js'
import { note } from '../../env.js'
import { probeHostOnce } from '../../core/host.js'
import {
  markRecentInjected,
  recentFingerprint,
  registerToneForTurn,
  renderEchoSection,
  renderRecentSection,
  shouldInjectRecent
} from './inject.js'
import { setFallbackCwd } from '../../tool.js'
import { shortHash } from '../../paths.js'
import { todayKey } from '../../diary/completion.js'
import { diarySelfMonthPath, configPath } from '../../paths.js'
import { takeEcho } from '../../core/echo.js'
import { mark } from '../../evidence.js'
import { renderCached, fileSignature } from './segment-cache.js'
import { memorySignature, renderMemoryIndexBlock } from '../../md-memory.js'

const MEMORY_CACHE_TURNS = 7

function buildSig(cwd, query, cfg, recentWanted, recentFp) {
  return [
    memorySignature(cwd),
    fileSignature(configPath(), diarySelfMonthPath(todayKey(Date.now()).slice(0, 7))),
    shortHash(String(query ?? '')),
    cfg.memoryRecall !== false ? 'recall:1' : 'recall:0',
    String(cfg.injectMaxChars ?? DEFAULTS.injectMaxChars),
    String(cfg.memoryRecallTopK ?? ''),
    recentWanted ? `recent:${recentFp}` : 'recent:none'
  ].join('|')
}

function renderWithEcho(echoSection, body, cfg, recentSection) {
  const baseBudget = Math.max(200, Math.trunc(Number(cfg.injectMaxChars) || DEFAULTS.injectMaxChars))
  const head = echoSection === '' ? '' : `${echoSection}\n\n`
  const mainRoom = Math.max(0, baseBudget - head.length)
  let main = String(body ?? '')
  if (main.length > mainRoom) {
    main = mainRoom > 1 ? `${main.slice(0, mainRoom - 1)}…` : ''
  }
  return `${head}${main}${recentSection}`.trim()
}

export function registerMemorySegment(ctx, systemPrompt, llm, config) {
  void config
  ctx.effect(() => {
    try {
      return systemPrompt.context({
        name: 'soul:memory',
        order: 250,
        required: true,
        text: memoPerStep('memory', (context) => {
          // 语气计数器每轮都要走，必须放在所有 early return 之前
          registerToneForTurn(context?.agent, llm)

          const cfg = loadConfig()
          if (cfg.enabled === false) return ''

          const agent = context?.agent
          if (isSubagentSession(agent)) return ''
          const cwd = String(agent?.session?.header?.cwd ?? '')
          if (cwd !== '') setFallbackCwd(cwd)

          // 宿主形状自检（只读、每会话一次，不写库）
          try {
            probeHostOnce(agent, {
              extractText: (event) => textOfContent(messageContentOf(event)),
              classify: (event) => isHumanEvent(event) && textOfContent(messageContentOf(event)) !== ''
            })
          } catch { /* 自检失败不影响记忆注入 */ }

          const sessionId = String(agent?.session?.header?.id ?? '')
          const echoSection = sessionId === '' ? '' : renderEchoSection(takeEcho(sessionId))

          // 关掉记忆注入后：不注入索引与相关记忆，但一次性写回执仍给
          if (cfg.memoryEnabled === false) return echoSection

          const query = currentUserText(agent)
          const now = Date.now()
          const recentFp = recentFingerprint(cfg, now)
          const recentWanted = shouldInjectRecent(agent, {
            now,
            gapMinutes: cfg.memoryRecentGapMinutes,
            fingerprint: recentFp,
            firstTurn: undefined
          })

          const render = () => {
            const recentSection = recentWanted ? renderRecentSection(cfg, now) : ''
            const main = renderMemoryIndexBlock(cwd, {
              query,
              maxChars: cfg.injectMaxChars ?? DEFAULTS.injectMaxChars,
              includeRelated: cfg.memoryRecall !== false,
              relatedLimit: 3,
              memoryRecallTopK: cfg.memoryRecallTopK
            })
            const out = renderWithEcho(echoSection, main, cfg, recentSection)
            if (out !== '') mark('memory', `${memorySignature(cwd).slice(0, 6)}`)
            if (recentWanted && out !== '') markRecentInjected(agent, { now, fingerprint: recentFp })
            return out
          }

          if (echoSection !== '') return render()
          return renderCached(agent, 'memory', render, {
            sig: buildSig(cwd, query, cfg, recentWanted, recentFp),
            everyTurns: MEMORY_CACHE_TURNS
          })
        })
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('already registered')) {
        note('apply', 'soul:memory 已注册，跳过重复注册')
        return () => {}
      }
      throw error
    }
  }, 'dsh-agent-soul: memory context')
}
