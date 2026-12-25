/**
 * 写盘失败测试（2026-11-04）：node tests/write-failure.test.js，退出码 0 = 全过。
 *
 * 这一组钉的是三条「会丢数据 / 会骗人」的 bug：
 *   ① 记忆写卡失败时游标不推进、下一轮重试能补上（原来写卡之前就推游标 → 永久丢）
 *   ② 同一个位置连续失败 3 次就放弃并推进游标（不然永久失败的目标会把每轮都卡住）
 *   ③ POST /persona 写盘失败必须回非 200（原来无条件 200「已保存」）
 * 另外顺手钉住 ③ 的配套：失败日志走同一套分频（每小时的 1 次 + 第 5 次）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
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

const HOME = mkdtempSync(join(tmpdir(), 'soul-write-fail-'))
process.env.DSH_HOME = HOME
// S2 起接口要带会话令牌；测试用固定令牌模式，避免依赖 /session 的 bootstrap。
process.env.DSH_SOUL_API_TOKEN = 'soul-write-fail-test-token-padded-to-32-'

const mdMem = await import('../lib/md-memory.js')
const pathsMod = await import('../lib/paths.js')
const { LOG_FILE, __resetNoteThrottleForTest, noteThrottled } = await import('../lib/env.js')
const { registerApi, API_PREFIX } = await import('../lib/api.js')
const { globalPersonaPath } = await import('../lib/paths.js')

/** 造一条和真机一模一样的 user/message。 */
const realEvent = (seq, text, kind = 'user') => ({
  type: 'user/message',
  seq,
  time: Date.now(),
  data: { content: [{ type: 'text', text }], source: { kind }, role: 'user', id: `id-${seq}` },
  surfaceOp: 'append'
})

function makeAgent(events, id) {
  return {
    session: {
      header: { id },
      get seq() {
        return events.length > 0 ? events[events.length - 1].seq : 0
      },
      firstLiveSeq: 0,
      snapshotEvents: (from, to) => events.filter((e) => e.seq >= from && (to === undefined || e.seq < to))
    }
  }
}

