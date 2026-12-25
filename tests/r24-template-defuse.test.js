/**
 * R24 · `{{变量}}` 打死整轮（2026-12-14，用户邮件报的线上事故）
 *
 * 现象：DSH 0.3.0-rc.1 会把段落文本里的 `{{名字}}` 当模板变量展开，未注册的名字直接抛
 *   unknown prompt variable "user" in context "soul:memory"
 * —— **整轮失败**，而且报错只指到段落名，指不到是哪条数据带进来的。
 *
 * 根因：只有人格段套了 defuseTemplate，笔记 / 记忆 / 目的 / 心里话都没护住；
 * 而 `{{user}}` 在中文角色扮演圈是常见写法（双花括号指代角色），迟早会撞上。
 *
 * 这一组测试守两件事：
 *   ① defuseTemplate 本身：完整对、嵌套对、幂等、正常文本零影响；
 *   ② **接线**：把真实插件装起来，抓宿主收到的每个段落定义，逐段调 text()，
 *      确保没有任何一段把 `{{` 漏出去 —— 只测函数不测接线，就是报 0.9.13 那种「假绿」。
 */
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = join(import.meta.dirname ?? process.cwd(), '..')
const imp = (p) => import(pathToFileURL(join(root, 'lib', p)).href)

let passed = 0
let failed = 0
const ok = (c, n, extra = '') => { if (c) { passed += 1; console.log(`  ✓ ${n}`) } else { failed += 1; console.error(`  ✗ ${n}${extra ? `  ← ${extra}` : ''}`) } }
const eq = (a, e, n) => ok(JSON.stringify(a) === JSON.stringify(e), `${n}${JSON.stringify(a) === JSON.stringify(e) ? '' : `（实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(e)}）`}`)

const sandbox = mkdtempSync(join(tmpdir(), 'soul-r24-'))
process.env.DSH_HOME = sandbox
mkdirSync(join(sandbox, 'agents'), { recursive: true })

// ---------------------------------------------------------------------------
console.log('① defuseTemplate：只动双花括号，且幂等')
// ---------------------------------------------------------------------------
{
  const { defuseTemplate } = await imp('core/prompt-guard.js')
  eq(defuseTemplate('我是 {{user}}，他是 {{char}}'), '我是 {user}，他是 {char}', '完整变量降级')
  eq(defuseTemplate('{{{user}}}'), '{user}', '三层花括号也降干净（反复替换到不动点）')
  eq(defuseTemplate('{{ user }}'), '{ user }', '带空格也算')
  eq(defuseTemplate('没有变量的普通文本'), '没有变量的普通文本', '普通文本零影响')
  eq(defuseTemplate('单个 { 或 } 不动'), '单个 { 或 } 不动', '单花括号不动')
  eq(defuseTemplate(defuseTemplate('{{user}}')), '{user}', '幂等')
  eq(defuseTemplate(''), '', '空串')
  eq(defuseTemplate(undefined), '', 'undefined 不炸')
}

// ---------------------------------------------------------------------------
console.log('② hardenSystemPrompt：注册口统一降级，其它字段照旧')
// ---------------------------------------------------------------------------
{
  const { hardenSystemPrompt } = await imp('core/prompt-guard.js')
  const captured = []
  const raw = { context: (def) => { captured.push(def); return () => {} }, version: 7 }
  const safe = hardenSystemPrompt(raw)
  eq(safe.version, 7, '非 context 字段照旧（原型链）')
  safe.context({ name: 'x', order: 1, text: () => '数据里写了 {{user}}' })
  const out = captured[0].text({})
  ok(!out.includes('{{'), '出门时已经没有双花括号', out)
  ok(out.includes('{user}'), '内容还在，只是降级')
  eq(captured[0].name, 'x', '段落元信息原样透传')
  // 字符串型 text（有些段直接给常量）
  safe.context({ name: 'y', text: '常量 {{user}}' })
  // 守卫：包装被拆掉时这里会变成字符串，别让测试自己抛错 —— 要让它**报红**，
  // 而不是崩在这一行（否则后面的接线断言根本跑不到）。
  const stringText = captured[1].text
  ok(typeof stringText === 'function', '字符串型 text 也被包成函数')
  if (typeof stringText === 'function') {
    ok(!stringText({}).includes('{{'), '字符串型 text 也被降级')
  }
  // 缺服务时原样返回，不炸
  eq(hardenSystemPrompt(undefined), undefined, '没有服务时原样返回')
  eq(hardenSystemPrompt({}), {}, '形状不对时原样返回')
}

