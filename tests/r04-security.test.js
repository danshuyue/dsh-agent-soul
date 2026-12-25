/**
 * R04 · 安全收口（第三份报告 P1-S1…S4、P2-14）+ P1-D7/D8
 *
 * S1  GET /persona 绕过 cwd 归属校验，且返回全文
 * S2  normalizeCwdParam 接受 UNC 并直接 statSync（SMB 凭据外发 + 事件循环冻结）
 * S3  sec-fetch-site 值拼错（'samesite' ≠ 'same-site'），同站防线是死代码
 * S4  多处 handler 仍把 error.message 原文回给客户端（含绝对路径）
 * P2-14  POST /memory 的 edit 分支绕过脱敏
 * P1-D7  maintain 无视 projectMemoryEnabled
 * P1-D8  容量到顶且无可压缩项时 addRecord 照样 push
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const imp = (p) => import(pathToFileURL(join(root, 'lib', p)).href)

const sandbox = mkdtempSync(join(tmpdir(), 'soul-r04-sec-'))
const outside = mkdtempSync(join(tmpdir(), 'soul-r04-out-'))
process.env.DSH_HOME = sandbox
process.env.DSH_SOUL_API_TOKEN = 'r04-security-token-padded-to-32-chars'
delete process.env.DSH_SOUL_ALLOW_REMOTE_API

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

writeFileSync(join(outside, 'AGENT.md'), 'R04_OUTSIDE_SECRET\n', 'utf8')
mkdirSync(join(sandbox, 'agents'), { recursive: true })

const { ensureDirs, __setAtomicWriteFailureForTest } = await imp('paths.js')
ensureDirs()
const { registerApi, API_PREFIX } = await imp('api.js')
const { normalizeCwdParam, isExistingDirectory } = await imp('http/sessions.js')
const { issueSessionToken } = await imp('core/api-token.js')
const { setFallbackCwd } = await imp('tool.js')
const mdMem = await imp('md-memory.js')
const store = await imp('store.js')

let handler = null
registerApi({ webServer: { register(spec) { handler = spec.handler; return () => {} } } })

function fakeReq(method, url, body, headers = {}) {
  const listeners = new Map()
  const req = {
    method, url,
    headers: { host: '127.0.0.1:53397', 'x-soul-token': process.env.DSH_SOUL_API_TOKEN, ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    on(e, cb) { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(cb); return req },
    destroy() {}
  }
  process.nextTick(() => {
    const fire = (e, v) => (listeners.get(e) ?? []).forEach((cb) => cb(v))
    if (body !== undefined) fire('data', Buffer.from(JSON.stringify(body), 'utf8'))
    fire('end')
  })
  return req
}
function fakeRes() {
  const out = { status: 0, body: '' }
  return { writeHead(c) { out.status = c }, end(c) { if (c != null) out.body += String(c) }, result: out }
}
async function call(method, p, body) {
  const res = fakeRes()
  await handler(fakeReq(method, `${API_PREFIX}${p}`, body), res)
  let json = null
  try { json = JSON.parse(res.result.body) } catch { /* 非 JSON */ }
  return { status: res.result.status, json, raw: res.result.body }
}

// ---------------------------------------------------------------------------
console.log('S1 · GET /persona 必须过归属校验，且不返回未授权目录的全文')
// ---------------------------------------------------------------------------
{
  const denied = await call('GET', `/persona?kind=project&cwd=${encodeURIComponent(outside)}`)
  eq(denied.status, 400, '未登记目录 → 400')
  eq(denied.json?.cwdSource, 'rejected-unowned', 'cwdSource 说明是归属问题')
  ok(!String(denied.raw).includes('R04_OUTSIDE_SECRET'), '响应体里没有那个目录的正文')

  // 宿主给的目录 → 允许（模拟当前会话）。
  // 注意 GET /persona 读的是 DSH_HOME 里存的项目人格（storedProjectPersonaPath），
  // 不是 cwd 下的 AGENT.md —— 所以先用 POST 写一份，再读回来。
  setFallbackCwd(outside)
  const wrote = await call('POST', '/persona', { kind: 'project', cwd: outside, text: '# 项目\nR04_OUTSIDE_SECRET' })
  eq(wrote.status, 200, '授权目录可以先写入项目人格')
  const allowed = await call('GET', `/persona?kind=project&cwd=${encodeURIComponent(outside)}`)
  setFallbackCwd(sandbox)
  eq(allowed.status, 200, '宿主给的目录 → 200')
  ok(String(allowed.json?.text ?? '').includes('R04_OUTSIDE_SECRET'), '授权目录的正文可以读到')
}

