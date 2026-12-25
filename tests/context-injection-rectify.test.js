/**
 * 上下文注入整改回归（2026-12-16）
 *
 * 对应《上下文注入整改书》P1–P6：
 *   P1 记忆预算重新分配；P2 人格搬到 systemPrompt.section；
 *   P3 快照耦合（由 P1/P2/P6 降变化源，不单独改宿主比对口径）；
 *   P4「最近」注入时机；P5 来源后缀/模糊区门槛；P6 目的段收紧。
 */
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, appendFileSync } from 'node:fs'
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

const sandbox = mkdtempSync(join(tmpdir(), 'soul-rectify-'))
process.env.DSH_HOME = sandbox
process.env.TZ = 'UTC'
mkdirSync(join(sandbox, 'agents', 'memory', 'projects'), { recursive: true })
writeFileSync(join(sandbox, 'AGENT.md'), '# 你是谁\n整改测试搭子 SEGMENT_ANCHOR，提到 {{user}}。\n', 'utf8')

const store = await import('../lib/store.js')
const memory = { normalizeConfig: store.normalizeConfig }
const mdMem = await import('../lib/md-memory.js')
const paths = await import('../lib/paths.js')
const purpose = await import('../lib/purpose.js')
const diag = await import('../lib/diary.js')
const stateMod = await import('../lib/host/runtime/state.js')
const injectMod = await import('../lib/host/runtime/inject.js')
const promptGuard = await import('../lib/core/prompt-guard.js')
const mod = await import('../lib/index.js')

const NOW = Date.now()



console.log('P1 默认预算值：')
{
  const cfg = memory.normalizeConfig({})
  eq(cfg.injectMaxChars, 2000, 'injectMaxChars 3200 → 2000')
  eq(cfg.memoryRecallTopK, 5, 'memoryRecallTopK 3 → 5')
  eq(cfg.memoryRelatedLineMax, 64, '相关区每行 64 字')
  eq(cfg.memoryFixedMaxChars, 1400, '固定区预算 1400')
  eq(cfg.memoryBackfillMaxChars, 300, '回填预算 300')
  eq(cfg.memoryRecentGapMinutes, 30, '「最近」间隔 30 分钟')
  eq(cfg.memoryRecentInjectMaxChars, 600, '「最近」独立预算 600')
}

console.log('\nP1 md 相关区 Top K 与总预算：')
{
  const ws = join(sandbox, 'ws-rectify-md')
  for (let i = 0; i < 8; i += 1) {
    mdMem.writeMemoryEntry({ cwd: ws, topic: '谐振', text: '谐振测试第 ' + i + ' 条：验证相关区条数上限的足够长描述内容' })
  }
  mdMem.writeMemoryFile(ws, '_index.md', '# 索引\n\n## 置顶常驻\n\n## 主题索引\n- [谐振](谐振.md) — 谐振测试汇总\n')
  const countRelated = (text) => (text.split('刚刚聊到的相关记忆：')[1] ?? '').split('\n').filter((l) => l.startsWith('- ')).length
  const b5 = mdMem.renderMemoryIndexBlock(ws, { query: '谐振测试', maxChars: 2000, memoryRecallTopK: 5 })
  ok(b5.length <= 2000, '总长 ≤ maxChars（' + b5.length + '）')
  eq(countRelated(b5), 5, '相关区条数 = memoryRecallTopK(5)（实际 ' + countRelated(b5) + '）')
  eq(countRelated(mdMem.renderMemoryIndexBlock(ws, { query: '谐振测试', maxChars: 2000, memoryRecallTopK: 1 })), 1, 'topK=1 只出 1 条相关')
  eq(countRelated(mdMem.renderMemoryIndexBlock(ws, { query: '谐振测试', maxChars: 2000, memoryRecallTopK: 0 })), 1, 'topK=0 落到下限 1，没被 || 吞成默认')
}

console.log('\nP2 人格走 section：')
{
  const captured = []
  const raw = {
    version: 9,
    context: (def) => { captured.push({ kind: 'context', def }); return () => {} },
    section: (def) => { captured.push({ kind: 'section', def }); return () => {} }
  }
  const safe = promptGuard.hardenSystemPrompt(raw)
  eq(safe.version, 9, '非注入字段保留')
  safe.section({ name: 'x', order: 1, text: '人格里写着 {{user}}' })
  const x = captured.find((item) => item.def.name === 'x')
  eq(x.def.interpolate, false, 'section 强制 interpolate:false')
  ok(!String(x.def.text).includes('{{'), 'section 正文也做了模板降级')
}

function makeCtx() {
  const sections = []
  const contexts = []
  const tools = []
  const ctx = {
    get(key) {
      if (key === 'tools') return { register: (def) => { tools.push(def); return () => {} } }
      if (key === 'webServer') return { register: () => () => {} }
      if (key === 'systemPrompt') {
        return {
          section: (def) => { sections.push(def); return () => {} },
          context: (def) => { contexts.push(def); return () => {} }
        }
      }
      return undefined
    },
    effect(fn) { return fn() },
    slots: { inject() {}, register() { return () => {} } },
    __sections: sections,
    __contexts: contexts,
    __tools: tools
  }
  return ctx
}

