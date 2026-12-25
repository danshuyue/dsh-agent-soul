/**
 * config-defaults.js —— 默认参数的唯一字面量来源（叶子模块，不 import 任何业务模块）。
 *
 * 2026-12-25：记忆引擎从「记忆卡」换成「工作区 memory-md/ 文件记忆」后，
 * lib/memory.js 已删除。DEFAULTS 迁到这里，store/state/cache.js 继续引用它，
 * 保证 DEFAULT_CONFIG 的键集合与默认值保持不变（其中衰减/卡片参数仅为旧配置兼容保留，
 * md 记忆本身不衰减、不打分）。
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  ownerName: '',
  ownerGender: '',
  relationship: '',
  recentDays: 7,
  fuzzyAfterDays: 7,
  forgetAfterDays: 60,
  minOwnerImportance: 65,
  maxRecords: 600,
  warnChars: 24000,
  injectMaxChars: 2000,
  memoryRecall: true,
  memoryRecallTopK: 5,
  memoryRelatedLineMax: 64,
  memoryFixedMaxChars: 1400,
  memoryBackfillMaxChars: 300,
  memoryRecentGapMinutes: 30,
  memoryRecentInjectMaxChars: 600,
  dailyHour: 0,
  autoCompact: true,
  maxPerTick: 12,
  autoImportanceEvent: 70,
  autoImportanceDefault: 42,
  excerptSessionId: '',
  excerptMaxLines: 15,
  selfInjectDays: 3,
  selfInjectChars: 400
})
