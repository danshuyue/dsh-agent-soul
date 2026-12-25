/**
 * 契约回归 · 写盘失败不能报成功（2026-12-25 md 记忆口径）
 *
 * 注入 atomicWrite 失败（等价磁盘满 / 权限丢失），验证：
 *   ① 正常 md 写入落盘；② 底层写入函数看见失败并带回原因；
 *   ③ soul_memory 工具对外回 ok:false；④ 原文件逐字节未损坏；⑤ 恢复后可重试成功。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOME = mkdtempSync(join(tmpdir(), 'soul-probe-write-'))
process.env.DSH_HOME = HOME

const imp = (p) => import(pathToFileURL(join(root, 'lib', p)).href)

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

try {
  mkdirSync(join(HOME, 'agents'), { recursive: true })
  const mdMem = await imp('md-memory.js')
  const { registerMemoryTool } = await imp('tool.js')
  const { __setAtomicWriteFailureForTest } = await imp('paths.js')

  const cwd = join(HOME, 'ws-probe')
  const topicFile = join(cwd, 'memory-md', '日常.md')
  const diskText = () => (existsSync(topicFile) ? readFileSync(topicFile, 'utf8') : '')

  let def = null
  registerMemoryTool({ tools: { register: (d) => { def = d; return () => {} } } })
  ok(typeof def?.execute === 'function', 'soul_memory 工具注册成功')

  console.log('\n① 对照组：正常写入必须落盘')
  const normal = await def.execute({ action: 'write', topic: '日常', text: '对照组：一条正常的记忆' }, { cwd })
  eq(normal.ok, true, '工具回 ok:true')
  ok(diskText().includes('对照组：一条正常的记忆'), '磁盘主题文件里有这 1 条记录')

  console.log('\n② 注入写盘失败（模拟磁盘满 / 权限丢失）')
  const beforeFault = diskText()
  __setAtomicWriteFailureForTest(() => ({ ok: false, error: '模拟磁盘满（探针注入）' }))

  const direct = mdMem.writeMemoryEntry({ cwd, topic: '日常', text: '底层直写的一条' })
  eq(direct.ok, false, '底层 writeMemoryEntry 能看见失败')
  ok(String(direct.error ?? direct.reason).includes('模拟磁盘满'), '失败原因带得回来')

  console.log('\n③ 对外链路不能骗调用方')
  const viaTool = await def.execute({ action: 'write', topic: '日常', text: '写盘失败时这条绝不能被报成记住了（工具层）' }, { cwd })
  eq(viaTool.ok, false, '★ soul_memory 工具回 ok:false（不再说「记住了」）')

  console.log('\n④ 数据不能被半截写污染')
  eq(diskText(), beforeFault, '磁盘文件逐字节未变（失败写入没有落盘、没有截断）')

  console.log('\n⑤ 恢复后可重试')
  __setAtomicWriteFailureForTest(null)
  const retried = await def.execute({ action: 'write', topic: '日常', text: '恢复后重试的一条' }, { cwd })
  eq(retried.ok, true, '恢复后工具写入成功')
  ok(diskText().includes('恢复后重试的一条') && diskText().includes('对照组'), '新条目落盘且旧条目还在')
} catch (error) {
  failed += 1
  console.error(`  ✗ 探针执行抛异常：${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`)
} finally {
  const { __setAtomicWriteFailureForTest } = await imp('paths.js')
  __setAtomicWriteFailureForTest(null)
  rmSync(HOME, { recursive: true, force: true })
  console.log('\n收尾：')
  ok(!existsSync(HOME), '临时 DSH_HOME 已清理')
}

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
