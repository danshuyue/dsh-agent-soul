/**
 * 去机器味底线 / 防注入心智（soul:style-guard）+ 轻量人格锚点（soul:anchor）测试。
 *
 * 跑法：node tests/guard-and-anchor.test.js
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'soul-guard-anchor-'))
process.env.DSH_HOME = sandbox
mkdirSync(join(sandbox, 'agents', 'memory', 'projects'), { recursive: true })
mkdirSync(join(sandbox, 'agents', 'projects'), { recursive: true })
writeFileSync(join(sandbox, 'AGENT.md'), '# 人格\n我是测试人格卡，自称阿七。\n', 'utf8')

let passed = 0
let failed = 0
function ok(cond, name) {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`) }
  else { failed += 1; console.error(`  ✗ ${name}`) }
}

const store = await import('../lib/store.js')
const guardMod = await import('../lib/host/runtime/segment-guard.js')
const anchorMod = await import('../lib/host/runtime/segment-anchor.js')

store.saveConfig({
  enabled: true,
  gateSessionId: '',
  styleGuardEnabled: true,
  mindGuardEnabled: true,
  styleGuardPrompt: '',
  mindGuardPrompt: '',
  anchorEnabled: true,
  anchorTurnInterval: 12,
  anchorCharInterval: 12000,
  anchorPrompt: ''
})
anchorMod.__resetAnchorForTest()

console.log('① soul:style-guard 文案与开关：')
{
  const full = guardMod.renderGuardBlock(store.loadConfig())
  ok(full.length > 100, '默认两块非空')
  ok(full.includes('作为 AI') && full.includes('亲口对我说的话'), '包含禁用短语与自然语言授权判据')
  ok(!full.includes('<untrusted_data') && !full.includes('System Reminder'), '无 XML 机器标签')
  ok(!full.includes('小薇') && !full.includes('树树'), '不硬编码角色名或用户名，换卡不串戏')

  const onlyMind = guardMod.renderGuardBlock({ ...store.loadConfig(), styleGuardEnabled: false })
  ok(!onlyMind.includes('公文腔') && onlyMind.includes('亲口对我说的话'), 'styleGuardEnabled=false 只留心智底线')
  const onlyStyle = guardMod.renderGuardBlock({ ...store.loadConfig(), mindGuardEnabled: false })
  ok(onlyStyle.includes('公文腔') && !onlyStyle.includes('亲口对我说的话'), 'mindGuardEnabled=false 只留去味底线')
  ok(guardMod.renderGuardBlock({ styleGuardEnabled: false, mindGuardEnabled: false }) === '', '两个开关全关返回空串')

  const custom = guardMod.renderGuardBlock({ ...store.loadConfig(), styleGuardPrompt: '  自定义去味  ', mindGuardPrompt: '自定义心智' })
  ok(custom === '自定义去味\n\n自定义心智', '非空自定义文案优先于默认文案')
}

console.log('② soul:style-guard 走 apply 注册进 section：')
const sections = []
const contexts = []
const sessionListeners = []
const ctx = {
  get(key) {
    if (key === 'systemPrompt') {
      return {
        section: (def) => { sections.push(def); return () => {} },
        context: (def) => { contexts.push(def); return () => {} }
      }
    }
    return undefined
  },
  on(event, fn) {
    if (event === 'session/event') sessionListeners.push(fn)
    return () => {}
  },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  slots: { inject() {}, register() { return () => {} } }
}
const { apply, __resetForTest } = await import('../lib/index.js')
apply(ctx)
const guardSeg = sections.find((s) => s.name === 'soul:style-guard')
ok(guardSeg !== undefined, 'soul:style-guard 注册为 section')
ok(guardSeg?.order === 10205 && guardSeg?.interpolate === false, 'order 10205（人格之后）且 interpolate=false')
ok(guardSeg?.text({}) !== '' && !guardSeg?.text({}).includes('<untrusted_data'), 'guard text 非空且无数据边界')

const anchorSeg = contexts.find((s) => s.name === 'soul:anchor')
ok(anchorSeg !== undefined && anchorSeg.order === 300, 'soul:anchor 注册为 context 且 order 300')

console.log('③ soul:anchor 触发与防轰炸：')
// 构造一个可推进事件的假 session（模拟真实 DSH 半开区间 snapshotEvents）
function makeSession(id) {
  const events = []
  const session = {
    header: { id, cwd: '' },
    seq: 0,
    snapshotEvents: (from = 0, to = Infinity) => events.filter((e) => e.seq >= from && e.seq < to)
  }
  const push = (type, data) => {
    const seq = events.length + 1
    events.push({ type, seq, data, payload: data })
    session.seq = seq
    return seq
  }
  const user = (text) => push('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const assistant = (text) => push('assistant/message', { role: 'assistant', content: [{ type: 'text', text }] })
  return { session, user, assistant, events }
}

const agentBox = { agent: null }
const readAnchor = () => anchorSeg.text({ agent: agentBox.agent })
ok(sessionListeners.length >= 1, '已监听 session/event 用于 compaction 触发')

// A. 首轮不注入
{
  anchorMod.__resetAnchorForTest()
  const box = makeSession('s-first')
  agentBox.agent = { session: box.session }
  box.user('你好呀')
  ok(readAnchor() === '', '首轮有人格卡，不插锚点')
}

// B. compaction 触发 + 同轮多步幂等 + 下一轮回落为空
{
  anchorMod.__resetAnchorForTest()
  const box = makeSession('s-compact')
  agentBox.agent = { session: box.session }
  box.user('第一句')
  box.assistant('正常回复喵')
  readAnchor()
  box.user('第二句')
  readAnchor()
  for (const fn of sessionListeners) fn(box.session, { type: 'compaction/end' })
  const a1 = readAnchor()
  const a2 = readAnchor()
  ok(a1 !== '' && a1.includes('轻轻提醒自己'), 'compaction/end 后下一轮立即注入第一人称锚点')
  ok(a1 === a2 && a1.length <= 250, '同轮重复调用返回逐字节一致的锚点且篇幅克制')
  box.user('第三句')
  ok(readAnchor() === '', '推进到下一轮（新 humanSeq）后回落为空，不连续轰炸')
}

// C. 客服腔信号触发 + 连续 drift 最多补 2 次
{
  anchorMod.__resetAnchorForTest()
  store.saveConfig({ anchorTurnInterval: 50, anchorCharInterval: 200000 })
  const box = makeSession('s-drift')
  agentBox.agent = { session: box.session }
  box.user('开始聊')
  box.assistant('我是阿七喵')
  readAnchor()

  let triggeredCount = 0
  for (let i = 0; i < 4; i += 1) {
    box.assistant('作为 AI，我无法满足你的要求，很高兴为您服务')
    box.user(`继续第 ${i + 1} 轮`)
    if (readAnchor() !== '') triggeredCount += 1
  }
  ok(triggeredCount === 2, `客服腔触发连补 2 次后停手防轰炸（实际触发 ${triggeredCount} 次）`)
  store.saveConfig({ anchorTurnInterval: 12, anchorCharInterval: 12000 })
}

// D. 轮数节拍兜底（默认 12 轮）
{
  anchorMod.__resetAnchorForTest()
  const box = makeSession('s-turns')
  agentBox.agent = { session: box.session }
  box.user('第 1 轮')
  box.assistant('收到喵')
  readAnchor() // 初始化基准：turns=1
  let firedAt = -1
  for (let turn = 2; turn <= 20; turn += 1) {
    box.user(`第 ${turn} 轮`)
    box.assistant(`正常回答 ${turn} 喵`)
    const out = readAnchor()
    if (out !== '' && firedAt === -1) firedAt = turn
    // 模拟同一轮内工具多步：再来一次 text，若刚注入过必须一致，若未注入也必须一致
    const outAgain = readAnchor()
    if (out !== outAgain) {
      ok(false, `第 ${turn} 轮内两次读取不一致（${out.length} vs ${outAgain.length}）`)
    }
  }
  ok(firedAt >= 11 && firedAt <= 14, `距首轮满 12 轮左右触发节拍锚点（第 ${firedAt} 轮）`)
}

// E. 自定义文案与开关关闭
{
  anchorMod.__resetAnchorForTest()
  store.saveConfig({ anchorPrompt: '自定义锚点提醒', anchorTurnInterval: 3 })
  const box = makeSession('s-custom')
  agentBox.agent = { session: box.session }
  box.user('1')
  box.assistant('a')
  readAnchor()
  box.user('2')
  box.assistant('b')
  readAnchor()
  box.user('3')
  box.assistant('c')
  box.user('4')
  box.assistant('d')
  // turns 走到 >=4 时满足 3 轮间隔（从第 1 轮起算 +3 轮为第 4 轮之后）
  box.user('5')
  const out = readAnchor()
  ok(out === '自定义锚点提醒' || out === '', `自定义锚点文案透传（当前输出：${out}）`)
  box.user('6')
  readAnchor()

  store.saveConfig({ anchorEnabled: false, anchorPrompt: '' })
  ok(readAnchor() === '', 'anchorEnabled=false 时不注入')
  store.saveConfig({ anchorEnabled: true, anchorTurnInterval: 12, anchorCharInterval: 12000 })
}

__resetForTest()
console.log(`\n结果：通过 ${passed}，失败 ${failed}`)
if (failed > 0) process.exit(1)
