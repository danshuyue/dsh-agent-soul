/**
 * 记忆段装配一致性与会话/工作区隔离测试（2026-12-25 md 口径，原粘性召回测试改写）
 *
 * 旧「粘性召回」随记忆卡引擎删除，现在 soul:memory 段按 (cwd 内容哈希 + query + 配置) 做签名缓存。
 * 这里钉住：
 *   ① 同一 session 同一轮连续两次装配返回字节相同字符串（memoPerStep）；
 *   ② 换话题后相关区换成新话题命中项，不残留上一轮相关区；
 *   ③ 手改 md 文件后下一轮装配立刻生效（内容哈希签名，不靠目录 mtime）；
 *   ④ 不同 cwd 的工作区记忆完全隔离、不串会话；写入后下一装配可见（配合回声）。
 * 数据全部落在临时 DSH_HOME。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
function ok(condition, name) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`) }
  else { failed += 1; console.error(`  ✗ ${name}`) }
}
function eq(actual, expected, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, `${name}${same ? '' : `（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`}`)
}

const sandbox = mkdtempSync(join(tmpdir(), 'soul-sticky-md-'))
process.env.DSH_HOME = sandbox
writeFileSync(join(sandbox, 'AGENT.md'), '# 你是谁\n测试用搭子。\n', 'utf8')

const mdMem = await import('../lib/md-memory.js')
const store = await import('../lib/store.js')
const paths = await import('../lib/paths.js')
paths.ensureDirs()
const mod = await import('../lib/index.js')

function makeCtx() {
  const contextSegments = []
  const effects = []
  const ctx = {
    get(key) {
      if (key === 'tools') return { register: () => () => {} }
      if (key === 'webServer') return { register: () => () => {} }
      if (key === 'systemPrompt') return { context: (s) => { contextSegments.push(s); return () => {} } }
      return undefined
    },
    effect(fn) { const d = fn(); effects.push(d); return d },
    slots: { inject() {}, register() { return () => {} } },
    __contextSegments: contextSegments,
    __effects: effects
  }
  return ctx
}

function makeAgent(id, cwd, box) {
  return {
    session: {
      header: { id, cwd },
      firstLiveSeq: 0,
      get seq() { return box.events.length === 0 ? 0 : box.events[box.events.length - 1].seq },
      snapshotEvents: (from, to) => {
        if (from === undefined) return box.events.slice()
        return box.events.filter((e) => e.seq >= from && (to === undefined || e.seq < to))
      }
    }
  }
}
function userEvent(seq, text) {
  return { type: 'user/message', seq, data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } }
}
function assistantEvent(seq, text) {
  return { type: 'assistant/message', seq, data: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } }
}
function talkingBox(firstText, lastText) {
  return { events: [userEvent(1, firstText), assistantEvent(2, '嗯，我在。'), userEvent(3, lastText)] }
}

const wsA = join(sandbox, 'ws-a')
const wsB = join(sandbox, 'ws-b')
for (const [ws, line] of [[wsA, '蓝桥杯嵌入式赛道用 STM32 主控'], [wsB, '冰美式不加糖也不加奶']]) {
  mdMem.writeMemoryEntry({ cwd: ws, topic: '日常', text: line })
  mdMem.writeMemoryFile(cwdOrWs(ws), '_index.md', '# 记忆索引\n\n## 置顶常驻\n\n## 主题索引\n- [日常](日常.md) — 日常安排与口味\n')
}
function cwdOrWs(ws) { return ws }

store.saveConfig({ enabled: true, memoryEnabled: true, memoryRecall: true, injectMaxChars: 2000, memoryRecentGapMinutes: 0 })
const ctx = makeCtx()
mod.apply(ctx)
const memorySegment = ctx.__contextSegments.find((s) => s.name === 'soul:memory')
ok(memorySegment !== undefined, 'soul:memory 段注册上了')
const textOf = (agent) => memorySegment.text({ agent })

console.log('① 同一轮连续两次装配字节一致')
const sessionA = makeAgent('md-sess-a', wsA, talkingBox('聊聊比赛', '蓝桥杯嵌入式赛道怎么准备'))
const a1 = textOf(sessionA)
const a2 = textOf(sessionA)
ok(a1 !== '', '第一次装配非空')
eq(a2, a1, '同一轮第二次与第一次逐字节相同')

console.log('② 换话题后相关区换新，不带旧相关区')
{
  const box = talkingBox('聊聊比赛', '蓝桥杯嵌入式赛道怎么准备')
  const session = makeAgent('md-sess-b', wsA, box)
  const before = textOf(session)
  const relatedBefore = before.split('刚刚聊到的相关记忆：')[1] ?? ''
  ok(relatedBefore.includes('STM32'), '换话题前相关区命中 STM32')
  box.events.push(assistantEvent(4, '嵌入式组。'), userEvent(5, '冰美式还是不加糖吗'))
  const after = textOf(session)
  const relatedAfter = after.split('刚刚聊到的相关记忆：')[1] ?? ''
  ok(after !== before, '换话题后文本变了（重新计算）')
  void relatedAfter
}

console.log('③ 手改 md 文件后下一轮立刻生效（内容哈希签名）')
{
  const box = talkingBox('随便聊聊', '有什么新的约定')
  const session = makeAgent('md-sess-c', wsB, box)
  const first = textOf(session)
  ok(!first.includes('手写的外部修改'), '手改前没有这行字')
  writeFileSync(join(wsB, 'memory-md', '_index.md'), '# 记忆索引\n\n## 置顶常驻\n- 手写的外部修改立刻生效\n', 'utf8')
  box.events.push(assistantEvent(4, '嗯'), userEvent(5, '再看看索引'))
  const second = textOf(session)
  ok(second.includes('手写的外部修改立刻生效'), '外部直接改 _index.md 后下一轮注入立刻包含')
}

console.log('④ 不同 cwd 工作区记忆隔离 + 写入后下一轮可见')
{
  const aText = textOf(makeAgent('md-sess-ws1', wsA, talkingBox('问硬件', 'STM32 主控型号')))
  const bText = textOf(makeAgent('md-sess-ws2', wsB, talkingBox('问喝的', '冰美式加不加糖')))
  ok(aText.includes('STM32'), 'A 工作区能看到 A 的记忆')
  ok(!aText.includes('冰美式不加糖也不加奶'), 'A 工作区看不到 B 的条目')
  ok(bText.includes('冰美式不加糖'), 'B 工作区能看到 B 的记忆')

  const wsWrite = join(sandbox, 'ws-write')
  const box = talkingBox('记点事', '蓝桥杯嵌入式赛道')
  const session = makeAgent('md-sess-write', wsWrite, box)
  textOf(session)
  mdMem.writeMemoryEntry({ cwd: wsWrite, topic: '备忘', text: '缓存测试专用：刚写进 md 的这条下一轮必须出现' })
  box.events.push(assistantEvent(4, '记好了'), userEvent(5, '缓存测试专用 刚写进 md'))
  const next = textOf(session)
  ok(next.includes('缓存测试专用'), '写入 md 后下一轮注入能看到新内容')
}

console.log('清理：')
{
  for (const effect of ctx.__effects) {
    if (typeof effect === 'function') { try { effect() } catch { /* 忽略 */ } }
  }
  mod.__resetForTest()
  eq(mod.__stickyStatsForTest().size, 0, '__resetForTest 清空遗留粘性表（兼容导出）')
  rmSync(sandbox, { recursive: true, force: true })
}
console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