store.saveConfig({
  enabled: true,
  memoryEnabled: true,
  memoryRecall: true,
  notesEnabled: false,
  purposeEnabled: true,
  moodEnabled: false,
  diaryEnabled: false,
  selfEnabled: false
})
paths.ensureDirs()

const ctx = makeCtx()
mod.apply(ctx)
const personaSection = ctx.__sections.find((s) => s.name === 'soul:persona')
const personaContext = ctx.__contexts.find((s) => s.name === 'soul:persona')
ok(personaSection !== undefined, '人格段注册到 systemPrompt.section')
ok(personaContext === undefined, '人格段不再注册到 context（不双份注入）')
eq(personaSection.order, 10200, '人格段 order 10200（贴近用户消息）')
eq(personaSection.interpolate, false, '人格段 interpolate:false')

const personaAgent = {
  session: {
    header: { id: 'rectify-persona', cwd: '' },
    seq: 1,
    snapshotEvents: (from, to) => [{ seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }]
      .filter((e) => e.seq >= (from ?? 0) && (to === undefined || e.seq < to))
  }
}
const persona1 = personaSection.text({ agent: personaAgent })
ok(persona1.includes('SEGMENT_ANCHOR'), '人格正文读到 AGENT.md')
ok(!persona1.includes('{{'), '人格段不漏双花括号')
const persona2 = personaSection.text({ agent: personaAgent })
eq(persona2, persona1, '同一份文件连续装配人格逐字节一致')

console.log('\nP4「最近」注入时机：')
{
  const mkAgent = (id, events) => ({
    session: {
      header: { id, cwd: '' },
      get seq() { return events.length === 0 ? 0 : events[events.length - 1].seq },
      snapshotEvents: (from, to) => events.filter((e) => e.seq >= (from ?? 0) && (to === undefined || e.seq < to))
    }
  })
  const user = (seq, text) => ({ type: 'user/message', seq, data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } })
  const assistant = (seq, text) => ({ type: 'assistant/message', seq, data: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } })

  const firstAgent = mkAgent('rectify-recent-first', [user(1, '第一句')])
  ok(injectMod.shouldInjectRecent(firstAgent, { now: 1000, fingerprint: 'A' }) === true, '会话首轮注入')
  const followAgent = mkAgent('rectify-recent-follow', [user(1, '第一句'), assistant(2, '嗯'), user(3, '第二句')])
  eq(injectMod.shouldInjectRecent(followAgent, { now: 1000, gapMinutes: 30, fingerprint: 'A' }), false, '连续第二轮不注入')

  injectMod.markRecentInjected(followAgent, { now: 1000, fingerprint: 'A' })
  eq(injectMod.shouldInjectRecent(followAgent, { now: 1000 + 29 * 60000, gapMinutes: 30, fingerprint: 'B' }), false, '间隔不足 30 分钟不注入')
  eq(injectMod.shouldInjectRecent(followAgent, { now: 1000 + 31 * 60000, gapMinutes: 30, fingerprint: 'A' }), false, '间隔够了但流水没变不注入')
  eq(injectMod.shouldInjectRecent(followAgent, { now: 1000 + 31 * 60000, gapMinutes: 30, fingerprint: 'B' }), true, '间隔 ≥30 分钟且流水变了才注入')
  eq(injectMod.shouldInjectRecent(followAgent, { now: 1000 + 31 * 60000, gapMinutes: 0, fingerprint: 'B' }), false, 'gap=0 恢复只在首轮注入')

  eq(memory.normalizeConfig({ memoryRecentGapMinutes: 0 }).memoryRecentGapMinutes, 0, 'gap 可配 0')
}

console.log('\nP4 记忆段接线：首轮有最近，第二轮无，31 分钟后流水变化再有：')
{
  mod.__resetForTest?.()
  store.saveConfig({ enabled: true, memoryEnabled: true, memoryRecall: true, notesEnabled: false, purposeEnabled: false, moodEnabled: false, diaryEnabled: false, selfEnabled: false, injectMaxChars: 2000, memoryRecentGapMinutes: 30 })
  const today = diag.todayKey(Date.now())
  const chatFile = paths.diaryJsonlPath(today)
  paths.ensureDirs()
  writeFileSync(chatFile, JSON.stringify({ t: Date.now() - 1000, role: 'user', text: '今天早些时候的另一段对话', sid: 'other' }) + '\n', 'utf8')

  const events = []
  const agent = {
    session: {
      header: { id: 'rectify-recent-segment', cwd: '' },
      get seq() { return events.length === 0 ? 0 : events[events.length - 1].seq },
      snapshotEvents: (from, to) => events.filter((e) => e.seq >= (from ?? 0) && (to === undefined || e.seq < to))
    }
  }
  const pushUser = (seq, text) => events.push({ type: 'user/message', seq, data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } })
  const pushAssistant = (seq) => events.push({ type: 'assistant/message', seq, data: { role: 'assistant', content: [{ type: 'text', text: '好' }], source: { kind: 'model' } } })
  pushUser(1, '最近测试第一句')
  const memorySegment = ctx.__contexts.find((s) => s.name === 'soul:memory')
  const first = memorySegment.text({ agent })
  ok(first.includes('最近想起来的：'), '首轮带「最近」')
  pushAssistant(2)
  pushUser(3, '最近测试第二句')
  const second = memorySegment.text({ agent })
  ok(!second.includes('## 最近'), '同一会话连续第二轮不带「最近」')

  // 模拟 31 分钟后的下一轮 + 流水变化
  pushAssistant(4)
  pushUser(5, '最近测试第三句')
  appendFileSync(chatFile, JSON.stringify({ t: Date.now(), role: 'user', text: '刚在别的对话里发生的新事情', sid: 'other2' }) + '\n', 'utf8')
  const lastState = stateMod.recentInjectBySession.get('rectify-recent-segment')
  if (lastState !== undefined) lastState.at = Date.now() - 31 * 60_000
  const third = memorySegment.text({ agent })
  ok(third.includes('最近想起来的：'), '间隔 ≥30 分钟且流水变化后再次注入「最近」')
}

