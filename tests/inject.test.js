/**
 * 注入改造测试（P1，2026-10-30）：node tests/inject.test.js
 *
 * 守四件事：
 *   ① 配置：memoryRecall 默认开、topK 默认 5、注入预算默认 2000，且默认值只有一处；
 *   ② 中文 bigram 召回：整句切词召回不到的「蓝桥杯嵌入式」，改完能召回；
 *   ③ 排序：清晰度低但命中的琐事，不能翻到持久事实前面；
 *   ④ 开关等价性：memoryRecall:false 的输出与旧路径（renderMemoryBlock）逐字节一致，
 *      且旧模式在内容上是新模式（固定区 + 相关区）的超集。
 *
 * 数据全部落在临时 DSH_HOME，不碰真实的 ~/.dsh。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
function ok(condition, name) {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${name}`)
  } else {
    failed += 1
    console.error(`  ✗ ${name}`)
  }
}
function eq(actual, expected, name) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, `${name}${same ? '' : `（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`}`)
}

const sandbox = mkdtempSync(join(tmpdir(), 'soul-inject-'))
process.env.DSH_HOME = sandbox
mkdirSync(join(sandbox, 'agents', 'memory', 'projects'), { recursive: true })

const store = await import('../lib/store.js')
const extract = await import('../lib/event-text.js')
const mdMem = await import('../lib/md-memory.js')
const { DEFAULTS } = await import('../lib/config-defaults.js')
const { normalizeConfig } = store

console.log('配置默认值（2026-10-30）：')
{
  const cfg = normalizeConfig({})
  eq(cfg.memoryRecall, true, 'memoryRecall 默认开')
  eq(cfg.memoryRecallTopK, 5, 'memoryRecallTopK 默认 5（2026-12-16 整改：3 → 5）')
  eq(cfg.injectMaxChars, 2000, '注入预算默认 2000（2026-12-16 整改：3200 → 2000）')
  eq(cfg.memoryRelatedLineMax, 64, '相关区每行默认 64 字')
  eq(cfg.memoryFixedMaxChars, 1400, '固定区默认预算 1400 字')
  eq(cfg.memoryBackfillMaxChars, 300, '回填默认预算 300 字')
  eq(cfg.memoryRecentGapMinutes, 30, '「最近」再注入间隔默认 30 分钟')
  eq(cfg.memoryRecentInjectMaxChars, 600, '「最近」独立预算默认 600 字')
  eq(normalizeConfig({ memoryRecall: false }).memoryRecall, false, 'memoryRecall 能关')
  eq(normalizeConfig({ memoryRecall: 'yes' }).memoryRecall, false, '非 true 的布尔值一律归 false（不吃字符串）')
  eq(normalizeConfig({ memoryRecallTopK: 0 }).memoryRecallTopK, 1, 'topK 下限 1')
  // 2026-11-10 R20-B/M4：区间与 middleware 的 NUMBER_RANGES [1,20] 统一（原来这里 1~50，两处夹取不一致）
  eq(normalizeConfig({ memoryRecallTopK: 999 }).memoryRecallTopK, 20, 'topK 上限 20（与 NUMBER_RANGES 统一）')
  eq(store.DEFAULT_CONFIG.injectMaxChars, DEFAULTS.injectMaxChars, '预算默认值只有一处（store 引用 memory.DEFAULTS）')
}

console.log('md 关键词检索（整词 + 中文二字滑窗）：')
{
  const cwd = join(sandbox, 'ws-recall-md')
  mdMem.writeMemoryEntry({ cwd, topic: '竞赛', text: '树树想明年打蓝桥杯嵌入式赛道试试' })
  mdMem.writeMemoryEntry({ cwd, topic: '硬件', text: '树树的电脑是 ThinkPad，装的是 VS Code' })
  mdMem.writeMemoryEntry({ cwd, topic: '饮食', text: '今天晚饭是牛肉丸子汤' })

  const r1 = mdMem.readMemory(cwd, '蓝桥杯嵌入式')
  ok(r1.items.length >= 1 && r1.items[0].text.includes('蓝桥杯'), '中文查询命中蓝桥杯条目')
  ok(r1.text.includes('出处：竞赛.md'), 'readMemory 文本带出处文件名')
  eq(mdMem.readMemory(cwd, 'ThinkPad').items.length, 1, '拉丁词 ThinkPad 命中对应条目')
  eq(mdMem.readMemory(cwd, '').items.length, 0, '空查询返回空')
  eq(mdMem.relatedLines(cwd, '完全不相关的词组合zzz').length, 0, '无关查询相关区为空')
}

console.log('md 索引注入与相关区开关（2026-12-25 口径）：')
{
  const cwd = join(sandbox, 'proj-inject-md')
  mdMem.writeMemoryEntry({ cwd, topic: '仓库约定', text: '这个仓库用 pnpm，别用 npm 装依赖' })
  mdMem.writeMemoryEntry({ cwd, topic: '竞赛', text: '树树说蓝桥杯要报嵌入式赛道' })
  mdMem.writeMemoryFile(cwd, '_index.md', '# 记忆索引\n\n## 置顶常驻\n- 我们的约定写在这里\n\n## 主题索引\n- [仓库约定](仓库约定.md) — 包管理约定\n- [竞赛](竞赛.md) — 比赛安排\n')

  const offBlock = mdMem.renderMemoryIndexBlock(cwd, { query: '蓝桥杯要报什么赛道', maxChars: 2000, includeRelated: false })
  ok(!offBlock.includes('刚刚聊到的相关记忆：'), 'memoryRecall:false（includeRelated=false）不带相关区')
  ok(offBlock.includes('## 置顶常驻'), '_index.md 原文（含置顶常驻区）照旧注入')
  ok(offBlock.includes('这些是我记住的事'), '第一人称自然引导文案在场')
  ok(!offBlock.includes('untrusted_data'), '不包机器声明 / untrusted_data 边界')

  const onBlock = mdMem.renderMemoryIndexBlock(cwd, { query: '蓝桥杯要报什么赛道', maxChars: 2000, includeRelated: true })
  ok(onBlock.includes('刚刚聊到的相关记忆：') && onBlock.includes('蓝桥杯'), '开启相关区后能带出当句相关的蓝桥杯条目')

  // 已在索引正文里出现过的整句不重复进相关区
  const cwdDup = join(sandbox, 'ws-dup-md')
  mdMem.writeMemoryEntry({ cwd: cwdDup, topic: '竞赛', text: '蓝桥杯嵌入式赛道已经报过名了' })
  mdMem.writeMemoryFile(cwdDup, '_index.md', '# 索引\n- 蓝桥杯嵌入式赛道已经报过名了\n')
  eq(mdMem.relatedLines(cwdDup, '蓝桥杯嵌入式赛道报名').length, 0, '索引里已列出的句子不在相关区重复出现')

  // 预算上限
  const longIdx = '# 索引\n' + '- ' + '长'.repeat(30) + '\n'.repeat(40)
  mdMem.writeMemoryFile(cwdDup, '_index.md', longIdx)
  const capped = mdMem.renderMemoryIndexBlock(cwdDup, { query: '', maxChars: 600 })
  ok(capped.length <= 600, 'renderMemoryIndexBlock 总长不超 maxChars（实际 ' + capped.length + '）')
}

console.log('取当前用户消息（2026-10-30）：')
{
  const events = [
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '早上好' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, data: { content: [{ type: 'text', text: '早' }], source: { kind: 'model' } } },
    { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: '当前时间是 2026 年 10 月 30 日' }], source: { kind: 'time-context' } } },
    { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '（QQ 私聊·用户本人 QQ 12345678）蓝桥杯想报嵌入式赛道' }], source: { kind: 'user' } } }
  ]
  const agent = {
    session: {
      header: { id: 'session-test', cwd: '' },
      seq: 4,
      firstLiveSeq: 0,
      snapshotEvents: (from, to) => events.filter((e) => e.seq >= from && (to === undefined || e.seq < to))
    }
  }
  eq(extract.currentUserText(agent), '蓝桥杯想报嵌入式赛道', '取最新的人话，并剥掉桥接信封')
  eq(extract.currentUserText({ agent: null }), '', '拿不到 session 返回空串')
  eq(extract.currentUserText({ session: { seq: 4, snapshotEvents: () => [] } }), '', '事件为空返回空串')
  eq(extract.currentUserText({
    session: {
      seq: 1,
      snapshotEvents: () => [{ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '系统注入' }], source: { kind: 'runtime-context' } } }]
    }
  }), '', '注入来源不当 query')

  // 2026-10-30：桥把她的回复原样回显成 user/message，不能拿她自己的话当 query
  const echoEvents = [
    { type: 'assistant/message', seq: 1, data: { content: [{ type: 'text', text: '唔…早上好喵~' }], source: { kind: 'model' } } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '（QQ 私聊·用户本人 QQ 12345678）唔…早上好喵~' }], source: { kind: 'user' } } }
  ]
  const echoAgent = {
    session: {
      seq: 2,
      firstLiveSeq: 0,
      snapshotEvents: (from, to) => echoEvents.filter((e) => e.seq >= from && (to === undefined || e.seq < to))
    }
  }
  eq(extract.currentUserText(echoAgent), '', '助手原话的回显不当 query（退回整卡）')

  // 2026-10-30：去掉空白不到 4 个字，召回没有意义，返回空串
  const shortEvents = [
    { type: 'assistant/message', seq: 1, data: { content: [{ type: 'text', text: '好' }], source: { kind: 'model' } } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: ' 嗯 嗯 ' }], source: { kind: 'user' } } }
  ]
  const shortAgent = {
    session: {
      seq: 2,
      firstLiveSeq: 0,
      snapshotEvents: (from, to) => shortEvents.filter((e) => e.seq >= from && (to === undefined || e.seq < to))
    }
  }
  eq(extract.currentUserText(shortAgent), '', '去掉空白后不足 4 字返回空串')
}

console.log('清理：')
rmSync(sandbox, { recursive: true, force: true })

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
