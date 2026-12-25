/**
 * 宿主装配 · segment-purpose.js（2026-12-25：md 记忆 exclude + 驱动时间衰减迁入）
 *
 * 目标只由 soul_goal 决定（绝不调 mineGoals 从记忆挖目标）；
 * 驱动随时间回落仍在每轮注入路径上算（纯内存、极便宜），写盘按 10 分钟或实质变化节流。
 */
import { lastAssistantTextOf } from '../../mood.js'
import { PURPOSE_FILE, loadConfig, purposeState, savePurposeState } from '../../store.js'
import { deriveDrives, markServed, renderPurpose, selectPurposeGoals, settleServed } from '../../purpose.js'
import { memoryLines, memorySignature } from '../../md-memory.js'
import { memoPerStep } from './turns.js'
import { note } from '../../env.js'
import { configPath, shortHash } from '../../paths.js'
import { briefOf, daysSinceLastChat, situationOf } from '../../core/situation.js'
import { fileSignature, renderCached } from './segment-cache.js'

const PURPOSE_CACHE_TURNS = 7
const PURPOSE_WRITE_EVERY_MS = 10 * 60_000
let lastPurposeDriveWriteAt = 0

function purposeSignature(situationText, cwd) {
  return [
    fileSignature(PURPOSE_FILE(), configPath()),
    memorySignature(cwd),
    shortHash(String(situationText ?? ''))
  ].join('|')
}

function drivesMoved(before, next) {
  if (before === null || before === undefined || typeof before !== 'object') return true
  const keys = new Set([...Object.keys(before), ...Object.keys(next ?? {})])
  for (const key of keys) {
    if (Math.abs(Number(before[key]) - Number(next?.[key])) > 0.01) return true
  }
  return false
}

/** 测试用：清驱动写盘节流时钟。 */
export function __resetPurposeDriveClockForTest() {
  lastPurposeDriveWriteAt = 0
}

export function registerPurposeSegment(ctx, systemPrompt, llm, config) {
  void llm
  void config
  ctx.effect(() => {
    try {
      return systemPrompt.context({
        name: 'soul:purpose',
        order: 240,
        required: true,
        text: memoPerStep('purpose', (context) => {
          const cfg = loadConfig()
          if (cfg.enabled === false || cfg.purposeEnabled === false) return ''
          try {
            const state = purposeState()
            const cwd = String(context?.agent?.session?.header?.cwd ?? '')
            const purposeOptions = {
              maxGoals: 2,
              maxChars: 200,
              exclude: memoryLines(cwd),
              skipMemoryPromises: true
            }
            const replyNow = lastAssistantTextOf(context?.agent?.session)
            const settled = settleServed(state, { assistantText: replyNow })
            if (settled.sent.length > 0) {
              note('purpose', `惦记的事说出口了 ${settled.sent.length} 条，驱动回落`)
            }

            const nowMs = Date.now()
            const hours = state.drivesAt > 0 ? (nowMs - state.drivesAt) / 3600000 : 0
            const derived = deriveDrives({
              drives: state.drives,
              drivesAt: state.drivesAt,
              now: nowMs,
              idleHours: hours,
              materials: []
            })
            const moved = drivesMoved(state.drives, derived.drives)
            state.drives = derived.drives
            state.drivesAt = derived.drivesAt
            const driveShouldSave = moved || nowMs - lastPurposeDriveWriteAt > PURPOSE_WRITE_EVERY_MS

            const situationText = cfg.situationEnabled === false
              ? ''
              : briefOf(situationOf(nowMs, { daysAgo: daysSinceLastChat() }))
            const text = renderCached(context?.agent, 'purpose', () => {
              return renderPurpose(state, { ...purposeOptions, situation: situationText })
            }, {
              sig: purposeSignature(situationText, cwd),
              everyTurns: PURPOSE_CACHE_TURNS
            })
            const marked = markServed(state, selectPurposeGoals(state, purposeOptions), nowMs, replyNow)
            if (settled.sent.length > 0 || settled.skipped.length > 0 || marked || driveShouldSave) {
              if (savePurposeState(state)?.ok === true) lastPurposeDriveWriteAt = nowMs
            }
            return text
          } catch (error) {
            note('purpose', `渲染失败：${error instanceof Error ? error.message : error}`)
            return ''
          }
        })
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('already registered')) {
        note('apply', 'soul:purpose 已注册，跳过重复注册')
        return () => {}
      }
      throw error
    }
  }, 'dsh-agent-soul: purpose context')
}