console.log('\nP5 md 工作区隔离与检索出处（替代旧项目卡/trace 分级）：')
{
  const ws1 = join(sandbox, 'ws-rectify-p5-a')
  const ws2 = join(sandbox, 'ws-rectify-p5-b')
  mdMem.writeMemoryEntry({ cwd: ws1, topic: '项目', text: '项目进展：手机对话窗阶段三' })
  mdMem.writeMemoryEntry({ cwd: ws2, topic: '个人', text: '关于主人的事实：喜欢嵌入式' })
  eq(mdMem.readMemory(ws1, '项目进展').items.length, 1, 'ws1 能查到自己的项目条目')
  eq(mdMem.readMemory(ws1, '喜欢嵌入式').items.length, 0, 'ws1 查不到 ws2 的条目')
  eq(mdMem.readMemory(ws2, '喜欢嵌入式').items.length, 1, 'ws2 能查到自己的条目')
}

console.log('\nP6 目的段收紧：')
{
  const st = purpose.createState(NOW)
  purpose.addGoal(st, { text: '长期约定：提醒早睡', kind: 'promise', source: 'memory', weight: 100 })
  purpose.addGoal(st, { text: '记忆里的问题：为什么卡住', kind: 'question', source: 'memory', weight: 90 })
  purpose.addGoal(st, { text: '手工动态目标', kind: 'curious', source: 'manual', weight: 80 })
  const out = purpose.renderPurpose(st, { exclude: ['记忆里的问题：为什么卡住'] })
  ok(out.includes('手工动态目标'), '非重复动态目标保留')
  ok(!out.includes('长期约定：提醒早睡'), 'source=memory 的长期约定不再进目的段')
  ok(!out.includes('记忆里的问题：为什么卡住'), '与记忆卡重复的目标被 exclude 过滤')
  ok(out.length <= 200, `目的段 ≤ 200 字（实际 ${out.length}）`)

  const many = purpose.createState(NOW)
  purpose.addGoal(many, { text: '动态目标一', kind: 'curious', source: 'manual', weight: 90 })
  purpose.addGoal(many, { text: '动态目标二', kind: 'curious', source: 'manual', weight: 80 })
  purpose.addGoal(many, { text: '动态目标三', kind: 'curious', source: 'manual', weight: 70 })
  const manyOut = purpose.renderPurpose(many)
  ok(manyOut.includes('动态目标一') && manyOut.includes('动态目标二'), '最多保留两条动态目标')
  ok(!manyOut.includes('动态目标三'), '第三条不出现')

  mod.__resetForTest?.()
  store.saveConfig({ enabled: true, memoryEnabled: true, notesEnabled: false, purposeEnabled: true, moodEnabled: false, diaryEnabled: false, selfEnabled: false })
  mdMem.writeMemoryEntry({ cwd: '', topic: '约定', text: '重复的长期约定' })
  const pst = store.purposeState()
  pst.goals = []
  pst.drives = { ...purpose.BASE_DRIVES }
  purpose.addGoal(pst, { text: '重复的长期约定', kind: 'promise', source: 'memory', weight: 99 })
  purpose.addGoal(pst, { text: '独立动态目标', kind: 'curious', source: 'manual', weight: 80 })
  store.savePurposeState(pst)
  const purposeSegment = ctx.__contexts.find((s) => s.name === 'soul:purpose')
  const purposeText = purposeSegment.text({
    agent: {
      session: {
        header: { id: 'rectify-purpose', cwd: '' },
        seq: 1,
        snapshotEvents: () => [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] } }]
      }
    }
  })
  ok(purposeText.includes('独立动态目标'), '目的段接线保留独立动态目标')
  ok(!purposeText.includes('重复的长期约定'), '目的段接线不重复注入记忆里的长期约定')
}

console.log('')
console.log(`结果：${passed} 过 / ${failed} 败`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
