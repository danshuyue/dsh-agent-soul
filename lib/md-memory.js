/**
 * md-memory.js —— 基于 markdown 文件的记忆子系统（替代旧「记忆卡 + 衰减」引擎）。
 *
 * ── 存储约定（纯工作区隔离）──
 *   <会话 cwd>/memory-md/
 *     _index.md          总索引：模型自己写索引措辞和「## 置顶常驻」，插件只做方案乙兜底
 *     <中文主题>.md      平铺主题文件，不建子目录；条目是 `- 一句话正文`
 *     _archive-YYYY-MM-DD.jsonl  本地删除归档（下划线开头，绝不会被当成主题或注入）
 *
 * ── 方案乙索引规则 ──
 *   · 模型拥有 _index.md 的措辞、结构与手写置顶常驻区；
 *   · 插件在写入 / 整理时只做两件事：
 *       ① 给目录里存在、但索引没提到的主题文件，在「## 主题索引」小节末尾补一行触发指针；
 *       ② 清掉指向已不存在主题 md 的死指针行（只认平铺的 `](xxx.md)` 列表项，不碰正文与外链）；
 *   · 补指针时索引不超 150 行；已写超的不硬删模型内容。
 *
 * ── 与旧引擎的切割 ──
 *   不衰减、不打重要度、不按轮自动提取、不 pin、不后台调模型写库。
 *   记什么完全由模型决定（soul_memory 工具 / 每日复盘补记）；本模块只提供存取与规则匹配。
 */
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { agentsDir, atomicWrite, exists, readText, shortHash } from './paths.js'
import { countCardWriteFailure, note } from './env.js'
import { redact, redactMultiline } from './redact.js'
import { invalidateSegment } from './host/runtime/segment-cache.js'

export const INDEX_NAME = '_index.md'
export const MAX_TOPIC_BYTES = 30 * 1024
export const MAX_INDEX_LINES = 150
export const MAX_ENTRY_CHARS = 500
export const DEFAULT_TOPIC = '日常'

const MAX_TOPIC_NAME_CHARS = 40
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
])

function dateKeyOf(now = Date.now()) {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 当前工作区的记忆目录（cwd 为空时兜底到 DSH_HOME 下的 agents/memory-md）。 */
export function memoryMdDir(cwd) {
  const raw = typeof cwd === 'string' ? cwd.trim() : ''
  if (raw === '') return join(agentsDir(), 'memory-md')
  return resolve(raw, 'memory-md')
}

/**
 * 主题名校验：拒绝路径分隔符、`..`、隐藏/内部 `_` 前缀、Windows 保留名与非法字符。
 * 允许传「偏好.md」，返回不带扩展名的 slug。
 */
export function cleanTopicName(name) {
  let slug = String(name ?? '').trim()
  if (/\.md$/i.test(slug)) slug = slug.slice(0, -3).trim()
  if (slug === '') return { ok: false, reason: '主题名不能为空' }
  if (slug.length > MAX_TOPIC_NAME_CHARS) {
    return { ok: false, reason: `主题名太长（最多 ${MAX_TOPIC_NAME_CHARS} 个字），换个短名字` }
  }
  if (/[\\/]/.test(slug) || slug.includes('..')) {
    return { ok: false, reason: '主题名里不能有路径分隔符或 ..（只建平铺文件）' }
  }
  if (slug.startsWith('_')) return { ok: false, reason: '下划线开头的名字是内部文件（如 _index.md）专用的，换一个' }
  if (slug.startsWith('.') || slug.endsWith('.')) return { ok: false, reason: '主题名不能以点开头或结尾' }
  if (/[<>:"|?*\u0000-\u001f]/u.test(slug)) return { ok: false, reason: '主题名里有文件名不允许的符号' }
  if (WINDOWS_RESERVED.has(slug.toLowerCase()) || WINDOWS_RESERVED.has(slug.split('.')[0].toLowerCase())) {
    return { ok: false, reason: `「${slug}」是系统保留名，换一个` }
  }
  if (!/^[\w\u3400-\u9fff \-—·、，。！？()（）《》【】+&#~]+$/u.test(slug)) {
    return { ok: false, reason: '主题名里有不支持的符号（用中文、英文、数字和空格最稳妥）' }
  }
  return { ok: true, slug }
}

function topicFilePath(cwd, slug) {
  const dir = memoryMdDir(cwd)
  const file = resolve(dir, `${slug}.md`)
  // 二次确认：直接父目录必须就是 memory-md 目录本身（防子目录与穿越）
  if (dirname(file) !== resolve(dir)) throw new Error('非法的记忆文件路径')
  return file
}

function resolveNamedFile(cwd, name, { allowIndex = true } = {}) {
  const raw = String(name ?? '').trim()
  if (allowIndex && (raw === '_index' || raw.toLowerCase() === INDEX_NAME)) {
    return { ok: true, isIndex: true, slug: '_index', file: join(memoryMdDir(cwd), INDEX_NAME) }
  }
  const cleaned = cleanTopicName(raw)
  if (!cleaned.ok) return { ok: false, reason: cleaned.reason }
  return { ok: true, isIndex: false, slug: cleaned.slug, file: topicFilePath(cwd, cleaned.slug) }
}

/** 原子写 + 把同步抛错统一转成 { ok:false, error }，并累计写失败计数供健康行读取。 */
function safeAtomicWrite(file, text) {
  try {
    const written = atomicWrite(file, text)
    if (written?.ok !== true) {
      countCardWriteFailure()
      return { ok: false, error: written?.error ?? '未知写盘原因' }
    }
    return { ok: true }
  } catch (error) {
    countCardWriteFailure()
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true })
    return true
  } catch (error) {
    countCardWriteFailure()
    note('memory', `创建记忆目录失败（${dir}）：${error instanceof Error ? error.message : error}`)
    return false
  }
}

/** 条目稳定 id：同一主题下同一句话 id 不变，跨主题同名句子不串。 */
export function entryId(topic, text) {
  return `m_${shortHash(`${topic}|${text}`)}`
}

/** 从一份主题 md 文本里提取条目行（以 `- ` 开头的列表项，跳过链接指针行）。 */
function entriesFromContent(content) {
  const out = []
  const lines = String(content ?? '').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^\s*-\s+(.+?)\s*$/)
    if (m === null) continue
    const text = m[1]
    // 跳过纯链接行（防止手写的参考链接被当成记忆条目删掉）
    if (/^\[[^\]]*\]\([^)]+\)\s*$/.test(text)) continue
    out.push({ lineIndex: i, text })
  }
  return out
}