// ---------------------------------------------------------------------------
console.log('③ 接线：真实插件装起来，逐段喂含 {{user}} 的数据')
// ---------------------------------------------------------------------------
{
  const paths = await imp('paths.js')
  paths.ensureDirs()
  const store = await imp('store.js')
  const mod = await imp('index.js')
  const notesMod = await imp('notes.js')
  const moodMod = await imp('mood.js')
  const diaryMod = await imp('diary.js')
  const selfMod = await imp('diary/self.js')
  const purposeMod = await imp('purpose.js')

  const POISON = '{{user}}'
  store.saveConfig({
    enabled: true,
    memoryEnabled: true,
    notesEnabled: true,
    purposeEnabled: true,
    moodEnabled: true,
    diaryEnabled: true,
    ownerName: POISON,
    relationship: POISON
  })

  // 人格文件
  writeFileSync(paths.globalPersonaPath(), `# 你是谁\n\n我是 ${POISON} 的搭子。\n`, 'utf8')
  // 笔记
  notesMod.writeNote({ title: '带模板变量的笔记', content: `笔记里写着 ${POISON}` })
  // md 记忆（cwd='' 对应默认 agents 目录下的 memory-md）
  const mdMem = await imp('md-memory.js')
  mdMem.writeMemoryEntry({ cwd: '', topic: '日常', text: `记忆里写着 ${POISON}` })
  void moodMod
  // 今天流水
  mkdirSync(join(sandbox, 'agents', 'diary', 'conversations'), { recursive: true })
  const today = diaryMod.todayKey(Date.now())
  writeFileSync(
    join(sandbox, 'agents', 'diary', 'conversations', `${today}.jsonl`),
    JSON.stringify({ t: Date.now(), role: 'user', text: `流水里写着 ${POISON}`, sid: 's1' }) + '\n',
    'utf8'
  )
  // 心里话（按月文件）
  const monthFile = paths.diarySelfMonthPath(selfMod.selfMonthKeyOf(today))
  mkdirSync(join(sandbox, 'agents', 'diary', 'self'), { recursive: true })
  writeFileSync(monthFile, `# ${selfMod.selfMonthKeyOf(today)}\n\n## ${today}\n\n心里话里写着 ${POISON}\n`, 'utf8')
  // 目的
  const st = store.purposeState()
  if (st && Array.isArray(st.goals)) {
    st.goals.push({ id: 'g1', text: `目标里写着 ${POISON}`, kind: 'curious', createdAt: Date.now(), lastServedAt: 0 })
    store.savePurposeState(st)
  }

  const definitions = []
  const ctx = {
    get(key) {
      if (key === 'tools') return { register: () => () => {} }
      if (key === 'webServer') return { register: () => () => {} }
      if (key === 'systemPrompt') return { context: (def) => { definitions.push(def); return () => {} } }
      return undefined
    },
    effect(fn) { return fn() },
    slots: { inject() {}, register() { return () => {} } }
  }
  mod.apply(ctx)

  ok(definitions.length >= 4, `抓到 ${definitions.length} 个段落定义`)

  const agent = {
    session: {
      header: { id: 'r24-session', cwd: '' },
      seq: 3,
      snapshotEvents: () => [
        { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: POISON }] } },
        { type: 'assistant/message', seq: 2, data: { content: [{ type: 'text', text: '嗯' }] } }
      ]
    }
  }

  let sawPoison = 0
  for (const def of definitions) {
    let text = ''
    try {
      text = typeof def.text === 'function' ? def.text({ agent }) : String(def.text ?? '')
    } catch (error) {
      ok(false, `段落 ${def.name} 渲染抛错：${error.message}`)
      continue
    }
    ok(typeof text === 'string', `${def.name} 返回字符串`)
    ok(!text.includes('{{'), `${def.name} 没有漏出双花括号`, text.includes('{{') ? text.slice(Math.max(0, text.indexOf('{{') - 40), text.indexOf('{{') + 40) : '')
    if (text.includes('{user}') || text.includes(POISON.replace('{{', '{').replace('}}', '}'))) sawPoison += 1
  }
  ok(sawPoison > 0, '确实有数据流过（不是靠空串通过的）', `命中 ${sawPoison} 段`)
}

rmSync(sandbox, { recursive: true, force: true })
console.log('')
console.log(`结果：${passed} 过 / ${failed} 败`)
process.exit(failed === 0 ? 0 : 1)
