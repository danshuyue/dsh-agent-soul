/**
 * R15 · soul:memory 段的特征测试（2026-12-25 md 记忆口径重写）
 *
 * 钉住 segment-memory.js 当前的实际接线行为：
 *   ① enabled:false → 空注入；
 *   ② memoryEnabled:false → 空注入（无回声时），但全局 session/event 流水监听仍记素材；
 *   ③ 首轮/普通轮 → _index.md 原文 + 当句相关记忆，直通注入不包数据边界；
 *   ④ 有回声的一轮 → 回声在最前、总长不破 injectMaxChars 预算。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

const sandbox = mkdtempSync(join(tmpdir(), 'soul-r15-'))
process.env.DSH_HOME = sandbox
process.env.TZ = 'UTC'
mkdirSync(join(sandbox, 'agents'), { recursive: true })
writeFileSync(join(sandbox, 'AGENT.md'), '# 你是谁\n测试用搭子。\n', 'utf8')

const mdMem = await import('../lib/md-memory.js')
const store = await import('../lib/store.js')
const paths = await import('../lib/paths.js')
paths.ensureDirs()
const mod = await import('../lib/index.js')

const wsCwd = join(sandbox, 'ws-r15')
mdMem.writeMemoryEntry({ cwd: wsCwd, topic: '竞赛', text: '树树想明年打蓝桥杯嵌入式赛道，主控用 STM32' })
mdMem.writeMemoryFile(wsCwd, '_index.md', '# 记忆索引\n\n## 置顶常驻\n- 蓝桥杯备赛期间别熬夜\n\n## 主题索引\n- [竞赛](竞赛.md) — 蓝桥杯相关安排\n')

function makeCtx() {
  const contextSegments = []
  const tools = []
  const listeners = {}
  const ctx = {
    get(key) {
      if (key === 'tools') return { register: (definition) => { tools.push(definition); return () => {} } }
      if (key === 'webServer') return { register: () => () => {} }
      if (key === 'systemPrompt') return { context: (segment) => { contextSegments.push(segment); return () => {} } }
      return undefined
    },
    on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return () => {} },
    effect(fn) { return fn() },
    slots: { inject() {}, register() { return () => {} } },
    __contextSegments: contextSegments,
    __tools: tools,
    __listeners: listeners
  }
  return ctx
}

function makeAgent(id, box) {
  return {
    session: {
      header: { id, cwd: wsCwd },
      firstLiveSeq: 0,
      get seq() {
        const base = box.events.length === 0 ? 0 : box.events[box.events.length - 1].seq
        return base
      },
      snapshotEvents: (from, to) => {
        if (from === undefined) return box.events.slice()
        return box.events.filter((e) => e.seq >= from && (to === undefined || e.seq < to))
      }
    }
  }
}
function userEvent(seq, text) {
  return { type: 'user/message', seq, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } }
}
function assistantEvent(seq, text) {
  return { type: 'assistant/message', seq, time: Date.now(), data: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } }
}
function talkingBox(firstText, lastText) {
  return { events: [userEvent(1, firstText), assistantEvent(2, '嗯，我在。'), userEvent(3, lastText)] }
}

function conversationsBytes() {
  const root = paths.diaryConversationsDir()
  let total = 0
  const walk = (dir) => {
    let list = []
    try { list = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of list) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else { try { total += statSync(full).size } catch { /* 读不到就算 0 */ } }
    }
  }
  walk(root)
  return total
}

const ctx = makeCtx()
mod.apply(ctx)
const memorySegment = ctx.__contextSegments.find((s) => s.name === 'soul:memory')
ok(memorySegment !== undefined, 'soul:memory 段注册上了')
const textOf = (agent) => memorySegment.text({ agent })

store.saveConfig({ enabled: true, memoryEnabled: true, memoryRecall: true, injectMaxChars: 2000 })

console.log('① enabled:false → 空注入，全局流水也不记')
{
  mod.__resetForTest?.()
  store.saveConfig({ enabled: false })
  const before = conversationsBytes()
  const session = makeAgent('session-r15-a', talkingBox('聊点啥', '蓝桥杯要用什么主控')).session
  for (const fn of ctx.__listeners['session/event'] ?? []) fn(session, userEvent(9, '这条不该被记'))
  eq(textOf({ session }), '', 'enabled:false → 注入空串')
  eq(conversationsBytes(), before, 'enabled:false → 全局流水零增长')
  store.saveConfig({ enabled: true })
}

console.log('② memoryEnabled:false → 空注入，但全局流水素材照记')
{
  mod.__resetForTest?.()
  store.saveConfig({ memoryEnabled: false })
  const box = talkingBox('聊点别的', '今天天气不错')
  const agent = makeAgent('session-r15-b', box)
  eq(textOf(agent), '', 'memoryEnabled:false → 无回声时注入空串')
  const before = conversationsBytes()
  const ev = userEvent(5, '出去走走？')
  for (const fn of ctx.__listeners['session/event'] ?? []) fn(agent.session, ev)
  ok(conversationsBytes() > before, '对话流水增长了（流水采集挂在全局监听，与记忆注入开关解耦）')
  store.saveConfig({ memoryEnabled: true })
}

console.log('③ 首轮 → _index.md 原文 + 相关记忆，直通注入无边界')
{
  mod.__resetForTest?.()
  const box = { events: [userEvent(1, '蓝桥杯嵌入式赛道怎么准备')] }
  const agent = makeAgent('session-r15-c', box)
  const text = textOf(agent)
  ok(text !== '', '首轮注入非空')
  ok(text.includes('这些是我记住的事') && text.includes('蓝桥杯备赛期间别熬夜'), '_index.md 原文与第一人称引导在注入里')
  ok(text.includes('STM32'), '当句相关的 STM32 条目在相关区里')
  ok(!text.includes('<untrusted_data') && !text.includes('</untrusted_data'), '不包 untrusted_data 边界')
}

console.log('④ 有回声的一轮 → 回声在最前、不破 injectMaxChars 预算')
{
  mod.__resetForTest?.()
  const { pushEcho } = await import('../lib/core/echo.js')
  const cfg = store.loadConfig()
  const box = talkingBox('今天想聊聊比赛', '蓝桥杯嵌入式赛道要报什么组')
  const agent = makeAgent('session-r15-d', box)
  textOf(agent)
  const longEcho = '刚记下的那条信息比较长：'.padEnd(120, '回')
  pushEcho('session-r15-d', longEcho)
  box.events.push(assistantEvent(4, '好，我记下了。'))
  const text = textOf(agent)
  ok(text.startsWith('我记得刚说过：'), '回声段在注入最前面')
  ok(text.includes('刚记下的那条信息比较长'), '回声内容在场')
  ok(!text.includes('<untrusted_data'), '回声 + md 索引不包边界标签')
  ok(text.length <= Number(cfg.injectMaxChars) + 200, `总长 ${text.length} ≤ injectMaxChars(${cfg.injectMaxChars}) + 固定开销余量`)
}

console.log('')
console.log(`结果：${passed} 过 / ${failed} 败`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
