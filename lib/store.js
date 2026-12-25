/**
 * store.js —— 插件配置 / 目的状态 / 心情状态的读写门面（唯一碰盘的地方）。
 *
 * 2026-12-25：旧「记忆卡」读写已从本门面移除。md 记忆的存取集中在 lib/md-memory.js
 * （按会话 cwd 下的 memory-md/ 平铺 md 文件，由 soul_memory 工具与注入段直接调用）。
 *
 * 心情状态按 cwd 各缓存一份（mood/ 目录下，一份心情跟一份人格走）。
 */

/**
 * 公共 API 门面：实现已迁到 lib/state/，这里固定对外导出集合，
 * 是宿主与测试唯一稳定的 import 路径。
 * 改这里的导出必须同步 tests/contract/exports.snapshot.json
 * 并带 SOUL_SNAPSHOT_REASON 留痕（门禁见 exports.snapshot.test.js）。
 */
export { CONFIG_FILE, DEFAULT_CONFIG, PURPOSE_FILE, loadConfig, normalizeConfig, purposeState, resetCaches, saveConfig, savePurposeState } from './state/cache.js'
export { allMoodStates, applyMoodDelta, decayMoodFor, migrateMoodFiles, moodState, moodStats, pullDrivesByEmotion, resetMood, saveMoodState } from './state/mood-state.js'
