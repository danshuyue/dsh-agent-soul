/**
 * R11 · D 批数据与体验（P2-20 / P2-21 / P2-22 / P2-24 / P2-32 / P2-23）
 *
 * 这一批都是「边界上的一两天、一两次」的小错，单个看都不致命，
 * 但每一处都会在某天让用户觉得「怎么不对」。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(join(root, 'lib', p)).href)

const sandbox = mkdtempSync(join(tmpdir(), 'soul-r11-'))
process.env.DSH_HOME = sandbox
mkdirSync(join(sandbox, 'agents'), { recursive: true })

let passed = 0
let failed = 0
function ok(cond, name) {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`) }
  else { failed += 1; console.error(`  ✗ ${name}`) }
}
function eq(actual, expected, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, name + (same ? '' : `（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`))
}

const { ensureDirs, memoryDir, memoryProjectsDir } = await imp('paths.js')
ensureDirs()

// ---------------------------------------------------------------------------
console.log('P2-20 · 日期键用本地时间，不再用 UTC')
// ---------------------------------------------------------------------------
{
  const { dateKeyOf } = await imp('retention.js')
  // 构造一个「本地已经是第二天、UTC 还是当天」的时刻（东八区 23:30）
  const localLate = new Date(2026, 10, 7, 23, 30, 0) // 2026-11-07 23:30 本地
  eq(dateKeyOf(localLate.getTime()), '2026-11-07', '本地 23:30 仍然算当天（UTC 已经是 15:30 同一天）')

  // 更关键的边界：本地 00:30（东八区），UTC 还是前一天 16:30
  const localEarly = new Date(2026, 10, 8, 0, 30, 0)
  eq(dateKeyOf(localEarly.getTime()), '2026-11-08', '本地 00:30 算第二天（旧实现会算成 11-07）')

  // 与 completion 的 todayKey 口径一致
  const completion = await imp('diary/completion.js')
  eq(dateKeyOf(localEarly.getTime()), completion.todayKey(localEarly.getTime()), '与 todayKey 口径一致')
}

// ---------------------------------------------------------------------------
console.log('P2-21 · md 记忆统计能按工作区独立给出（替代旧卡 memoryHealth）')
// ---------------------------------------------------------------------------
{
  const mdMem = await imp('md-memory.js')
  const cwdA = join(sandbox, 'ws-health-a')
  const cwdB = join(sandbox, 'ws-health-b')
  eq(mdMem.memoryStatsOf(cwdA).entries, 0, '空工作区条目为 0')
  mdMem.writeMemoryEntry({ cwd: cwdA, topic: '项目甲', text: '只在甲工作区成立的事' })
  eq(mdMem.memoryStatsOf(cwdA).entries, 1, '甲工作区写入后条目为 1')
  eq(mdMem.memoryStatsOf(cwdB).entries, 0, '乙工作区不受甲影响')
}

// ---------------------------------------------------------------------------
console.log('P2-32 · 摘录正文有字数上限')
// ---------------------------------------------------------------------------
{
  const diaryTool = await imp('diary-tool.js')
  let spec = null
  diaryTool.registerDiaryTool({
    tools: { register(s) { spec = s; return () => {} }, get() { return undefined } },
    effect() {},
    get() { return undefined }
  })
  ok(spec !== null && spec !== undefined, '注册到了 soul_diary 的工具定义')

  const huge = '很'.repeat(25_000)
  const run = spec?.execute ?? spec?.handler ?? spec?.run
  ok(typeof run === 'function', '工具定义里有可调用的执行函数')
  const res = await run({ action: 'write', kind: 'excerpt', content: huge }, {})
  eq(res.ok, false, '超长日记被拒绝（旧实现照写，之后每轮挤占注入预算）')
  ok(String(res.message ?? '').includes('太长'), '给出了明确原因')
  ok(String(res.message ?? '').includes('20000'), '说明了上限是多少')
}


console.log('')
console.log(`结果：${passed} 过 / ${failed} 败`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
