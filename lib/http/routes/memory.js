/**
 * HTTP 路由 · memory.js（2026-12-25 改为工作区 memory-md/ 文件视图）。
 *
 * 只做当前/所选工作区 memory-md/ 下的文件列表与原文读写，不再碰旧记忆卡。
 * 路由字面量分支数由 route-behavior.test.js 钉死为 30，本文件不新增 route === 判断。
 */

import { purposeState, savePurposeState } from '../../store.js'
import {
  DEFAULT_TOPIC,
  INDEX_NAME,
  deleteMemoryTopic,
  forgetMemory,
  listMemoryEntries,
  listMemoryFiles,
  memoryMdDir,
  memoryStatsOf,
  readMemoryFile,
  writeMemoryEntry,
  writeMemoryFile
} from '../../md-memory.js'
import { closeGoal, openGoals } from '../../purpose.js'
import { resolveCwd, resolvePostCwd } from '../sessions.js'
import { json, readBody } from '../middleware.js'
import { note, sanitizeLogText } from '../../env.js'

/** 写侧 cwd：body.cwd 给了但被拒（未登记/不存在）时直接拒绝，不悄悄写去别的目录。 */
function cwdForWrite(ctx, body, query) {
  const given = resolvePostCwd(ctx, body)
  if (given.source === 'rejected' || given.source === 'rejected-unowned') {
    return { ok: false, source: given.source }
  }
  const cwd = given.source === 'body' ? given.cwd : resolveCwd(ctx, query).cwd
  return { ok: true, cwd, source: given.source }
}

export async function handleGetMemory(ctx, req, res, query, route) {
  const pick = resolveCwd(ctx, query)
  const cwd = pick.cwd
  const files = listMemoryFiles(cwd)
  const stats = memoryStatsOf(cwd)
  const requested = String(query.get('file') ?? query.get('name') ?? '').trim()
  const wanted = requested !== '' ? requested : (files.length > 0 ? files[0].name : '')

  let text = ''
  let file = ''
  if (wanted !== '') {
    const got = readMemoryFile(cwd, wanted)
    if (!got.ok) {
      return json(res, 404, { ok: false, error: got.reason, cwd, cwdSource: pick.source, files })
    }
    text = got.text
    file = got.name
  }

  return json(res, 200, {
    ok: true,
    cwd,
    cwdSource: pick.source,
    dir: memoryMdDir(cwd),
    files,
    file,
    text,
    total: stats.entries,
    entriesCount: stats.entries,
    stats,
    // 兼容仍按条目列表读取的旧调用方（最多 100 条，供调试查看）
    entries: listMemoryEntries(cwd, { limit: 100 })
  })
}

export async function handlePostMemory(ctx, req, res, query, route) {
  const body = await readBody(req)
  const action = String(body?.action ?? '').trim()
  const target = cwdForWrite(ctx, body, query)
  if (!target.ok) {
    return json(res, 400, { ok: false, error: 'cwd 未登记或不被允许', cwdSource: target.source })
  }
  const cwd = target.cwd

  if (action === 'save') {
    const name = String(body?.name ?? body?.file ?? body?.topic ?? '').trim()
    const content = typeof body?.content === 'string' ? body.content : body?.text
    const result = writeMemoryFile(cwd, name, content)
    if (!result.ok) {
      const status = result.error ? 500 : 400
      return json(res, status, { ok: false, error: result.reason ?? '保存失败' })
    }
    return json(res, 200, { ok: true, name: result.name, total: memoryStatsOf(cwd).entries })
  }

  if (action === 'write' || action === 'append') {
    const text = String(body?.text ?? '').trim()
    if (text === '') return json(res, 400, { ok: false, error: '内容不能为空' })
    const result = writeMemoryEntry({ cwd, topic: body?.topic || DEFAULT_TOPIC, text })
    if (result.ok !== true) {
      return json(res, result.error ? 500 : 400, { ok: false, error: result.reason ?? '写入失败' })
    }
    note('api', `设置页手动写入记忆 ${result.slug}.md：${sanitizeLogText(result.text.slice(0, 40))}`)
    return json(res, 200, { ok: true, name: `${result.slug}.md`, total: memoryStatsOf(cwd).entries })
  }

  if (action === 'edit') {
    // 按条目编辑：先归档移除旧条目（forgetMemory 内部保证先归档成功），再脱敏写入新文本。
    const id = String(body?.id ?? '').trim()
    const oldText = String(body?.oldText ?? '').trim()
    if (id === '' && oldText === '') return json(res, 400, { ok: false, error: 'edit 需要 id 或 oldText' })
    const existing = listMemoryEntries(cwd, { limit: 500 })
    const hit = id !== '' ? existing.find((e) => e.id === id) : existing.find((e) => e.text === oldText)
    if (!hit) return json(res, 404, { ok: false, error: '没找到这条记忆' })
    const removed = forgetMemory({ cwd, id: hit.id })
    if (!removed.ok) return json(res, 500, { ok: false, error: removed.reason ?? '旧条目归档删除失败' })
    const result = writeMemoryEntry({ cwd, topic: body?.topic || hit.topic, text: body?.text })
    if (!result.ok) {
      return json(res, result.error ? 500 : 400, { ok: false, error: `新内容写入失败（旧条目已在归档中）：${result.reason}` })
    }
    return json(res, 200, { ok: true, name: `${result.slug}.md`, total: memoryStatsOf(cwd).entries })
  }

  if (action === 'delete') {
    const fileName = String(body?.file ?? body?.name ?? '').trim()
    if (fileName !== '' && fileName !== INDEX_NAME) {
      const result = deleteMemoryTopic(cwd, fileName)
      if (!result.ok) return json(res, result.error ? 500 : 404, { ok: false, error: result.reason })
      return json(res, 200, { ok: true, total: memoryStatsOf(cwd).entries })
    }
    const result = forgetMemory({ cwd, id: body?.id, text: body?.text, topic: fileName === INDEX_NAME ? '' : body?.topic })
    if (!result.ok) {
      const status = result.error ? 500 : (String(result.reason ?? '').includes('没找到') ? 404 : 400)
      return json(res, status, { ok: false, error: result.reason ?? '删除失败' })
    }
    return json(res, 200, { ok: true, total: memoryStatsOf(cwd).entries })
  }

  return json(res, 400, { ok: false, error: `不认识的 action：${action}` })
}

export async function handlePostGoal(ctx, req, res, query, route) {
          const body = await readBody(req)
          const state = purposeState()
          const id = String(body?.id ?? '')
          const ok = closeGoal(state, id)
          if (!ok) return json(res, 404, { ok: false, goals: openGoals(state, { limit: 20 }) })
          // 2026-11-05：写盘失败必须回 500，不能让设置页显示「已放下」却没落盘。
          const saved = savePurposeState(state)
          if (saved.ok !== true) return json(res, 500, { ok: false, error: saved.error })
          return json(res, 200, { ok: true, goals: openGoals(state, { limit: 20 }) })
}
