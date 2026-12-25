/**
 * redact.js —— 入库前脱敏（从旧 memory/signals.js 迁出的纯函数，零业务依赖）。
 *
 * 宁可少记一条细节，也不要把密钥、手机号、身份证、银行卡号写进长期 md 记忆。
 */

const REDACT_RULES = [
  [/\b(sk-[A-Za-z0-9_-]{8,})/g, '[密钥]'],
  [/\b([A-Za-z0-9_-]{24,})\b(?=[^\n]{0,20}(?:token|key|secret))/gi, '[令牌]'],
  [/\b1[3-9]\d{9}\b/g, '[手机号]'],
  [/\b\d{17}[\dXx]\b/g, '[身份证]'],
  [/QQ[:：\s]*(\d{5,12})/gi, '[QQ号]'],
  [/https?:\/\/[^\s，。；、）)]+/g, '[链接]']
]

function luhnLike(digits) {
  let sum = 0
  let dbl = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48
    if (dbl) { d *= 2; if (d > 9) d -= 9 }
    sum += d
    dbl = !dbl
  }
  return sum % 10 === 0
}

const CARD_CONTEXT_RE = /(?:银行卡|储蓄卡|信用卡|卡号|尾号|刷卡|银行卡号)\s*[:：]?\s*$/

function applyRules(text) {
  let out = String(text ?? '')
  out = out.replace(/\b(\d{16,19})\b/g, (m, digits, offset, full) => {
    if (/^[3-6]/.test(digits) && luhnLike(digits)) return '[卡号]'
    const before = full.slice(Math.max(0, offset - 8), offset)
    if (CARD_CONTEXT_RE.test(before)) return '[卡号]'
    return m
  })
  for (const [re, label] of REDACT_RULES) out = out.replace(re, label)
  return out
}

export function redact(text, maxChars = 600) {
  let out = applyRules(text).replace(/\s+/g, ' ').trim()
  const cap = Math.max(16, Math.trunc(Number(maxChars) || 600))
  if (out.length > cap) out = `${out.slice(0, cap - 1)}…`
  return out
}

/** 多行脱敏：保留换行与缩进（供 _index.md 等多行 markdown 使用），只替换敏感模式。 */
export function redactMultiline(text, maxChars = 65536) {
  let out = applyRules(text).replace(/\r\n/g, '\n').trim()
  const cap = Math.max(64, Math.trunc(Number(maxChars) || 65536))
  if (out.length > cap) out = `${out.slice(0, cap - 1)}…`
  return out
}
