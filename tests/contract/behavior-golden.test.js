/**
 * 契约门禁 ③：行为 golden（2026-12-25 md 记忆口径）
 *
 * 用固定时钟 + 固定 cwd 的 md 文件，跑 md 索引维护、索引块渲染、关键词检索、
 * 内容哈希签名、摘录拼装（含复盘段）与目的驱动衰减，把输出序列化成 sha256 冻起来。
 * 每批重构后哈希必须逐字节一致；主动更新用 SOUL_UPDATE_SNAPSHOT=1 + SOUL_SNAPSHOT_REASON。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { requireSnapshotReason } from './snapshot-policy.mjs'

process.env.TZ = 'UTC'
if (!process.env.DSH_HOME) process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'soul-golden-'))
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const imp = (p) => import(pathToFileURL(join(root, 'lib', p)).href)
const snapshotFile = join(root, 'tests', 'contract', 'behavior-golden.json')

let passed = 0
let failed = 0
function ok(condition, name) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`) }
  else { failed += 1; console.error(`  ✗ ${name}`) }
}

const mdMem = await imp('md-memory.js')
const diary = await imp('diary.js')
const mood = await imp('mood.js')
const store = await imp('store.js')
const purpose = await imp('purpose.js')
const { redact } = await imp('redact.js')

const NOW = Date.parse('2026-11-05T12:00:00Z')
const cfg = store.normalizeConfig({})
const cwd = join(process.env.DSH_HOME, 'golden-ws')
rmSync(cwd, { recursive: true, force: true })
mkdirSyncSafe(cwd)
function mkdirSyncSafe(d) { mdMem.writeMemoryFile(d, '临时占位.md', '# 临时\n\n- 占位行\n') }

mdMem.writeMemoryFile(cwd, '学业.md', '# 学业\n\n- 树树在学 STM32 嵌入式\n- 他参加了工创赛新能源小车\n- 今天聊了蓝桥杯嵌入式赛道\n')
mdMem.writeMemoryFile(cwd, '偏好.md', '# 偏好\n\n- 树树喜欢用 Arduino IDE 和 Keil\n- 薇薇会写日记和记忆\n')
mdMem.writeMemoryFile(cwd, '_index.md', '# 记忆索引\n\n## 置顶常驻\n- 树树的长期目标：嵌入式工程师\n\n## 主题索引\n- [学业](学业.md) — 学习与竞赛安排\n- [偏好](偏好.md) — 工具偏好\n')

const sigBeforeEdit = mdMem.memorySignature(cwd)
appendFileSync(join(cwd, 'memory-md', '偏好.md'), '- 外部手改追加的一行\n', 'utf8')
const sigAfterEdit = mdMem.memorySignature(cwd)

// 索引维护 golden：补漏 + 清死指针，不动模型已有措辞
mdMem.writeMemoryFile(cwd, '_index.md', '# 记忆索引\n\n## 置顶常驻\n- 树树的长期目标：嵌入式工程师\n\n## 主题索引\n- [学业](学业.md) — 我自己写的学业指针\n- [幽灵](幽灵.md) — 死指针\n')
mdMem.maintainIndex(cwd)
const maintainedIndex = mdMem.readMemoryFile(cwd, '_index.md').text

const behavior = {
  renderIndexBlock: mdMem.renderMemoryIndexBlock(cwd, { query: 'STM32 嵌入式', maxChars: 2000, includeRelated: true, memoryRecallTopK: 3 }),
  renderIndexCapped: mdMem.renderMemoryIndexBlock(cwd, { query: '蓝桥杯', maxChars: 400 }),
  readByKeyword: mdMem.readMemory(cwd, 'STM32 嵌入式'),
  relatedLines: mdMem.relatedLines(cwd, '蓝桥杯 嵌入式赛道', { limit: 3 }),
  signatureChangedByHandEdit: sigBeforeEdit !== sigAfterEdit,
  maintainedIndex,
  composeExcerpt: diary.composeExcerptMessage(cfg, '2026-11-05', '今天聊了 STM32 和摘录', {
    situation: ['11 月·秋'],
    recentExcerpts: [{ date: '2026-11-04', lines: ['昨天聊了蓝桥杯'] }],
    reviewCwds: ['D:/golden-workspace']
  }),
  purposeDrives: purpose.deriveDrives({ drives: { ...purpose.BASE_DRIVES, curiosity: 1 }, drivesAt: NOW - 8 * 3600_000, now: NOW, materials: [] }),
  redactSample: redact('卡号 6222020200112233445 手机号 13800138000'),
  moodDigestEmpty: mood.moodDigest([], { since: 0, until: 0 })
}

const serialized = JSON.stringify(behavior)
const hash = createHash('sha256').update(serialized).digest('hex')

console.log('行为 golden（md 口径）：')
ok(serialized.length > 500, `golden 输出有实质内容（${serialized.length} 字符）`)
console.log(`  · sha256 ${hash}`)

if (!existsSync(snapshotFile) && process.env.SOUL_UPDATE_SNAPSHOT !== '1') {
  ok(false, `基线文件存在（${relative(root, snapshotFile)} 缺失时不许静默重建；首次生成请显式 SOUL_UPDATE_SNAPSHOT=1）`)
} else if (!existsSync(snapshotFile) || process.env.SOUL_UPDATE_SNAPSHOT === '1') {
  const existed = existsSync(snapshotFile)
  if (existed) requireSnapshotReason(root, 'behavior-golden.json')
  writeFileSync(snapshotFile, `${JSON.stringify({ hash, length: serialized.length, cases: Object.keys(behavior).sort() }, null, 2)}\n`, 'utf8')
  console.log(`  · 已${existed ? '更新' : '生成'}快照：${relative(root, snapshotFile)}`)
} else {
  const expected = JSON.parse(readFileSync(snapshotFile, 'utf8'))
  ok(expected.hash === hash, `哈希与基线一致（基线 ${String(expected.hash).slice(0, 16)}…）`)
  ok(expected.length === serialized.length, `输出长度一致（${serialized.length}）`)
  ok(JSON.stringify(expected.cases) === JSON.stringify(Object.keys(behavior).sort()), '覆盖的行为项集合不变')
}

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
