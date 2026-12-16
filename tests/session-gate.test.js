/**
 * session-gate.test.js —— soul 工具与提示词可按会话限定（2026-12-16）
 *
 * 钉五件事：
 *   1. 默认 gateSessionId 为空 → 所有会话放行（开源默认行为不变）；
 *   2. 配置 gateSessionId 后，只有那个会话放行；
 *   3. systemPrompt 注册口包一层后，非指定会话返回空串且不执行原 text 的副作用；
 *   4. 非指定 agent 挂上 deny 全部 soul 工具的限制，卸载时清理；
 *   5. 配置保存后 refreshSoulToolGate() 会重算已有 agent 的限制（新增/取消都会生效）。
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sandbox = mkdtempSync(join(tmpdir(), 'soul-gate-test-'))
process.env.DSH_HOME = sandbox
mkdirSync(join(sandbox, 'agents', 'memory', 'projects'), { recursive: true })

const store = await import('../lib/store.js')
const {
  SOUL_TOOL_NAMES,
  isSoulSessionContext,
  gateSoulSystemPrompt,
  installSoulToolGate,
  refreshSoulToolGate
} = await import('../lib/host/session-gate.js')

let passed = 0
let failed = 0
function ok(cond, name) {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`) }
  else { failed += 1; console.error(`  ✗ ${name}`) }
}
function eq(actual, expected, name) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${name}（实际 ${JSON.stringify(actual)}）`)
}

store.saveConfig({ gateSessionId: '' })
const TARGET = 'session-gate-test-target'
const targetContext = { session: { header: { id: TARGET } } }
const targetAgentContext = { agent: { session: { header: { id: TARGET } } } }
const otherContext = { session: { header: { id: 'session-gate-test-other' } } }
const otherAgentContext = { agent: { session: { header: { id: 'session-gate-test-other' } } } }

console.log('① 默认配置：不限定会话（开源默认行为）：')
eq(isSoulSessionContext(targetContext), true, '默认配置下指定会话放行')
eq(isSoulSessionContext(otherContext), true, '默认配置下其他会话也放行')
eq(isSoulSessionContext({}), true, '无 session id 的装配上下文放行')

console.log('\n② 配置 gateSessionId 后：')
store.saveConfig({ gateSessionId: TARGET })
eq(isSoulSessionContext(targetContext), true, 'session 形式：配置的会话放行')
eq(isSoulSessionContext(targetAgentContext), true, 'agent.session 形式：配置的会话放行')
eq(isSoulSessionContext(otherContext), false, 'session 形式：其他会话拦截')
eq(isSoulSessionContext(otherAgentContext), false, 'agent.session 形式：其他会话拦截')
eq(isSoulSessionContext({}), true, '无 session id 的装配上下文不误伤')

console.log('\n③ systemPrompt 门控：')
{
  const calls = { text: 0 }
  const captured = []
  const raw = {
    context: (def) => { captured.push({ kind: 'context', def }); return () => {} },
    section: (def) => { captured.push({ kind: 'section', def }); return () => {} }
  }
  const gated = gateSoulSystemPrompt(raw)
  gated.context({ name: 'soul:test-context', order: 1, text: () => { calls.text += 1; return 'BODY' } })
  gated.section({ name: 'soul:test-section', order: 2, text: () => { calls.text += 1; return 'BODY' } })
  const ctxDef = captured.find((x) => x.def.name === 'soul:test-context').def
  const secDef = captured.find((x) => x.def.name === 'soul:test-section').def
  eq(ctxDef.text(otherContext), '', '非指定会话的 context 返回空串')
  eq(secDef.text(otherContext), '', '非指定会话的 section 返回空串')
  eq(calls.text, 0, '非指定会话不执行原 text（副作用不跑）')
  eq(ctxDef.text(targetContext), 'BODY', '指定会话的 context 原样返回')
  eq(secDef.text(targetAgentContext), 'BODY', '指定会话的 section 原样返回')
  eq(calls.text, 2, '指定会话才执行原 text')

  const contextOnly = gateSoulSystemPrompt({ context: () => () => {} })
  ok(typeof contextOnly.section !== 'function', '原宿主没有 section 时不伪造')
}

function makeAgent(id) {
  const applied = []
  const disposed = []
  const tools = {
    restrict(filter) {
      applied.push(filter)
      let off = false
      return () => {
        if (off) return
        off = true
        disposed.push(filter)
      }
    }
  }
  const ctx = {
    tools,
    effect(fn) { return fn() },
    on() { return () => {} }
  }
  return { id, session: { header: { id } }, ctx, applied, disposed }
}

function makeHost(initialAgents = []) {
  const handlers = new Map()
  const ctx = {
    get(key) { return key === 'agents' ? { list: () => initialAgents } : undefined },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name) }
  }
  return { ctx, emit(name, payload) { handlers.get(name)?.(payload) } }
}

console.log('\n④ 工具门控：')
{
  const target = makeAgent(TARGET)
  const other = makeAgent('session-gate-test-other')
  const host = makeHost([target, other])
  const dispose = installSoulToolGate(host.ctx)

  eq(target.applied, [], '指定会话不挂工具限制')
  ok(other.applied.length === 1, '已存活的其他 agent 挂上限制')
  ok(SOUL_TOOL_NAMES.every((n) => other.applied[0]?.deny?.includes(n)), 'deny 覆盖全部 soul 工具')

  const createdTarget = makeAgent(TARGET)
  const createdOther = makeAgent('session-gate-test-created')
  host.emit('agent/created', { agent: createdTarget })
  host.emit('agent/created', { agent: createdOther })
  eq(createdTarget.applied, [], '之后创建的指定会话不挂限制')
  ok(createdOther.applied.length === 1, '之后创建的其他 agent 自动挂限制')

  dispose()
  ok(other.disposed.length === 1, '卸载时已有 agent 的限制被移除')
  ok(createdOther.disposed.length === 1, '卸载时新建 agent 的限制被移除')
}

console.log('\n⑤ 配置保存后刷新已有 agent：')
{
  store.saveConfig({ gateSessionId: '' })
  const other = makeAgent('session-gate-test-refresh')
  const host = makeHost([other])
  const dispose = installSoulToolGate(host.ctx)
  eq(other.applied.length, 0, 'gateSessionId 为空时不挂限制')
  store.saveConfig({ gateSessionId: TARGET })
  refreshSoulToolGate()
  ok(other.applied.length === 1, '配置限定会话后刷新：已有 agent 被加上限制')
  store.saveConfig({ gateSessionId: '' })
  refreshSoulToolGate()
  ok(other.disposed.length === 1, '清空限定会话后刷新：已有 agent 的限制被移除')
  dispose()
}

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
