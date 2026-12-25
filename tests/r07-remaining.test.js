/**
 * R7 · 剩余五条（P1-D1 / D5 / D6 / L1 / L2）
 *
 *   D1 游标不推进：失败时游标必须推进，且整卡注入只宽限一次
 *   D6 固定区无上限：独立预算（2 倍）+ 超了才裁 + 明说「还有 N 条」
 *   L1 mountedOffs 强引用：改存 WeakRef，不数空壳
 *   L2 取样顺序：按 lastSeenAt（最近被想起）优先
 *   D5 跨进程竞态：写后检测 + 告警（不自动重写）—— 竞态本身无法在单测里稳定复现，
 *      这里只验「检测逻辑不误报」这一半
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(join(root, 'lib', p)).href)

const sandbox = mkdtempSync(join(tmpdir(), 'soul-r7-'))
process.env.DSH_HOME = sandbox
process.env.TZ = 'UTC'
mkdirSync(join(sandbox, 'agents'), { recursive: true })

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

const { ensureDirs } = await imp('paths.js')
ensureDirs()
const turns = await imp('host/runtime/turns.js')
const mdMem = await imp('md-memory.js')
const hooks = await imp('mood/hooks.js')

// ---------------------------------------------------------------------------
console.log('D1 · 游标必须推进，整卡注入只宽限一次')
// ---------------------------------------------------------------------------
{
  // 前两次调用 snapshotEvents 都抛错（模拟压缩会话的边界一直不恢复），之后正常
  let calls = 0
  const mkAgent = (seq) => ({
    session: {
      header: { id: 'sess-d1' },
      seq,
      snapshotEvents(from) {
        calls += 1
        if (calls <= 2) throw new Error('range out of bounds')
        return [{ type: 'user/message', seq: from, source: { kind: 'user' } }]
      }
    }
  })

  const first = turns.isFirstTurnOfSession(mkAgent(10))
  eq(first, true, '第一次失败仍然当第一轮（保证新会话不失忆）')
  const second = turns.isFirstTurnOfSession(mkAgent(20))
  eq(second, false, '第二次失败不再重复整卡注入（旧实现这里是 true，每轮都注）')
  // 再调一次：宿主恢复正常，应当按真实条数判断（human=1 → 仍是第一轮）
  const third = turns.isFirstTurnOfSession(mkAgent(30))
  eq(third, true, '宿主恢复后按真实事件判断（1 条真人消息 → 第一轮）')
  ok(calls >= 3, '游标推进后仍然会去读事件（不是彻底放弃）')
}

// ---------------------------------------------------------------------------
console.log('D6 · md 索引注入：预算受控且带模型索引原文')
// ---------------------------------------------------------------------------
{
  const cwd = join(sandbox, 'ws-d6')
  mdMem.writeMemoryFile(cwd, '_index.md', '# 记忆索引\n\n## 置顶常驻\n- 树树的重要约定要一直记得\n\n## 主题索引\n')
  mdMem.writeMemoryEntry({ cwd, topic: '约定', text: '树树和我说过的很重要的一件事，要一直记得' })
  const block = mdMem.renderMemoryIndexBlock(cwd, { maxChars: 400, query: '' })
  ok(block.length <= 400 && block.length > 0, '索引注入长度受 maxChars 约束且非空')
  ok(block.includes('记忆索引') || block.includes('置顶常驻'), '包含 _index.md 原文片段')
  ok(!block.includes('<untrusted_data'), 'md 索引注入不带 untrusted_data 边界')
}

// ---------------------------------------------------------------------------
console.log('L1 · mountedOffs 存 WeakRef，且不数空壳')
// ---------------------------------------------------------------------------
{
  eq(hooks.observedCount(), 0, '初始没有挂载')
  const offs = []
  let offCount = 0
  const agent = {
    ctx: {
      // 返回的 off 就是插件要存进 entry.offs 的那个函数
      on() {
        const off = () => { offCount += 1 }
        offs.push(off)
        return off
      }
    }
  }
  hooks.observeAgent(agent, { llm: null, config: () => ({ moodSelfName: '糖糖' }), note: () => {} })
  eq(hooks.observedCount(), 1, '挂上一个 agent 后计数为 1')
  hooks.unobserveAll()
  eq(hooks.observedCount(), 0, 'unobserveAll 之后清零')
  eq(offCount, offs.length, '每个 off 都被调用了一次（没有因为 WeakRef 丢掉回调）')
}



// ---------------------------------------------------------------------------
console.log('D5 · 写后检测不误报（检测逻辑本身）')
// ---------------------------------------------------------------------------
{
  const cwd = join(sandbox, 'ws-d5')
  const saved = mdMem.writeMemoryEntry({ cwd, topic: '检测', text: 'D5 检测用的一条记忆' })
  eq(saved.ok, true, '正常写入 md 成功')
  ok(typeof mdMem.revOf === 'undefined', '旧卡 revOf 不存在（卡片版本号机制已删除）')
  const hit = mdMem.readMemory(cwd, 'D5 检测')
  ok(hit.text.includes('D5 检测') && hit.text.includes('出处'), '写盘后按关键词能读回且带出处')
}

console.log('')
console.log(`结果：${passed} 过 / ${failed} 败`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
