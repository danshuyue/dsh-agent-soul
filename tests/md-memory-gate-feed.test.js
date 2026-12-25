/**
 * 角色工具门控 + 全局流水采集 + 素材预算 + purpose 不挖目标测试（2026-12-25）
 *
 * 钉住树树拍板的边界：
 *   ① gateSessionId（QQ 主会话）放行全部 4 个工具；excerptSessionId 放行 soul_diary/soul_memory；
 *      其余会话隐藏全部 4 个；gateSessionId 为空全员不限制；角色变化先释放旧 restrict 再挂新。
 *   ② 流水采集走全局 session/event 监听，与 gateSessionId 提示词门控解耦：
 *      非 QQ 会话注入段为空串，但它的流水照样进 JSONL（带 wd 和 sid）；去重、过滤子会话/思考块/机器来源；
 *      memoryEnabled=false 与 diaryEnabled=false 都照记流水，enabled=false 才不记。
 *   ③ budgetConversationRows 超预算时每个会话至少进一条，输出保持原始时间正序。
 *   ④ purpose 段驱动随时间衰减且不自动从记忆挖目标（目标只由 soul_goal 决定）。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'soul-gate-feed-test-'))
process.env.DSH_HOME = HOME

let passed = 0
let failed = 0
function ok(cond, name) {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`) }
  else { failed += 1; console.error(`  ✗ ${name}`) }
}
function eq(actual, expected, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, `${name}${same ? '' : `（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`}`)
}

const paths = await import('../lib/paths.js')
paths.ensureDirs()
const store = await import('../lib/store.js')
const md = await import('../lib/md-memory.js')
const { soulToolDenyList, installSoulToolGate, refreshSoulToolGate } = await import('../lib/host/session-gate.js')
const { budgetConversationRows } = await import('../lib/diary/budget.js')
const { readConversationRows } = await import('../lib/diary/feed.js')
const { todayKey } = await import('../lib/diary/completion.js')
const { BASE_DRIVES } = await import('../lib/purpose.js')

try {
  console.log('① soulToolDenyList 与 installSoulToolGate 角色门控：')
  {
    const QQ = 'sess-qq-main'
    const EX = 'sess-excerpt-diary'
    eq(soulToolDenyList(QQ, { gateSessionId: QQ, excerptSessionId: EX }), [], 'QQ 主会话不限制任何工具')
    eq([...soulToolDenyList(EX, { gateSessionId: QQ, excerptSessionId: EX })].sort(), ['soul_goal', 'soul_note'], '摘录会话只 deny soul_goal 与 soul_note')
    eq(soulToolDenyList('sess-other', { gateSessionId: QQ, excerptSessionId: EX }).sort(), ['soul_diary', 'soul_goal', 'soul_memory', 'soul_note'].sort(), '其它会话 deny 全部 4 个 soul 工具')
    eq(soulToolDenyList('sess-other', { gateSessionId: '', excerptSessionId: EX }), [], 'gateSessionId 为空时全员不限制')

    store.saveConfig({ enabled: true, gateSessionId: QQ, excerptSessionId: EX })

    const restrictCalls = []
    const releaseCalls = []
    const mkAgent = (id) => ({
      session: { header: { id } },
      ctx: {
        tools: {
          restrict({ deny }) {
            restrictCalls.push({ id, deny: [...deny] })
            const entry = { id, released: false }
            releaseCalls.push(entry)
            return () => { entry.released = true }
          }
        }
      }
    })
    const agentQQ = mkAgent(QQ)
    const agentEx = mkAgent(EX)
    const agentOther = mkAgent('sess-other-agent')
    const agents = [agentQQ, agentEx, agentOther]
    const listeners = {}
    const ctx = {
      get(key) { return key === 'agents' ? { list: () => agents } : undefined },
      on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return () => {} }
    }
    const disposeGate = installSoulToolGate(ctx, { note: () => {} })
    eq(restrictCalls.length, 2, '初始只有摘录会话与普通会话各挂 1 次 restrict（QQ 主会话不挂）')
    const exCalls1 = restrictCalls.filter((c) => c.id === EX).length
    for (const fn of listeners['agent/created'] ?? []) fn({ agent: agentEx })
    eq(restrictCalls.filter((c) => c.id === EX).length, exCalls1, '同一 agent 重复触发 agent/created 不重复挂 restrict')

    // 角色切换：把 QQ 改成普通会话（gateSessionId 换成别的），原 QQ 要补上限制，原摘录保持摘录限制
    store.saveConfig({ gateSessionId: 'sess-new-qq', excerptSessionId: 'sess-new-ex' })
    refreshSoulToolGate()
    eq(restrictCalls.filter((c) => c.id === QQ).length, 1, 'QQ 会话被取消特权后补挂了 1 次限制')
    eq(restrictCalls.filter((c) => c.id === EX).length, 2, '摘录角色换成新会话后，旧摘录会话被改挂为全量限制')
    ok(releaseCalls.filter((c) => c.released).length >= 1, '角色变化前先释放了旧 restrict')
    disposeGate()
    ok(releaseCalls.every((c) => c.released), '卸载门控时释放全部剩余 restrict')
  }

  console.log('\n② 全局 session/event 流水采集与提示词门控解耦：')
  {
    const QQ = 'sess-qq-main'
    store.saveConfig({ enabled: true, memoryEnabled: true, diaryEnabled: false, gateSessionId: QQ, excerptSessionId: '', purposeEnabled: false, moodEnabled: false, notesEnabled: false })
    const listeners = {}
    const contextSegments = []
    const ctx = {
      get(key) {
        if (key === 'tools') return { register: () => () => {} }
        if (key === 'webServer') return { register: () => {} }
        if (key === 'systemPrompt') return { context: (s) => { contextSegments.push(s); return () => {} } }
        return undefined
      },
      on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return () => {} },
      effect(fn) { return fn() },
      slots: { inject() {}, register() { return () => {} } }
    }
    const mod = await import('../lib/index.js')
    mod.apply(ctx)
    const emit = (session, event) => { for (const fn of listeners['session/event'] ?? []) fn(session, event) }

    const nonQqWd = join(HOME, 'workspace-c')
    const nonQqSession = { header: { id: 'sess-from-workspace-c', cwd: nonQqWd } }
    const evUser = (seq, text, extra = {}) => ({ type: 'user/message', seq, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, ...extra })

    // diaryEnabled:false + 非 gateSessionId 会话：流水仍然落盘
    emit(nonQqSession, evUser(1, '在另一个工作区讨论了锂电池均衡电路方案'))

    // 同 (sid, seq) 再发一次 → 去重不落第二遍
    emit(nonQqSession, evUser(1, '在另一个工作区讨论了锂电池均衡电路方案'))

    // 子会话 / 注入来源 / 助手 reasoning 过滤
    emit({ header: { id: 'sub-sess-1', origin: 'subagent', cwd: nonQqWd } }, evUser(2, '子代理内部消息不该进主日记流水'))
    emit(nonQqSession, evUser(3, '［心情：开心］', { data: { role: 'user', source: { kind: 'soul-tone' }, content: [{ type: 'text', text: '［心情：开心］' }] } }))
    emit(nonQqSession, {
      type: 'assistant/message', seq: 4, time: Date.now(),
      data: { message: { content: [{ type: 'reasoning', text: '秘密内心推理过程XYZ' }, { type: 'text', text: '均衡电路可以用被动均衡电阻方案' }] } }
    })

    const rows = readConversationRows(todayKey(Date.now()), 0)
    const mine = rows.filter((r) => r.sid === 'sess-from-workspace-c')
    eq(mine.length, 2, 'diaryEnabled=false 且非 QQ 会话仍记流水（user 1 条去重 + assistant 1 条）')
    ok(mine[0]?.wd === nonQqWd, '流水行记录来源工作区 wd')
    ok(mine.some((r) => r.role === 'assistant' && r.text.includes('被动均衡电阻') && !r.text.includes('秘密内心推理过程XYZ')), 'assistant 只收 text 块，不收 reasoning 思考块')
    ok(!rows.some((r) => r.sid === 'sub-sess-1'), '子代理会话流水被过滤')
    ok(!rows.some((r) => String(r.text).includes('［心情：开心］')), 'soul-tone 注入来源不算人话不进流水')

    // memoryEnabled=false 也照记
    store.saveConfig({ memoryEnabled: false })
    emit(nonQqSession, evUser(5, '关掉记忆注入后这句也应该被采集'))
    eq(readConversationRows(todayKey(Date.now()), 0).filter((r) => r.sid === 'sess-from-workspace-c').length, 3, 'memoryEnabled=false 时全局流水照记')

    // 提示词门控与流水门控解耦：非 QQ 会话记忆段返回空串，QQ 会话正常注入
    store.saveConfig({ memoryEnabled: true })
    const memSeg = contextSegments.find((s) => s.name === 'soul:memory')
    ok(memSeg !== undefined, '找到了 soul:memory 段')
    md.writeMemoryEntry({ cwd: nonQqWd, topic: '测试', text: '非 QQ 工作区的一条记忆内容' })
    const fakeAgent = (sid, cwd) => ({
      session: {
        header: { id: sid, cwd }, seq: 10, firstLiveSeq: 0,
        snapshotEvents: () => [{ type: 'user/message', seq: 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记忆内容' }] } }]
      }
    })
    eq(memSeg.text({ agent: fakeAgent('sess-not-qq', nonQqWd) }), '', 'gateSessionId 开启时非 QQ 会话提示词注入为空')
    ok(memSeg.text({ agent: fakeAgent(QQ, nonQqWd) }).includes('非 QQ 工作区的一条记忆内容'), 'QQ 主会话正常拿到记忆注入')

    // enabled=false 彻底不记
    store.saveConfig({ enabled: false })
    emit(nonQqSession, evUser(6, 'enabled=false 时这条绝不该出现'))
    eq(readConversationRows(todayKey(Date.now()), 0).filter((r) => r.sid === 'sess-from-workspace-c').length, 3, 'enabled=false 时全局流水也停止')

    // 复盘白名单来自流水 wd：上面非 QQ 会话的 wd 应当自动进入 excerptAllowedSet
    // 这里通过 excerptSessionId 会话 + targetCwd 实测一次（不依赖手动 setExcerptAllowedCwds）
    store.saveConfig({ enabled: true, excerptSessionId: 'sess-excerpt-auto' })
    const { registerMemoryTool } = await import('../lib/tool.js')
    let memDef = null
    registerMemoryTool({ tools: { register: (d) => { memDef = d; return () => {} } } })
    const autoReview = await memDef.execute(
      { action: 'write', topic: '复盘', text: '复盘会话从流水 wd 自动获得权限补记一条', targetCwd: nonQqWd },
      { agent: { session: { header: { id: 'sess-excerpt-auto', cwd: join(HOME, 'ws-excerpt-cwd') } } } }
    )
    eq(autoReview.ok, true, '流水里出现过的 wd 自动进入复盘 targetCwd 白名单')
    mod.__resetForTest?.()
  }

  console.log('\n③ budgetConversationRows 超预算每会话保底且时间正序：')
  {
    const base = Date.now() - 10_000
    const rows = []
    let seqIdx = 0
    // 3 个会话交替穿插时间线（工作区 W1 两个会话、W2 一个会话）
    for (let round = 0; round < 4; round += 1) {
      for (const [wd, sid, tag] of [['D:/ws1', 's1', '会话甲'], ['D:/ws1', 's2', '会话乙'], ['D:/ws2', 's3', '会话丙']]) {
        seqIdx += 1
        rows.push({ t: base + seqIdx * 1000, role: 'user', text: `${tag}第${round}轮标记R${seqIdx}：` + '长正文'.repeat(25), sid, wd })
      }
    }
    const budgeted = budgetConversationRows(rows, 700)
    ok(budgeted.length > 0 && budgeted.length < budgetConversationRows(rows, 0).length, '超预算时确实做了裁剪')
    const pickedMarkers = [...budgeted.matchAll(/标记R(\d+)/g)].map((m) => Number(m[1]))
    const sessionsHit = new Set()
    for (const m of pickedMarkers) {
      // 每轮 3 条顺序为 会话甲(R%3==1)、会话乙(R%3==2)、会话丙(R%3==0)
      sessionsHit.add(m % 3)
    }
    eq(sessionsHit.size, 3, `3 个会话每个都至少进素材（命中会话组 ${sessionsHit.size}/3）`)
    let perGroupAscending = true
    for (const block of budgeted.split('### 对话 ').slice(1)) {
      const ms = [...block.matchAll(/标记R(\d+)/g)].map((x) => Number(x[1]))
      for (let i = 1; i < ms.length; i += 1) if (ms[i] <= ms[i - 1]) perGroupAscending = false
    }
    ok(perGroupAscending && pickedMarkers.length >= 3, '选中条目在各会话分组内保持原始时间正序，分组头完整')
    eq(budgetConversationRows([], 500), '', '空输入返回空串')
  }

  console.log('\n④ purpose 段：驱动时间衰减、绝不从记忆自动挖目标：')
  {
    store.saveConfig({ enabled: true, purposeEnabled: true, situationEnabled: false })
    const wsP = join(HOME, 'ws-purpose-check')
    md.writeMemoryEntry({ cwd: wsP, topic: '承诺', text: '树树说下次一起把补历史功能补完，别忘了答应我' })
    const st = store.purposeState()
    st.goals = []
    st.drives = { ...BASE_DRIVES, curiosity: 1 }
    st.drivesAt = Date.now() - 16 * 3600_000 // 16 小时前（半衰期 8h）
    store.savePurposeState(st)

    const contexts = []
    const ctxP = {
      get(key) {
        if (key === 'systemPrompt') return { context: (d) => { contexts.push(d); return () => {} } }
        if (key === 'tools') return { register: () => () => {} }
        return undefined
      },
      effect(fn) { return fn() },
      slots: { inject() {} }
    }
    const { registerPurposeSegment, __resetPurposeDriveClockForTest } = await import('../lib/host/runtime/segment-purpose.js')
    __resetPurposeDriveClockForTest()
    registerPurposeSegment(ctxP, { context: (d) => { contexts.push(d); return () => {} } }, null, store.loadConfig())
    const purposeSeg = contexts.find((d) => d.name === 'soul:purpose')
    ok(purposeSeg !== undefined, 'purpose 段已注册')
    purposeSeg.text({ agent: { session: { header: { id: 'sess-purpose', cwd: wsP }, seq: 1, firstLiveSeq: 0, snapshotEvents: () => [] } } })

    const after = store.purposeState()
    eq(after.goals.length, 0, '记忆里有承诺句式但 purpose.goals 仍为 0（不自动挖目标，只由 soul_goal 决定）')
    ok(after.drives.curiosity < 1 && after.drives.curiosity >= BASE_DRIVES.curiosity - 1e-6, `curiosity 向基线衰减（1 → ${after.drives.curiosity.toFixed(3)}）`)
    ok(Date.now() - after.drivesAt < 5000, 'drivesAt 被推进到本轮计算时间')
    void existsSync; void readdirSync
  }
} catch (error) {
  failed += 1
  console.error(`✗ 测试抛异常：${error?.stack ?? error}`)
} finally {
  rmSync(HOME, { recursive: true, force: true })
}

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
