/**
 * 每日健康一行（md 记忆口径）：node --test tests/health.test.js
 *
 * 约定：
 *   ① 同一天调两次只写一行；
 *   ② 跨天会再写一行；
 *   ③ 某一项取不到时整行仍然写出，那项是 `-`；
 *   ④ 记忆字段取自 cwd 下 memory-md/ 真实文件统计。
 */
import { test, describe, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

import { ensureDirs, healthStatePath, notesIndexPath, diaryExcerptDir } from '../lib/paths.js'
import { writeDailyHealth, renderHealthLine } from '../lib/health.js'
import { writeMemoryEntry } from '../lib/md-memory.js'

let HOME = ''
let WS = ''

function setupHome() {
  HOME = mkdtempSync(join(tmpdir(), 'soul-health-test-'))
  WS = join(HOME, 'workspace')
  mkdirSync(WS, { recursive: true })
  process.env.DSH_HOME = HOME
  ensureDirs()
  return HOME
}

function seedMemory() {
  writeMemoryEntry({ cwd: WS, topic: '偏好', text: '树树喜欢夜里写代码' })
  writeMemoryEntry({ cwd: WS, topic: '偏好', text: '树树喝咖啡不加糖' })
  writeMemoryEntry({ cwd: WS, topic: '目标', text: '蓝桥杯打嵌入式赛道' })
}

function logLines() {
  const file = join(HOME, 'agents', 'soul.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
}
function healthLines() {
  return logLines().filter((line) => line.startsWith('[health]'))
}

const DAY4 = new Date(2026, 10, 4, 12, 0, 0).getTime()
const DAY5 = new Date(2026, 10, 5, 12, 0, 0).getTime()

afterEach(() => {
  try { rmSync(HOME, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

describe('每日健康一行（md）', () => {
  test('同一天调两次只写一行', () => {
    setupHome()
    seedMemory()
    const first = writeDailyHealth({ cwd: WS, config: {}, now: DAY4 })
    const second = writeDailyHealth({ cwd: WS, config: {}, now: DAY4 })
    assert.equal(first.written, true)
    assert.equal(second.written, false)
    assert.equal(healthLines().length, 1)
  })

  test('跨天会再写一行，状态文件记的是当天日期', () => {
    setupHome()
    seedMemory()
    writeDailyHealth({ cwd: WS, config: {}, now: DAY4 })
    const next = writeDailyHealth({ cwd: WS, config: {}, now: DAY5 })
    assert.equal(next.written, true)
    assert.equal(healthLines().length, 2)
    const state = JSON.parse(readFileSync(healthStatePath(), 'utf8'))
    assert.deepEqual(state, { lastDate: '2026-11-05' })
  })

  test('某项读坏时整行仍写出，那项为 -', () => {
    setupHome()
    seedMemory()
    writeFileSync(notesIndexPath(), '{ 坏掉的 JSON', 'utf8')
    let result = null
    assert.doesNotThrow(() => {
      result = writeDailyHealth({ cwd: WS, config: {}, now: DAY4 })
    })
    assert.equal(result.written, true)
    const lines = healthLines()
    assert.equal(lines.length, 1)
    assert.match(lines[0], /记忆 主题=2 条目=3/)
    assert.match(lines[0], /笔记 -/)
    assert.match(lines[0], /写盘失败 0/)
  })

  test('各项数字取自真实文件：笔记篇数、摘录最近一天', () => {
    setupHome()
    seedMemory()
    writeFileSync(notesIndexPath(), JSON.stringify({ version: 1, notes: [{ slug: 'x' }, { slug: 'y' }] }), 'utf8')
    mkdirSync(diaryExcerptDir(), { recursive: true })
    writeFileSync(join(diaryExcerptDir(), '2026-11-02.md'), '# 2026-11-02\n\n- 一件事实\n', 'utf8')
    writeFileSync(join(diaryExcerptDir(), '2026-10-31.md'), '# 2026-10-31\n\n- 更早\n', 'utf8')
    const backdated = new Date(2026, 10, 2, 12, 0, 0).getTime() / 1000
    utimesSync(join(diaryExcerptDir(), '2026-11-02.md'), backdated, backdated)

    const result = writeDailyHealth({ cwd: WS, config: { excerptSessionId: 'session-123' }, now: DAY4 })
    assert.equal(result.written, true)
    const line = healthLines()[0]
    assert.match(line, /记忆 主题=2 条目=3（\d+ 字，索引 \d+ 行）/)
    assert.match(line, /笔记 2 篇/)
    assert.match(line, /摘录 最近=2026-11-02 缺/)
  })

  test('未绑定摘录会话时写「未绑」，且不影响整行', () => {
    setupHome()
    seedMemory()
    writeDailyHealth({ cwd: WS, config: { excerptSessionId: '' }, now: DAY4 })
    assert.match(healthLines()[0], /摘录 最近=- 未绑/)
  })

  test('renderHealthLine 本身不碰盘，也不会抛', () => {
    setupHome()
    assert.doesNotThrow(() => renderHealthLine({ cwd: join(HOME, 'nonexistent'), config: {}, now: DAY4 }))
    const line = renderHealthLine({ cwd: join(HOME, 'nonexistent'), config: {}, now: DAY4 })
    assert.match(line, /^\[health\] 记忆 主题=0 条目=0/)
  })
})
void dirname
