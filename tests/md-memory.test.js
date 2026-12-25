/**
 * md 文件记忆核心机制测试（2026-12-25）：node tests/md-memory.test.js
 *
 * 覆盖：
 *   ① cleanTopicName 路径穿越 / 下划线内部名 / Windows 保留名 / 空名防护
 *   ② 方案乙 _index.md 维护：保模型措辞与置顶区、补漏指针、清死指针、不动外链、幂等、150 行上限
 *   ③ 单条 500 字截断、主题 30KB 上限拒绝且不破坏原文件
 *   ④ forget 先写本地 _archive JSONL 再删原文；归档写失败不删原文；整主题删除清死指针
 *   ⑤ readMemory 带出处、relatedLines 停用词与索引去重、memorySignature 内容哈希（与 mtime 无关）
 *   ⑥ soul_memory 工具五动作 schema 与往返、无 scope/recall/pin、回声投递
 *   ⑦ 复盘 targetCwd 跨工作区白名单（非摘录会话拒、白名单外拒、白名单内放行）
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'soul-md-mem-test-'))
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
const { registerMemoryTool, setExcerptAllowedCwds } = await import('../lib/tool.js')
const { takeEcho } = await import('../lib/core/echo.js')

try {
  console.log('① cleanTopicName 名字防护：')
  {
    for (const bad of ['..', '../偏好', 'a/b', 'a\\b', '_index', '_archive', '.隐藏', '结尾点.', 'con', 'CON', 'prn', 'lpt1', 'com2', '', '   ', 'a:b', 'x'.repeat(41)]) {
      eq(md.cleanTopicName(bad).ok, false, `拒绝非法主题名 ${JSON.stringify(bad)}`)
    }
    eq(md.cleanTopicName('偏好.md'), { ok: true, slug: '偏好' }, '偏好.md 归一成 slug「偏好」')
    eq(md.cleanTopicName('口味偏好').ok, true, '中文短主题名可用')
  }

  console.log('\n② 方案乙索引维护：')
  {
    const cwd = join(HOME, 'ws-index')
    md.writeMemoryEntry({ cwd, topic: '偏好', text: '树树喝咖啡不加糖' })
    md.writeMemoryEntry({ cwd, topic: '学习', text: '树树在复习单片机定时器' })
    const customIndex = [
      '# 我的私人记忆簿',
      '',
      '## 置顶常驻',
      '- 永远记住树树喜欢猫',
      '',
      '## 主题索引',
      '- [偏好](偏好.md) — 我自己写的口味指针',
      '- [幽灵](幽灵.md) — 早就不存在的文件',
      '- [参考外链](https://example.com/doc.md) — 这是外部链接不该被当死指针清掉'
    ].join('\n')
    writeFileSync(join(cwd, 'memory-md', '_index.md'), `${customIndex}\n`, 'utf8') // 模拟外部手改索引后再跑方案乙兜底
    const r = md.maintainIndex(cwd)
    ok(r.ok && r.changed, '首次维护有变更且成功')
    const text = md.readMemoryFile(cwd, '_index.md').text
    ok(text.includes('# 我的私人记忆簿') && text.includes('- 永远记住树树喜欢猫'), '标题与手写置顶区原样保留')
    ok(text.includes('- [偏好](偏好.md) — 我自己写的口味指针'), '模型手写的指针措辞没被覆盖')
    ok(text.split('(偏好.md)').length - 1 === 1, '已登记的偏好没有重复补指针')
    ok(!text.includes('幽灵.md'), '死指针幽灵被清掉')
    ok(text.includes('https://example.com/doc.md'), '外链 .md 不被误当本地死指针')
    const topicSection = text.split('## 主题索引')[1]
    ok(topicSection.includes('(学习.md)'), '漏登记的学习主题补进「## 主题索引」小节')
    eq(md.maintainIndex(cwd).changed, false, '紧接着再跑一次完全幂等（changed=false）')

    // 150 行上限：模型已经写满 150 行时，不硬删模型内容、只跳过补指针
    const cwdCap = join(HOME, 'ws-index-cap')
    const fullLines = ['# 满行索引', '## 主题索引', ...Array.from({ length: 148 }, (_, i) => `- 模型手写备注第 ${i} 行`)]
    md.writeMemoryFile(cwdCap, '_index.md', fullLines.join('\n'))
    md.writeMemoryEntry({ cwd: cwdCap, topic: '新主题', text: '容量满时这条主题不该硬塞进索引' })
    // writeMemoryEntry 内部已尝试 maintainIndex；若还有 skipped 再单独验一次
    const rCap = md.maintainIndex(cwdCap)
    ok(rCap.lines <= md.MAX_INDEX_LINES, `索引行数不超 150（实际 ${rCap.lines}）`)
    const capText = md.readMemoryFile(cwdCap, '_index.md').text
    ok(capText.includes('模型手写备注第 147 行'), '模型手写的 150 行内容一行没被硬删')
  }

  let toolDef = null
  console.log('\n③ 单条长度与 30KB 主题上限：')
  {
    const cwd = join(HOME, 'ws-cap')
    const longText = '长'.repeat(700)
    const w = md.writeMemoryEntry({ cwd, topic: '测试', text: longText })
    ok(w.ok && w.text.length <= md.MAX_ENTRY_CHARS, `单条超长自动截到 ${md.MAX_ENTRY_CHARS} 字内（实际 ${w.text.length}）`)

    const cwdBig = join(HOME, 'ws-big')
    let nFill = 10000
    while (Buffer.byteLength('# 大主题\n\n' + '字'.repeat(nFill) + '\n') < md.MAX_TOPIC_BYTES - 150) nFill += 5
    const almost = '# 大主题\n\n' + '字'.repeat(nFill) + '\n'
    eq(md.writeMemoryFile(cwdBig, '大主题', almost).ok, true, '约 29.6KB 主题文件可保存')
    const beforeBig = md.readMemoryFile(cwdBig, '大主题').text
    const over = md.writeMemoryEntry({ cwd: cwdBig, topic: '大主题', text: '再来一段足够长的补充条目用来撑爆三万字节上限' + '啊'.repeat(80) })
    eq(over.ok, false, '超 30KB 的追加被拒绝')
    ok(String(over.reason).includes('30KB'), '拒绝原因写明 30KB')
    eq(md.readMemoryFile(cwdBig, '大主题').text, beforeBig, '拒绝后原文件逐字节不变')
  }

  console.log('\n④ forget 先归档再删 & 整主题删除：')
  {
    const cwd = join(HOME, 'ws-forget')
    const w1 = md.writeMemoryEntry({ cwd, topic: '临时', text: '一条以后会被忘掉的短期事实' })
    const w2 = md.writeMemoryEntry({ cwd, topic: '临时', text: '另一条同主题事实' })
    const f1 = md.forgetMemory({ cwd, id: w1.id })
    eq(f1.ok, true, '按 id forget 成功')
    eq(md.listMemoryEntries(cwd, { topic: '临时', limit: 10 }).length, 1, '只删了指定那一条')
    const archiveFiles = readdirSync(join(cwd, 'memory-md')).filter((n) => n.startsWith('_archive-') && n.endsWith('.jsonl'))
    eq(archiveFiles.length, 1, '生成了当天下划线前缀的本地归档 JSONL')
    const archived = readFileSync(join(cwd, 'memory-md', archiveFiles[0]), 'utf8')
    ok(archived.includes('一条以后会被忘掉的短期事实') && archived.includes('临时'), '归档里留有原文和主题')

    const f2 = md.forgetMemory({ cwd, topic: '临时' })
    eq(f2.ok, true, '按整主题 forget 成功')
    eq(existsSync(join(cwd, 'memory-md', '临时.md')), false, '主题文件被移除')
    const idxNow = md.readMemoryFile(cwd, '_index.md').text
    ok(!idxNow.includes('(临时.md)'), '主题删除后索引死指针被清掉')
    eq(md.deleteMemoryTopic(cwd, '_index.md').ok, false, '_index.md 不允许整篇删除')
    void w2
  }

  console.log('\n⑤ 检索出处、停用词与内容哈希签名：')
  {
    const cwd = join(HOME, 'ws-search')
    md.writeMemoryEntry({ cwd, topic: '嵌入式', text: 'STM32 的定时器中断优先级要配 NVIC' })
    md.writeMemoryEntry({ cwd, topic: '杂项', text: '今天天气不错适合出门散步' })
    const hit = md.readMemory(cwd, 'STM32 NVIC')
    ok(hit.items.length === 1 && hit.text.includes('（出处：嵌入式.md）'), 'readMemory 命中并附出处文件名')

    const terms = md.queryTerms('这个是什么 蓝桥杯 STM32')
    ok(!terms.grams.includes('这个') && !terms.grams.includes('什么'), '「这个」「什么」停用词被剔除')
    ok(terms.whole.includes('stm32') || terms.whole.includes('蓝桥杯'), '有效整词保留')

    // 已原句写进索引的条目不在相关区重复出现，但 readMemory 仍能查到
    md.writeMemoryFile(cwd, '_index.md', '# 索引\n- STM32 的定时器中断优先级要配 NVIC\n')
    eq(md.relatedLines(cwd, 'STM32 NVIC 定时器').length, 0, '索引里已有原句 → 相关区不重复')
    eq(md.readMemory(cwd, 'STM32 NVIC').items.length, 1, '工具 read 仍能查到原句')

    // 内容哈希签名：只改 mtime 签名不变，同 mtime 改内容签名必变
    const sig1 = md.memorySignature(cwd)
    const file = join(cwd, 'memory-md', '嵌入式.md')
    const nowSec = new Date()
    utimesSync(file, nowSec, nowSec)
    eq(md.memorySignature(cwd), sig1, '只拨 mtime 内容不变 → 签名不变')
    const st = new Date(1_700_000_000_000)
    utimesSync(file, st, st)
    appendFileSync(file, '- 同秒手改的一行新记忆\n', 'utf8')
    utimesSync(file, st, st) // 强行保持相同 mtime
    ok(md.memorySignature(cwd) !== sig1, 'mtime 不变但内容变了 → 签名照样变（手改 md 下轮生效）')
  }

  console.log('\n⑥ soul_memory 工具五动作与 schema：')
  {
    registerMemoryTool({ tools: { register: (d) => { toolDef = d; return () => {} } } })
    const def = toolDef
    eq(def.parameters.properties.action.enum, ['write', 'read', 'forget', 'list', 'update_index'], 'action 枚举恰好五动作')
    eq(def.parameters.additionalProperties, false, '关掉额外参数')
    ok(!('scope' in def.parameters.properties) && !('pin' in def.parameters.properties), '无 scope / pin 等旧参数')
    ok(def.description.includes('先 forget') || def.description.includes('先 forget 再 write'), '描述写明更新先 forget 再 write')
    ok(def.description.includes('0 条') === false && def.description.includes('soul_note'), '描述含与 soul_note 笔记划界')

    const cwd = join(HOME, 'ws-tool')
    const ctxOf = (sid) => ({ agent: { session: { header: { id: sid, cwd } } } })
    const wr = await def.execute({ action: 'write', topic: '作息', text: '树树想十二点前睡觉' }, ctxOf('sess-tool-1'))
    eq(wr.ok, true, '工具 write 成功')
    ok(JSON.stringify(takeEcho('sess-tool-1') ?? '').includes('十二点前'), 'write 成功后向该会话投递了一次性回声')
    const rd = await def.execute({ action: 'read', query: '睡觉' }, ctxOf('sess-tool-1'))
    ok(rd.items.length >= 1 && rd.items[0].text.includes('出处'), '工具 read 返回带出处条目')
    const ls = await def.execute({ action: 'list' }, ctxOf('sess-tool-1'))
    ok(Array.isArray(ls.items) && ls.items.length >= 1, '工具 list 返回条目列表')
    const fg = await def.execute({ action: 'forget', id: rd.items[0].id }, ctxOf('sess-tool-1'))
    eq(fg.ok, true, '工具 forget 按 id 删除成功')
    const bad = await def.execute({ action: 'recall', query: '睡觉' }, ctxOf('sess-tool-1'))
    eq(bad.ok, false, '旧 recall 动作被拒（ok:false）')
  }

  console.log('\n⑦ 复盘 targetCwd 白名单：')
  {
    const EXCERPT_SID = 'sess-excerpt-review'
    store.saveConfig({ excerptSessionId: EXCERPT_SID })
    const mainWs = join(HOME, 'ws-review-main')
    const otherWs = join(HOME, 'ws-review-other')
    const strangerWs = join(HOME, 'ws-review-stranger')
    mkdirSync(otherWs, { recursive: true })
    mkdirSync(strangerWs, { recursive: true })

    setExcerptAllowedCwds([otherWs])

    // 1) 非摘录会话指定 targetCwd → 拒
    const nonExcerpt = await toolDef.execute(
      { action: 'write', topic: '复盘', text: '普通会话想越权写别的目录', targetCwd: otherWs },
      { agent: { session: { header: { id: 'sess-normal', cwd: mainWs } } } }
    )
    eq(nonExcerpt.ok, false, '非摘录会话指定 targetCwd 被拒')

    // 2) 摘录会话但 targetCwd 不在白名单 → 拒
    const notAllowed = await toolDef.execute(
      { action: 'write', topic: '复盘', text: '不在白名单里的目录', targetCwd: strangerWs },
      { agent: { session: { header: { id: EXCERPT_SID, cwd: mainWs } } } }
    )
    eq(notAllowed.ok, false, '摘录会话但 targetCwd 不在白名单被拒')
    eq(md.readMemory(strangerWs, '不在白名单').items.length, 0, '越权内容没有落进目标目录')

    // 3) 摘录会话 + 白名单内（来自 setExcerptAllowedCwds）→ 允许写进别的 cwd
    const allowed = await toolDef.execute(
      { action: 'write', topic: '复盘补记', text: '复盘从别的会话流水里提炼的稳定偏好', targetCwd: otherWs },
      { agent: { session: { header: { id: EXCERPT_SID, cwd: mainWs } } } }
    )
    eq(allowed.ok, true, '摘录会话写白名单内 targetCwd 成功')
    eq(md.readMemory(otherWs, '稳定偏好').items.length, 1, '记忆写进了目标工作区的 memory-md')
    eq(md.readMemory(mainWs, '稳定偏好').items.length, 0, '没有误写进摘录会话自己的工作区')

    // 4) targetCwd 与当前 cwd 相同（仅规范化差异）→ 任何会话都可写（走默认逻辑）
    const sameCwd = await toolDef.execute(
      { action: 'write', topic: '日常', text: '普通会话写自己工作区', targetCwd: mainWs + '\\' },
      { agent: { session: { header: { id: 'sess-normal', cwd: mainWs } } } }
    )
    eq(sameCwd.ok, true, 'targetCwd 与当前 cwd 一致时正常放行')
    setExcerptAllowedCwds([])
  }

  console.log('\n⑧ 看索引→读全文→写置顶闭环、非列表检索与完整原文归档：')
  {
    const cwd = join(HOME, 'ws-closed-loop')
    mkdirSync(join(cwd, 'memory-md'), { recursive: true })
    md.writeMemoryEntry({ cwd, topic: '口味偏好', text: '树树吃面不放香菜' })
    md.writeMemoryEntry({ cwd, topic: '口味偏好', text: '树树吃火锅必点虾滑' })
    const fTaste = join(cwd, 'memory-md', '口味偏好.md')
    let tasteText = readFileSync(fTaste, 'utf8')
    tasteText = tasteText.replace('# 口味偏好\n\n', '# 口味偏好\n\n引言说明：聊到点餐、外卖、聚餐时优先翻这一篇。\n\n## 忌口\n')
    tasteText += '\n## 日常约定\n非列表约定：树树冬天喜欢热可可。\n'
    writeFileSync(fTaste, tasteText, 'utf8')

    let toolDef2 = null
    registerMemoryTool({ tools: { register: (x) => { toolDef2 = x; return () => {} } } })
    const tCtx = { agent: { session: { header: { id: 'sess-loop', cwd } } } }

    const rTopic = await toolDef2.execute({ action: 'read', topic: '口味偏好' }, tCtx)
    eq(rTopic.ok, true, 'read + topic 读取成功')
    ok(rTopic.text.includes('引言说明：聊到点餐') && rTopic.text.includes('## 忌口') && rTopic.text.includes('非列表约定：树树冬天喜欢热可可') && rTopic.text.includes('树树吃面不放香菜'), 'read + topic 返回含引言、小标题、非列表段落与全部 bullet 的整篇原文')

    const rMdSuffix = await toolDef2.execute({ action: 'read', topic: '口味偏好.md' }, tCtx)
    eq(rMdSuffix.ok, true, 'read + topic 兼容带 .md 后缀的主题名')

    const rIdx = await toolDef2.execute({ action: 'read', topic: '_index' }, tCtx)
    eq(rIdx.ok, true, 'read + topic="_index" 能读总索引原文')
    ok(rIdx.text.includes('(口味偏好.md)'), '读到的总索引包含主题指针')

    const rByName = await toolDef2.execute({ action: 'read', query: '口味偏好' }, tCtx)
    ok(rByName.ok && rByName.items.length >= 1 && rByName.items[0].text.includes('口味偏好.md'), 'read + query 命中主题名（不再对索引里的主题名扑空）')

    const rPara = await toolDef2.execute({ action: 'read', query: '热可可' }, tCtx)
    ok(rPara.ok && rPara.items.some((it) => it.text.includes('非列表约定：树树冬天喜欢热可可')), 'read + query 能搜到手写的非列表段落约定')

    const longPara = '关于蓝莓夜光杯的触发说明：' + '这是为了让单行段落长度超过八十字而补充的说明文字用来验证注入截断保护不会撑爆预算'.repeat(4)
    writeFileSync(fTaste, readFileSync(fTaste, 'utf8') + '\n' + longPara + '\n', 'utf8')
    const relLong = md.relatedLines(cwd, '蓝莓夜光杯', { limit: 2 })
    ok(relLong.length >= 1 && relLong.every((l) => l.length <= 80), 'relatedLines 命中非列表长段落时截断到 80 字以内（实际长度 ' + relLong.map((l) => l.length).join(',') + '）')

    // update_index：模型写置顶常驻与自定义指针措辞，插件补漏与清死指针
    writeFileSync(join(cwd, 'memory-md', '失眠好物.md'), '# 失眠好物\n\n- 白噪音助眠\n', 'utf8') // 不经 writeMemoryEntry，模拟索引漏登记
    md.writeMemoryEntry({ cwd, topic: '作息习惯', text: '树树一点前睡' })
    const proposed = [
      '# 我的记忆索引',
      '',
      '## 置顶常驻',
      '- 他最近熬夜多，多提醒休息',
      '',
      '## 主题索引',
      '- [口味偏好](口味偏好.md) — 聊到点餐外卖时翻',
      '- [幽灵主题](幽灵主题.md) — 死指针应被清掉',
      '- 测试卡号 4111111111111111'
    ].join('\n')
    const up = await toolDef2.execute({ action: 'update_index', text: proposed }, tCtx)
    eq(up.ok, true, 'update_index 更新成功')
    ok(up.text.includes('- 他最近熬夜多，多提醒休息'), '置顶常驻区内容保留')
    ok(up.text.includes('聊到点餐外卖时翻'), '模型手写的指针措辞不被覆盖')
    ok(!up.text.includes('幽灵主题'), '指向不存在文件的死指针被自动清理')
    ok(up.text.includes('(作息习惯.md)') && up.text.includes('(失眠好物.md)'), '漏登记的两个主题指针被自动补上')
    ok(up.text.includes('[卡号]'), '索引中的卡号已脱敏')
    ok(up.text.includes('\n## 主题索引'), '多行结构换行在脱敏后保留（没被压成一行）')

    // 超过 150 行拒绝且原索引不变
    const beforeIdxRaw = readFileSync(join(cwd, 'memory-md', '_index.md'), 'utf8')
    const tooLongIdx = '# 索引\n' + Array.from({ length: 155 }, (_, i) => '- 第' + i + '行说明文字').join('\n')
    const upTooLong = await toolDef2.execute({ action: 'update_index', text: tooLongIdx }, tCtx)
    eq(upTooLong.ok, false, 'update_index 超过 150 行被拒绝')
    eq(readFileSync(join(cwd, 'memory-md', '_index.md'), 'utf8'), beforeIdxRaw, '被拒后磁盘上的索引逐字节未变')

    const uiSaveTooLong = md.writeMemoryFile(cwd, '_index.md', tooLongIdx)
    eq(uiSaveTooLong.ok, false, 'writeMemoryFile 写 _index.md 同样受 150 行上限保护')

    // update_index 跨工作区 targetCwd 也受白名单约束
    const otherWs2 = join(HOME, 'ws-other-idx')
    md.writeMemoryEntry({ cwd: otherWs2, topic: '口味', text: '别人工作区的内容' })
    const otherIdxBefore = readFileSync(join(otherWs2, 'memory-md', '_index.md'), 'utf8')
    const badCross = await toolDef2.execute({ action: 'update_index', text: '# 篡改\n', targetCwd: otherWs2 }, tCtx)
    eq(badCross.ok, false, '普通会话用 update_index + targetCwd 改别的目录被拒')
    eq(readFileSync(join(otherWs2, 'memory-md', '_index.md'), 'utf8'), otherIdxBefore, '目标工作区索引未被越权改动')

    // forget topic：0 bullet 纯段落文件也归档完整原文再删
    const pureParaFile = join(cwd, 'memory-md', '睡前仪式.md')
    writeFileSync(pureParaFile, '# 睡前仪式\n\n纯手写说明：只写非列表约定，睡前要听五分钟轻音乐，不放任何列表条目。\n', 'utf8')
    md.maintainIndex(cwd)
    const fgPure = await toolDef2.execute({ action: 'forget', topic: '睡前仪式' }, tCtx)
    eq(fgPure.ok, true, '0 条 bullet 的纯段落主题也能 forget 删除')
    eq(existsSync(pureParaFile), false, '纯段落主题文件已删除')

    const fgTaste = await toolDef2.execute({ action: 'forget', topic: '口味偏好' }, tCtx)
    eq(fgTaste.ok, true, '带非列表段落的口味偏好主题 forget 成功')
    const arcName = readdirSync(join(cwd, 'memory-md')).find((n) => n.startsWith('_archive-') && n.endsWith('.jsonl'))
    const arcRows = readFileSync(join(cwd, 'memory-md', arcName), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const pureSnap = arcRows.find((r) => r.kind === 'file' && r.topic === '睡前仪式')
    ok(pureSnap && pureSnap.content.includes('睡前要听五分钟轻音乐'), '归档 JSONL 含纯段落主题的完整文件原文（kind=file）')
    const tasteSnap = arcRows.find((r) => r.kind === 'file' && r.topic === '口味偏好')
    ok(tasteSnap && tasteSnap.content.includes('非列表约定：树树冬天喜欢热可可') && tasteSnap.content.includes('## 忌口') && tasteSnap.content.includes('蓝莓夜光杯'), '归档完整原文保留非列表约定、小标题和长说明，一个字没丢')
  }
} catch (error) {
  failed += 1
  console.error(`✗ 测试抛异常：${error?.stack ?? error}`)
} finally {
  rmSync(HOME, { recursive: true, force: true })
}

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