// ---------------------------------------------------------------------------
console.log('S2 · UNC/设备路径在字符串阶段拒绝；未授权路径不碰磁盘')
// ---------------------------------------------------------------------------
{
  ok(normalizeCwdParam('\\\\attacker.com\\share') === null, 'UNC 拒绝')
  ok(normalizeCwdParam('\\\\?\\C:\\Windows') === null, '设备命名空间拒绝')
  ok(normalizeCwdParam('\\\\.\\PhysicalDrive0') === null, '设备路径拒绝')

  // 未归属 + 不存在：判成 rejected-unowned（说明归属是纯字符串判的，没 stat）
  const ghost = join(outside, 'no-such-subdir')
  const r1 = await call('GET', `/state?cwd=${encodeURIComponent(ghost)}`)
  eq(r1.json?.workspace?.cwdSource, 'rejected-unowned', '未归属的不存在路径 → rejected-unowned（没碰磁盘）')

  // 已归属 + 不存在：才走到存在性检查，判成 rejected
  const { registerProject } = await imp('core/registry.js')
  registerProject(ghost, {})
  const r2 = await call('GET', `/state?cwd=${encodeURIComponent(ghost)}`)
  eq(r2.json?.workspace?.cwdSource, 'rejected', '已登记但目录已不存在 → rejected（此时才 stat）')
  ok(isExistingDirectory(ghost) === false, 'isExistingDirectory 直接验证也不存在')
}

// ---------------------------------------------------------------------------
console.log('S3 · sec-fetch-site 用规范值（same-site 必拒、same-origin 放行）')
// ---------------------------------------------------------------------------
{
  // fixed 模式下 /session 不发放，所以这一段先把启动环境令牌摘掉
  const savedToken = process.env.DSH_SOUL_API_TOKEN
  delete process.env.DSH_SOUL_API_TOKEN
  try {
    const mk = (site) => ({ headers: { 'sec-fetch-site': site } })
    eq(issueSessionToken(mk('cross-site')).status, 403, 'cross-site → 403')
    eq(issueSessionToken(mk('same-site')).status, 403, 'same-site → 403（这条以前因为拼错而失效）')
    eq(issueSessionToken(mk('SAME-SITE')).status, 403, '大小写不敏感')
    const sameOrigin = issueSessionToken(mk('same-origin'))
    eq(sameOrigin.ok, true, 'same-origin → 发放')
    const none = issueSessionToken(mk('none'))
    eq(none.ok, true, 'none（地址栏直接打开）→ 发放')
  } finally {
    if (savedToken !== undefined) process.env.DSH_SOUL_API_TOKEN = savedToken
  }
}

// ---------------------------------------------------------------------------
console.log('S4 · 写盘失败对外固定文案，原因只进日志')
// ---------------------------------------------------------------------------
{
  __setAtomicWriteFailureForTest(() => ({ ok: false, error: `EPERM: rename '${sandbox}\\AGENT.md.tmp' -> '${sandbox}\\AGENT.md'` }))
  let res
  try {
    res = await call('POST', '/persona', { kind: 'global', text: '# 测试人格' })
  } finally {
    __setAtomicWriteFailureForTest(null)
  }
  eq(res.status, 500, '写盘失败 → 500')
  ok(String(res.json?.error ?? '').includes('写盘失败'), '文案仍然说是写盘失败（不丢语义）')
  ok(!String(res.raw).includes('AGENT.md.tmp'), '响应体里没有临时文件路径')
  ok(!String(res.raw).includes(sandbox), '响应体里没有 DSH_HOME 绝对路径')
  ok(/SOUL_[a-z0-9]+/i.test(String(res.json?.code ?? '')), '带追踪码，便于对日志')
}