/** 列出目录里的主题 slug（只认平铺、非 `_` 开头的 `.md` 文件）。 */
function listTopicSlugs(cwd) {
  const dir = memoryMdDir(cwd)
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const slugs = []
  for (const name of names) {
    if (!name.endsWith('.md') || name.startsWith('_')) continue
    const slug = name.slice(0, -3)
    const check = cleanTopicName(slug)
    if (check.ok) slugs.push(check.slug)
  }
  return slugs.sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

// ---------------------------------------------------------------------------
// 文件级读写（工具 list / Web UI 用）
// ---------------------------------------------------------------------------

/** 列出 `_index.md` 与所有主题文件（元信息，不含全文）。 */
export function listMemoryFiles(cwd) {
  const dir = memoryMdDir(cwd)
  const out = []
  const indexFile = join(dir, INDEX_NAME)
  if (exists(indexFile)) {
    try {
      const content = readText(indexFile)
      const st = statSync(indexFile)
      out.push({
        name: INDEX_NAME,
        slug: '_index',
        title: '记忆索引',
        isIndex: true,
        chars: content.length,
        bytes: Buffer.byteLength(content, 'utf8'),
        updatedAt: Math.floor(st.mtimeMs)
      })
    } catch { /* 单文件 stat 失败跳过 */ }
  }
  for (const slug of listTopicSlugs(cwd)) {
    const file = topicFilePath(cwd, slug)
    try {
      const content = readText(file)
      const st = statSync(file)
      out.push({
        name: `${slug}.md`,
        slug,
        title: slug,
        isIndex: false,
        entries: entriesFromContent(content).length,
        chars: content.length,
        bytes: Buffer.byteLength(content, 'utf8'),
        updatedAt: Math.floor(st.mtimeMs)
      })
    } catch { /* 跳过坏文件 */ }
  }
  return out
}

/** 读取某个 md 文件原文（name 可为 `_index` / `_index.md` / 主题名 / 主题.md）。 */
export function readMemoryFile(cwd, name) {
  const resolved = resolveNamedFile(cwd, name)
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  if (!exists(resolved.file)) return { ok: false, reason: `文件不存在：${name}` }
  const text = readText(resolved.file)
  return { ok: true, name: resolved.isIndex ? INDEX_NAME : `${resolved.slug}.md`, text, chars: text.length }
}

/** 新建或整篇覆盖保存一个 md 文件（Web UI 用；不动 _index.md 的模型措辞）。 */
export function writeMemoryFile(cwd, name, content) {
  const resolved = resolveNamedFile(cwd, name, { allowIndex: true })
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  const text = String(content ?? '').replace(/\r\n/g, '\n')
  if (text.trim() === '') return { ok: false, reason: '正文不能为空（想删掉整个文件请用删除）' }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (!resolved.isIndex && bytes > MAX_TOPIC_BYTES) {
    return { ok: false, reason: `主题文件超过 30KB 上限（当前 ${Math.ceil(bytes / 1024)}KB），请拆成两个主题` }
  }
  if (resolved.isIndex && text.replace(/\n+$/, '').split('\n').length > MAX_INDEX_LINES) {
    return { ok: false, reason: `索引超过 ${MAX_INDEX_LINES} 行上限（当前 ${text.replace(/\n+$/, '').split('\n').length} 行），请精简后再写` }
  }
  if (!ensureDir(memoryMdDir(cwd))) return { ok: false, reason: '记忆目录创建失败' }
  const written = safeAtomicWrite(resolved.file, text.endsWith('\n') ? text : `${text}\n`)
  if (!written.ok) return { ok: false, reason: `写盘失败：${written.error}`, error: written.error }
  const m = maintainIndex(cwd)
  if (m.ok !== true) note('memory', `索引兜底未写入：${m.error ?? '未知原因'}`)
  invalidateSegment('memory')
  return { ok: true, name: resolved.isIndex ? INDEX_NAME : `${resolved.slug}.md`, created: true, maintained: m }
}

/**
 * 工具 update_index：模型整体更新 `_index.md`（置顶常驻区与指针措辞归模型写）。
 * 写前脱敏（保留换行）与 150 行硬校验，写后由 maintainIndex 清死指针、补漏登记主题。
 */
export function updateMemoryIndex(cwd, content) {
  const clean = redactMultiline(content, MAX_INDEX_LINES * 2000)
  if (clean === '') return { ok: false, reason: '索引内容不能为空（想清空置顶可只保留标题与「## 主题索引」）' }
  const inputLines = clean.split('\n').length
  if (inputLines > MAX_INDEX_LINES) {
    return { ok: false, reason: `索引共 ${inputLines} 行，超过 ${MAX_INDEX_LINES} 行上限，未写入；请精简后再提交` }
  }
  const saved = writeMemoryFile(cwd, INDEX_NAME, clean)
  if (!saved.ok) return { ok: false, reason: saved.reason ?? '索引写盘失败' }
  const after = readMemoryFile(cwd, INDEX_NAME)
  return {
    ok: true,
    added: saved.maintained?.added ?? 0,
    removed: saved.maintained?.removed ?? 0,
    skipped: saved.maintained?.skipped ?? 0,
    lines: memoryStatsOf(cwd).indexLines,
    text: after.ok ? after.text : clean
  }
}

// ---------------------------------------------------------------------------
// 方案乙：索引维护
// ---------------------------------------------------------------------------

function defaultIndexText() {
  return '# 记忆索引\n\n## 置顶常驻\n\n## 主题索引\n'
}

/** 生成一条插件兜底指针（模型自己写的指针永远不会被覆盖）。 */
function pointerLineFor(cwd, slug) {
  const content = readText(topicFilePath(cwd, slug))
  const first = entriesFromContent(content)[0]?.text ?? ''
  const snippet = first.slice(0, 24)
  const suffix = first.length > 24 ? '…' : ''
  return `- [${slug}](${slug}.md) — ${snippet !== '' ? `${snippet}${suffix}` : `${slug}相关的事，聊到相关话题时翻`}`
}

/**
 * 从一行里提取「本地平铺主题指针链接」指向的文件名；不是这种指针返回空串。
 * 只认 `- [标题](xxx.md)` 或 `- xxx.md` 列表项；带路径分隔符的链接一律不碰。
 */
function pointerTargetFile(line) {
  const mdLink = line.match(/^\s*[-*]\s+\[[^\]]*\]\(([^()\s]+)\.md\)/)
  if (mdLink !== null) {
    const target = mdLink[1]
    if (target.includes('/') || target.includes('\\') || target.startsWith('_') || target.startsWith('.')) return ''
    return `${target}.md`
  }
  const bare = line.match(/^\s*-\s+([^\s()[\]（）]+)\.md(?:\s|$)/)
  if (bare !== null) {
    const target = bare[1]
    if (target.includes('/') || target.includes('\\') || target.startsWith('_') || target.startsWith('.')) return ''
    return `${target}.md`
  }
  return ''
}