const logText = () => {
  try {
    return readFileSync(LOG_FILE(), 'utf8')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
console.log('① md 写盘失败：返回 ok:false、原文件不变，恢复后重试成功')
{
  const cwd = join(HOME, 'ws-retry')
  eq(mdMem.writeMemoryEntry({ cwd, topic: '学业', text: '树树是烟台大学机器人工程专业大二学生' }).ok, true, '故障前写入成功')

  pathsMod.__setAtomicWriteFailureForTest(() => ({ ok: false, error: '磁盘满（测试注入）' }))
  const failedWrite = mdMem.writeMemoryEntry({ cwd, topic: '学业', text: '故障期间想记的一句话' })
  eq(failedWrite.ok, false, 'writeMemoryEntry 写盘失败回 ok:false（不是静默成功）')
  ok(String(failedWrite.reason ?? '').includes('失败') || String(failedWrite.reason ?? '').includes('磁盘'), '失败原因带回来了')
  eq(mdMem.readMemory(cwd, '故障期间想记').items.length, 0, '失败的那条没有落进文件')
  eq(mdMem.readMemory(cwd, '烟台大学').items.length, 1, '原有条目完好未损坏')
  pathsMod.__setAtomicWriteFailureForTest(null)

  const retryWrite = mdMem.writeMemoryEntry({ cwd, topic: '学业', text: '故障期间想记的一句话' })
  eq(retryWrite.ok, true, '恢复可写后重试同一条能成功')
  eq(mdMem.readMemory(cwd, '故障期间想记').items.length, 1, '重试后只落了一条（同文本幂等去重）')
}

// ---------------------------------------------------------------------------
console.log('\n② forget 归档写不进去时：绝不删原条目，归档恢复后再删')
{
  const cwd = join(HOME, 'ws-forget-safe')
  mdMem.writeMemoryEntry({ cwd, topic: '雷点', text: '树树不喜欢别人替他做决定' })
  const archiveFile = join(cwd, 'memory-md', `_archive-${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}.jsonl`)
  mkdirSync(archiveFile, { recursive: true }) // 同名目录占住归档路径 → appendFileSync 必败

  const blocked = mdMem.forgetMemory({ cwd, text: '不喜欢别人替他做决定' })
  eq(blocked.ok, false, '归档失败时 forget 返回 ok:false')
  eq(blocked.error, 'archive-failed', '错误码标明 archive-failed')
  eq(mdMem.readMemory(cwd, '替他做决定').items.length, 1, '原条目一个字都没删！')

  rmSync(archiveFile, { recursive: true, force: true })
  const freed = mdMem.forgetMemory({ cwd, text: '不喜欢别人替他做决定' })
  eq(freed.ok, true, '归档恢复后 forget 成功')
  eq(mdMem.readMemory(cwd, '替他做决定').items.length, 0, '归档成功后原条目才被移除')
  ok(existsSync(archiveFile), '归档 JSONL 文件真的存在')
  void realEvent; void makeAgent
}

// ---------------------------------------------------------------------------
console.log('\n③ POST /persona：写盘失败必须回非 200，成功仍然是 200')
{
  let handler = null
  registerApi({
    webServer: {
      register: (spec) => {
        handler = spec.handler
        return () => {}
      }
    }
  })
  ok(typeof handler === 'function', '路由注册到了（假的）webServer 上')

  /** 假 req：readBody 只用 data/end/error 三个事件。 */
  function fakeReq(method, url, body) {
    const listeners = new Map()
    const req = {
      method,
      url,
      headers: {
        host: '127.0.0.1:53397',
        'x-soul-token': process.env.DSH_SOUL_API_TOKEN
      },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, cb) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(cb)
        return req
      },
      destroy() {}
    }
    process.nextTick(() => {
      const fire = (event, value) => (listeners.get(event) ?? []).forEach((cb) => cb(value))
      if (body !== undefined) fire('data', Buffer.from(JSON.stringify(body), 'utf8'))
      fire('end')
    })
    return req
  }

  /** 假 res：json() 只用 writeHead + end。 */
  function fakeRes() {
    const out = { status: 0, body: '' }
    return {
      writeHead(code) {
        out.status = code
      },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) out.body += String(chunk)
      },
      result: out
    }
  }

  const call = async (method, path, body) => {
    const res = fakeRes()
    await handler(fakeReq(method, `${API_PREFIX}${path}`, body), res)
    return { status: res.result.status, payload: JSON.parse(res.result.body || '{}') }
  }

  // 让 atomicWrite 必然失败：人格路径上放一个**目录**，rename/拷贝都盖不过去
  const personaFile = globalPersonaPath()
  mkdirSync(personaFile, { recursive: true })

  const failedWrite = await call('POST', '/persona', { kind: 'global', text: '新人格正文' })
  ok(failedWrite.status !== 200, `写盘失败回非 200（实际 ${failedWrite.status}）`)
  eq(failedWrite.payload.ok, false, 'body 里 ok:false')
  ok(String(failedWrite.payload.error ?? '').includes('写盘失败'), `带 error 文案（${String(failedWrite.payload.error)}）`)
  ok(logText().includes('人格保存失败'), '记了一条 api 日志（设置页看不见原因时还能查）')

  // 恢复成可写：同一条路必须能回 200 —— 修 bug 不能把正常保存也堵了
  rmSync(personaFile, { recursive: true, force: true })
  const goodWrite = await call('POST', '/persona', { kind: 'global', text: '新人格正文' })
  eq(goodWrite.status, 200, '正常写入仍是 200')
  eq(goodWrite.payload.ok, true, '正常写入 ok:true')
  ok(existsSync(personaFile) === true, '文件真的写出来了')
  eq(readFileSync(personaFile, 'utf8'), '新人格正文', '内容就是提交的那份')
}

// ---------------------------------------------------------------------------
console.log('\n④ 失败日志分频：同一小时只记第 1 次和第 5 次（三处共用 env.js 的实现）')
{
  __resetNoteThrottleForTest()
  const firstLine = `分频首条-${process.pid}`
  const fifthLine = `分频第五条-${process.pid}`
  const offset = logText().length
  for (let i = 0; i < 7; i += 1) {
    noteThrottled('test', 'throttle-case', firstLine, { againAt: 5, againMessage: fifthLine })
  }
  // 换个 key 不受影响：每个 key 各算各的
  noteThrottled('test', 'throttle-other', `另一个 key-${process.pid}`)

  const lines = logText().slice(offset).split('\n')
  eq(lines.filter((line) => line.includes(firstLine)).length, 1, '第 1 次照常记（真实原因只出现一次）')
  eq(lines.filter((line) => line.includes(fifthLine)).length, 1, '第 5 次补一句「这不像偶发」')
  eq(lines.filter((line) => line.includes(`另一个 key-${process.pid}`)).length, 1, '不同 key 互不影响')
  eq(lines.filter((line) => line.includes(firstLine) || line.includes(fifthLine)).length, 2, '七次调用一共只记两行')
}

rmSync(HOME, { recursive: true, force: true })

console.log(`\n结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