// ---------------------------------------------------------------------------
console.log('P2-14 · 设置页 edit 也要脱敏')
// ---------------------------------------------------------------------------
{
  const ws = join(sandbox, 'ws-edit-http')
  mkdirSync(ws, { recursive: true })
  const q = '?cwd=' + encodeURIComponent(ws)
  const added = await call('POST', '/memory', { cwd: ws, action: 'write', topic: '脱敏测试', text: '编辑脱敏测试：原始内容' })
  eq(added.status, 200, '先写入一条用于编辑（实际 ' + added.status + ' ' + added.raw + '）')
  const listed = await call('GET', '/memory' + q)
  const id = listed.json?.entries?.find((e) => e.text.includes('编辑脱敏测试'))?.id
  ok(typeof id === 'string' && id.length > 0, '从 GET /memory 拿到稳定条目 id')

  const edited = await call('POST', '/memory', {
    cwd: ws, action: 'edit', id,
    text: '我的卡号 6222020200112233445 请不要存下来'
  })
  eq(edited.status, 200, 'edit 成功（实际 ' + edited.status + ' ' + edited.raw + '）')
  const afterList = await call('GET', '/memory' + q)
  const after = afterList.json?.entries?.find((e) => String(e.text).includes('请不要存下来'))
  ok(after !== undefined, '编辑后的条目还在')
  ok(!String(after?.text ?? '').includes('6222020200112233445'), '卡号被脱敏（不再原样落盘）')
}

// ---------------------------------------------------------------------------
console.log('D7 · 整理索引不改动主题文件内容，且清死指针、保模型措辞')
// ---------------------------------------------------------------------------
{
  const cwd = join(sandbox, 'ws-maintain-md')
  mdMem.writeMemoryEntry({ cwd, topic: '嵌入式学习', text: '树树在学 STM32 定时器' })
  mdMem.writeMemoryEntry({ cwd, topic: '生活习惯', text: '树树喝咖啡不加糖' })
  const topicBefore = readFileSync(join(cwd, 'memory-md', '嵌入式学习.md'), 'utf8')
  writeFileSync(join(cwd, 'memory-md', '_index.md'), '# 我的记忆目录\n\n## 置顶常驻\n- 永远记住树树\n\n## 主题索引\n- [嵌入式学习](嵌入式学习.md) — 我自己写的指针措辞\n- [幽灵](幽灵.md) — 不存在的文件\n')
  const r1 = mdMem.maintainIndex(cwd)
  eq(r1.ok, true, 'maintainIndex 成功')
  eq(r1.removed >= 1, true, '清掉了幽灵死指针')
  eq(r1.added >= 1, true, '给漏登记的生活习惯补了指针')
  const idxText = readFileSync(join(cwd, 'memory-md', '_index.md'), 'utf8')
  ok(idxText.includes('我自己写的指针措辞') && idxText.includes('- 永远记住树树'), '模型已有措辞与置顶区原样保留')
  ok(!idxText.includes('幽灵.md'), '死指针不在索引里')
  eq(readFileSync(join(cwd, 'memory-md', '嵌入式学习.md'), 'utf8'), topicBefore, '主题文件内容一个字没动')
  eq(mdMem.maintainIndex(cwd).changed, false, '再跑一次幂等（changed=false）')
}

// ---------------------------------------------------------------------------
console.log('D8 · 主题文件 30KB 上限：超限拒绝且不破坏已有内容')
// ---------------------------------------------------------------------------
{
  const cwd = join(sandbox, 'ws-cap-md')
  let n = 10000
  while (Buffer.byteLength('# 大主题\n\n' + '字'.repeat(n) + '\n') < mdMem.MAX_TOPIC_BYTES - 150) n += 5
  const bigBody = '# 大主题\n\n' + '字'.repeat(n) + '\n'
  const saved = mdMem.writeMemoryFile(cwd, '大主题', bigBody)
  eq(saved.ok, true, '接近 30KB 的主题文件能保存（' + Buffer.byteLength(bigBody) + ' 字节）')
  const beforeText = mdMem.readMemoryFile(cwd, '大主题').text
  const res = mdMem.writeMemoryEntry({ cwd, topic: '大主题', text: '再写一条超限内容' + '啊'.repeat(80) })
  eq(res.ok, false, '超 30KB 后 writeMemoryEntry 拒绝写入')
  ok(String(res.reason ?? '').includes('30KB'), '拒绝原因说明是 30KB 容量问题')
  eq(mdMem.readMemoryFile(cwd, '大主题').text, beforeText, '拒绝后原有内容逐字节不变')
}

console.log('')
console.log(`结果：${passed} 过 / ${failed} 败`)
rmSync(sandbox, { recursive: true, force: true })
rmSync(outside, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