/**
 * 方案乙维护 `_index.md`：清死指针 + 给漏登记的主题补指针，绝不改写模型已有措辞与置顶区。
 * @returns {{ ok: boolean, changed: boolean, added: number, removed: number, lines: number, skipped: number, error?: string }}
 */
export function maintainIndex(cwd) {
  const dir = memoryMdDir(cwd)
  const indexFile = join(dir, INDEX_NAME)
  const original = readText(indexFile)
  const slugs = listTopicSlugs(cwd)
  const slugSet = new Set(slugs)

  let lines = (original !== '' ? original : defaultIndexText()).replace(/\r\n/g, '\n').split('\n')
  // 末尾空行规整，避免每次重算多出一堆空行
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()

  // ① 清死指针：只处理识别出来的本地主题指针行
  let removed = 0
  const kept = []
  for (const line of lines) {
    const target = pointerTargetFile(line)
    if (target !== '' && target !== INDEX_NAME && !slugSet.has(target.slice(0, -3))) {
      removed += 1
      continue
    }
    kept.push(line)
  }
  lines = kept

  // ② 找出还没在索引里出现的主题
  const joined = lines.join('\n')
  const missing = slugs.filter((slug) => !joined.includes(`${slug}.md`))

  let added = 0
  let skipped = 0
  if (missing.length > 0) {
    const room = Math.max(0, MAX_INDEX_LINES - lines.length)
    const toAdd = missing.slice(0, room)
    skipped = missing.length - toAdd.length

    if (toAdd.length > 0) {
      const newLines = toAdd.map((slug) => pointerLineFor(cwd, slug))
      // 找「## 主题索引」小节末尾（下一个二级标题之前）
      const headingIdx = lines.findIndex((l) => /^##\s+主题索引\s*$/.test(l))
      if (headingIdx === -1) {
        if (lines.length > 0) lines.push('')
        lines.push('## 主题索引', ...newLines)
      } else {
        let sectionEnd = lines.length
        for (let i = headingIdx + 1; i < lines.length; i += 1) {
          if (/^##\s+/.test(lines[i])) { sectionEnd = i; break }
        }
        let insertAt = sectionEnd
        while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1
        lines.splice(insertAt, 0, ...newLines)
      }
      added = newLines.length
    }
  }

  const nextText = lines.length > 0 ? `${lines.join('\n')}\n` : defaultIndexText()
  const changed = nextText !== (original !== '' ? (original.endsWith('\n') ? original : `${original}\n`) : '')
  if (!changed) {
    return { ok: true, changed: false, added: 0, removed: 0, lines: lines.length, skipped }
  }
  if (!ensureDir(dir)) return { ok: false, changed: false, added: 0, removed: 0, lines: lines.length, skipped, error: '记忆目录创建失败' }
  const written = safeAtomicWrite(indexFile, nextText)
  if (!written.ok) {
    return { ok: false, changed: false, added: 0, removed: 0, lines: lines.length, skipped, error: written.error }
  }
  invalidateSegment('memory')
  return { ok: true, changed: true, added, removed, lines: lines.length, skipped }
}

// ---------------------------------------------------------------------------
// 写入 / 检索 / 删除
// ---------------------------------------------------------------------------

/** 往一个主题 md 追加一条短事实；超 30KB 拒绝而不是砍掉旧记忆。 */
export function writeMemoryEntry({ cwd, topic = DEFAULT_TOPIC, text, now = Date.now() } = {}) {
  void now
  const targetTopic = String(topic ?? '').trim() === '' ? DEFAULT_TOPIC : String(topic).trim()
  const cleaned = cleanTopicName(targetTopic)
  if (!cleaned.ok) return { ok: false, reason: cleaned.reason }

  const cleanText = redact(text, MAX_ENTRY_CHARS)
  if (cleanText === '') return { ok: false, reason: '要记的内容为空' }

  const dir = memoryMdDir(cwd)
  const file = topicFilePath(cwd, cleaned.slug)
  const existed = exists(file)
  const prev = readText(file)
  const bullet = `- ${cleanText}`
  const existingLines = prev.split('\n')
  if (existingLines.some((l) => l.trim() === bullet)) {
    maintainIndex(cwd)
    return { ok: true, deduped: true, slug: cleaned.slug, text: cleanText, id: entryId(cleaned.slug, cleanText), file }
  }

  const body = prev === ''
    ? `# ${cleaned.slug}\n\n${bullet}\n`
    : `${prev.endsWith('\n') ? prev : `${prev}\n`}${bullet}\n`
  if (Buffer.byteLength(body, 'utf8') > MAX_TOPIC_BYTES) {
    return {
      ok: false,
      reason: `「${cleaned.slug}」这个主题文件快到 30KB 上限了，请换一个新主题名，或先用 list/read 看看能不能精简`
    }
  }

  if (!ensureDir(dir)) return { ok: false, reason: '记忆目录创建失败' }
  const written = safeAtomicWrite(file, body)
  if (!written.ok) {
    return { ok: false, reason: `记忆写盘失败：${written.error}（文件未被破坏，可重试）`, error: written.error }
  }
  const maintained = maintainIndex(cwd)
  if (maintained.ok !== true) note('memory', `记忆已写入但索引维护失败：${maintained.error ?? '未知原因'}`)
  invalidateSegment('memory')
  return {
    ok: true,
    created: !existed,
    deduped: false,
    slug: cleaned.slug,
    text: cleanText,
    id: entryId(cleaned.slug, cleanText),
    file
  }
}

/** 收集某 cwd 下全部主题条目（带 slug / 文件内行号 / id）。 */
function allEntries(cwd) {
  const out = []
  for (const slug of listTopicSlugs(cwd)) {
    const file = topicFilePath(cwd, slug)
    const raw = readText(file)
    const lines = raw.split('\n')
    for (const item of entriesFromContent(raw)) {
      out.push({ topic: slug, id: entryId(slug, item.text), text: item.text, lineIndex: item.lineIndex, lines, file, kind: 'entry' })
    }
  }
  return out
}

/**
 * 忘掉记忆：**先把待删内容写进本地归档，归档成功后才删原文并清索引死指针**。
 * 归档失败时一个字都不删。
 */
export function forgetMemory({ cwd, id = '', text = '', topic = '', now = Date.now() } = {}) {
  const idStr = String(id ?? '').trim()
  const textStr = String(text ?? '').trim()
  const topicStr = String(topic ?? '').trim()

  const entries = allEntries(cwd)
  let targets = []
  let wholeTopicSlug = ''

  if (idStr !== '') {
    targets = entries.filter((e) => e.id === idStr)
    if (targets.length === 0) return { ok: false, reason: `没找到 id=${idStr} 的记忆（先 list 或 read 确认 id）` }
  } else if (textStr !== '') {
    if (textStr.length < 2) return { ok: false, reason: '按内容忘记时至少给 2 个字，或先用 list 拿到 id 再删' }
    const exact = entries.filter((e) => e.text === textStr)
    targets = exact.length > 0 ? exact : entries.filter((e) => e.text.includes(textStr))
    if (targets.length === 0) return { ok: false, reason: `没找到包含「${textStr.slice(0, 20)}」的记忆` }
  } else if (topicStr !== '') {
    const cleaned = cleanTopicName(topicStr)
    if (!cleaned.ok) return { ok: false, reason: cleaned.reason }
    const file = topicFilePath(cwd, cleaned.slug)
    if (!exists(file)) return { ok: false, reason: `主题文件不存在：${cleaned.slug}` }
    wholeTopicSlug = cleaned.slug
    targets = entries.filter((e) => e.topic === wholeTopicSlug)
  } else {
    return { ok: false, reason: 'forget 需要给 id、text 或 topic 其中一样' }
  }

  const dir = memoryMdDir(cwd)
  if (!ensureDir(dir)) return { ok: false, error: 'archive-failed', reason: '记忆目录不可写，归档失败，未删除任何内容' }

  // ① 先归档（append 成功才继续往下删）
  const archiveFile = join(dir, `_archive-${dateKeyOf(now)}.jsonl`)
  const archiveRows = targets.map((t) => JSON.stringify({
    at: now,
    cwd: String(cwd ?? ''),
    topic: t.topic,
    id: t.id,
    text: t.text,
    deletedFile: wholeTopicSlug !== '' ? `${wholeTopicSlug}.md` : ''
  }))
  // 整主题删除时额外归档一份完整文件原文：非列表段落、小标题、手写说明也绝不丢
  if (wholeTopicSlug !== '') {
    const rawContent = readText(topicFilePath(cwd, wholeTopicSlug))
    archiveRows.unshift(JSON.stringify({
      at: now,
      cwd: String(cwd ?? ''),
      kind: 'file',
      topic: wholeTopicSlug,
      deletedFile: `${wholeTopicSlug}.md`,
      content: rawContent
    }))
  }
  const archiveLines = `${archiveRows.join('\n')}\n`
  try {
    appendFileSync(archiveFile, archiveLines, { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    countCardWriteFailure()
    return {
      ok: false,
      error: 'archive-failed',
      reason: `归档写盘失败（${error instanceof Error ? error.message : error}），记忆没有被删除`
    }
  }

  // ② 再删原条目 / 主题文件
  if (wholeTopicSlug !== '') {
    try {
      unlinkSync(topicFilePath(cwd, wholeTopicSlug))
    } catch (error) {
      return { ok: false, reason: `已写入归档，但删除主题文件失败：${error instanceof Error ? error.message : error}` }
    }
  } else {
    const byLine = new Map() // file -> { lineSet, lines, contentEndNewline }
    for (const t of targets) {
      if (!byLine.has(t.file)) byLine.set(t.file, { lineSet: new Set(), lines: t.lines, slug: t.topic })
      byLine.get(t.file).lineSet.add(t.lineIndex)
    }
    for (const [file, info] of byLine) {
      const nextLines = info.lines.filter((_, idx) => !info.lineSet.has(idx))
      // 去掉删空后留下的连续空行（最多保留一个空行）
      const compacted = []
      for (const l of nextLines) {
        if (l.trim() === '' && compacted.length > 0 && compacted[compacted.length - 1].trim() === '') continue
        compacted.push(l)
      }
      const nextText = `${compacted.join('\n').replace(/\s+$/, '')}\n`
      const written = safeAtomicWrite(file, nextText)
      if (!written.ok) {
        return { ok: false, reason: `已写入归档，但修改文件没落盘（原文件未损坏）：${written.error}` }
      }
    }
  }

  maintainIndex(cwd)
  invalidateSegment('memory')
  const preview = targets[0]?.text ?? wholeTopicSlug
  return {
    ok: true,
    removed: Math.max(targets.length, wholeTopicSlug !== '' ? 1 : 0),
    removedEntries: targets.length,
    message: wholeTopicSlug !== ''
      ? `已把主题《${wholeTopicSlug}》先归档再删除`
      : `已先归档再忘掉 ${targets.length} 条：${preview.slice(0, 40)}`
  }
}

/** 删除整篇主题文件（Web UI 用，同样先归档）。 */
export function deleteMemoryTopic(cwd, name) {
  const resolved = resolveNamedFile(cwd, name, { allowIndex: true })
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  if (resolved.isIndex) return { ok: false, reason: '_index.md 是总索引，不支持整篇删除（可以打开编辑或整理索引）' }
  return forgetMemory({ cwd, topic: resolved.slug })
}

// ---------------------------------------------------------------------------
// 关键词检索与当句摘录（纯规则，不打分持久化、不衰减、不调模型）
// ---------------------------------------------------------------------------

const STOP_GRAMS = new Set([
  '什么', '怎么', '为什', '么样', '怎样', '为何', '哪个', '哪些', '哪种', '多少',
  '那个', '这个', '那些', '这些', '一下', '上次', '最近', '现在', '今天', '明天',
  '是不', '不是', '有没', '没有', '能不', '可以', '应该', '我们', '你们', '他们',
  '知道', '觉得', '是不是', '就是', '还是', '还有', '一个'
])

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g

export function queryTerms(query) {
  const text = String(query ?? '').toLowerCase()
  const whole = new Set()
  const grams = new Set()
  for (const chunk of text.split(/[\s，。；、,.!?！？:：()（）【】「」“”"'…—\-/\\|]+/u)) {
    if (chunk === '') continue
    if (chunk.length >= 3) whole.add(chunk)
    else if (chunk.length === 2 && !STOP_GRAMS.has(chunk)) grams.add(chunk)
    for (const latin of chunk.match(/[a-z0-9_+#.]+/g) ?? []) {
      if (latin.length >= 2) whole.add(latin)
    }
    for (const run of chunk.match(CJK_RUN_RE) ?? []) {
      for (let i = 0; i + 1 < run.length && run.length > 2; i += 1) {
        const gram = run.slice(i, i + 2)
        if (!STOP_GRAMS.has(gram)) grams.add(gram)
      }
    }
  }
  return {
    whole: [...whole].slice(0, 16),
    grams: [...grams].slice(0, 60)
  }
}

function scoreAgainstTerms(lowerText, terms) {
  let wholeHits = 0
  for (const term of terms.whole) {
    if (lowerText.includes(term)) wholeHits += 1
  }
  let gramHits = 0
  for (const gram of terms.grams) {
    if (lowerText.includes(gram)) gramHits += 1
    if (gramHits >= 10) break
  }
  return wholeHits * 30 + gramHits * 3
}

function excludeTextSet(exclude) {
  if (!exclude) return null
  const list = exclude instanceof Set ? [...exclude] : Array.isArray(exclude) ? exclude : [exclude]
  return new Set(list.map((s) => String(s ?? '').trim()).filter(Boolean))
}

/** 非列表正文候选（跳过标题、空行、列表行）：让手写说明与约定也能被检索到。 */
function paragraphCandidates(cwd) {
  const out = []
  for (const slug of listTopicSlugs(cwd)) {
    const file = topicFilePath(cwd, slug)
    const raw = readText(file)
    const lines = raw.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim()
      if (trimmed === '' || trimmed.startsWith('#') || /^\s*[-*]\s+/.test(lines[i]) || trimmed.startsWith('|')) continue
      if (trimmed.length < 2) continue
      out.push({ topic: slug, id: entryId(slug, trimmed), text: trimmed, lineIndex: i, lines, file, kind: 'paragraph' })
    }
  }
  return out
}

function searchEntries(cwd, query, { limit = 3, exclude, skipIndexDuplicates = true, includeParagraphs = true, includeTopicName = true } = {}) {
  const terms = queryTerms(query)
  if (terms.whole.length === 0 && terms.grams.length === 0) return []
  const excluded = excludeTextSet(exclude)
  const indexContent = skipIndexDuplicates ? readText(join(memoryMdDir(cwd), INDEX_NAME)) : ''
  const pool = includeParagraphs ? [...allEntries(cwd), ...paragraphCandidates(cwd)] : allEntries(cwd)
  const scored = []
  const seenText = new Set()
  for (const entry of pool) {
    if (seenText.has(entry.text)) continue
    if (excluded !== null && (excluded.has(entry.text) || excluded.has(entry.id))) continue
    if (indexContent !== '' && indexContent.includes(entry.text)) continue
    const textScore = scoreAgainstTerms(entry.text.toLowerCase(), terms)
    const topicScore = includeTopicName ? scoreAgainstTerms(entry.topic.toLowerCase(), terms) : 0
    // 主题名命中时给额外加权，保证拿主题名当 query 能把对应主题的内容捞出来
    const score = textScore + (topicScore > 0 ? topicScore + 20 : 0)
    if (score <= 0) continue
    seenText.add(entry.text)
    scored.push({ score, entry })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, Math.max(1, Number(limit) || 3)).map((s) => s.entry)
}

/** 工具 read：按关键词带出处的条目与段落（主题名也参与匹配）。 */
export function readMemory(cwd, query, { limit = 6 } = {}) {
  const q = String(query ?? '').trim()
  if (q === '') return { items: [], text: '' }
  const found = searchEntries(cwd, q, { limit, skipIndexDuplicates: false })
  const items = found.map((e) => {
    const snippet = e.kind === 'paragraph' && e.text.length > 300 ? `${e.text.slice(0, 299)}…` : e.text
    return { id: e.id, topic: e.topic, file: `${e.topic}.md`, kind: e.kind, text: snippet }
  })
  return { items, text: items.map((i) => `${i.text}（出处：${i.file}）`).join('\n') }
}

/** 注入段用：当句关键词相关的 Top N 原句（非列表段落截到 80 字，防长说明撑爆预算）。 */
export function relatedLines(cwd, query, { limit = 3, exclude } = {}) {
  return searchEntries(cwd, query, { limit, exclude }).map((e) => (
    e.kind === 'paragraph' && e.text.length > 80 ? `${e.text.slice(0, 79)}…` : e.text
  ))
}

/** 工具 list 用：按主题（可选）列出条目及稳定 id，最近追加的排在前面。 */
export function listMemoryEntries(cwd, { topic = '', limit = 30 } = {}) {
  let list = allEntries(cwd)
  const topicRaw = String(topic ?? '').trim()
  if (topicRaw !== '') {
    const cleaned = cleanTopicName(topicRaw)
    if (!cleaned.ok) return []
    list = list.filter((e) => e.topic === cleaned.slug)
  }
  const cap = Math.max(1, Math.min(200, Number(limit) || 30))
  const out = []
  for (let i = list.length - 1; i >= 0 && out.length < cap; i -= 1) {
    const e = list[i]
    out.push({ id: e.id, topic: e.topic, file: `${e.topic}.md`, text: e.text })
  }
  return out
}

/** 当前 cwd 全部记忆条目纯文本行（给目的段 exclude 等消费方用）。 */
export function memoryLines(cwd) {
  return allEntries(cwd).map((e) => e.text)
}

/** md 记忆统计（health、/state、启动证据行共用）。 */
export function memoryStatsOf(cwd) {
  const slugs = listTopicSlugs(cwd)
  let entries = 0
  let chars = 0
  for (const slug of slugs) {
    const content = readText(topicFilePath(cwd, slug))
    entries += entriesFromContent(content).length
    chars += content.length
  }
  const indexText = readText(join(memoryMdDir(cwd), INDEX_NAME))
  const indexLines = indexText === '' ? 0 : indexText.replace(/\n$/, '').split('\n').length
  return { topics: slugs.length, entries, chars, indexLines }
}

/**
 * 记忆注入的内容哈希签名（不用目录 mtime：手改 md 或外部写入即使 mtime 精度粗也必变）。
 */
export function memorySignature(cwd) {
  const dir = memoryMdDir(cwd)
  let names = []
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.md') && !n.startsWith('_archive')).sort()
  } catch {
    return 'empty'
  }
  const parts = []
  for (const name of names) {
    parts.push(`${name}:${shortHash(readText(join(dir, name)))}`)
  }
  return shortHash(parts.join('|'))
}

/** 按行裁剪（不把 markdown 链接拦腰截断）。 */
function clipByLines(text, maxChars) {
  const body = String(text ?? '').trim()
  if (body.length <= maxChars) return body
  const lines = body.split('\n')
  const kept = []
  let used = 0
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 ? 1 : 0)
    if (kept.length > 0 && used + cost > maxChars - 20) break
    kept.push(line)
    used += cost
  }
  return `${kept.join('\n')}\n…（其余主题没全列出来，需要时用 soul_memory 的 read 搜关键词）`
}

/**
 * 拼记忆注入的主体（第一人称引导 + `_index.md` 原文 + 当句相关记忆 Top N）。
 * 没有索引内容也没有相关条目时返回空串（不塞空壳）。
 */
export function renderMemoryIndexBlock(cwd, {
  query = '',
  maxChars = 2000,
  includeRelated = true,
  relatedLimit = 3,
  memoryRecallTopK
} = {}) {
  const budget = Math.max(200, Math.trunc(Number(maxChars) || 2000))
  const indexRaw = readText(join(memoryMdDir(cwd), INDEX_NAME)).trim()

  let related = []
  const rawTopK = memoryRecallTopK === undefined || memoryRecallTopK === null || memoryRecallTopK === '' ? relatedLimit : memoryRecallTopK
  const topK = Math.max(1, Math.min(5, Math.trunc(Number(rawTopK)) || 1))
  if (includeRelated && query.trim().length >= 4) {
    related = relatedLines(cwd, query, { limit: topK })
  }
  const relatedBody = related.length > 0 ? related.map((l) => `- ${l}`).join('\n') : ''
  const relatedBlock = relatedBody === '' ? '' : `\n\n刚刚聊到的相关记忆：\n${relatedBody}`
  if (indexRaw === '' && relatedBlock === '') return ''

  const lead = indexRaw !== ''
    ? '这些是我记住的事，关于他的习惯和我们的约定。下面是我的记忆目录，觉得哪条和现在在聊的有关，我可以自己翻出来看：'
    : '刚刚聊到的这些事，我记得相关的一点：'
  if (indexRaw === '') {
    const body = relatedBody.slice(0, Math.max(20, budget - 20))
    return `${lead}\n${body}`.slice(0, budget)
  }
  const indexRoom = Math.max(80, budget - lead.length - relatedBlock.length - 2)
  const indexShown = clipByLines(indexRaw, indexRoom)
  const out = `${lead}\n${indexShown}${relatedBlock}`
  return out.length > budget ? `${out.slice(0, budget - 1)}…` : out
}
