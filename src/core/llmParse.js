/** Tolerant JSON extraction and incremental streaming field parsers for LLM replies. */

/**
 * Escape raw control characters (newlines/tabs) that appear INSIDE JSON string
 * literals. Models often emit multi-paragraph text with real line breaks, which
 * makes JSON.parse fail. Also drops trailing commas.
 */
export function repairJson(t) {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i]
    if (inStr) {
      if (esc) {
        out += ch
        esc = false
        continue
      }
      if (ch === '\\') {
        out += ch
        esc = true
        continue
      }
      if (ch === '"') {
        out += ch
        inStr = false
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        continue
      }
      if (ch === '\r') {
        out += '\\r'
        continue
      }
      if (ch === '\t') {
        out += '\\t'
        continue
      }
      out += ch
    } else {
      if (ch === '/' && t[i + 1] === '/') {
        while (i < t.length && t[i] !== '\n') i += 1
        if (i < t.length) out += '\n'
        continue
      }
      out += ch
      if (ch === '"') inStr = true
    }
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function extractBalancedJsonObject(str) {
  const start = str.indexOf('{')
  if (start < 0) return ''
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < str.length; i += 1) {
    const ch = str[i]
    if (inStr) {
      if (esc) {
        esc = false
      } else if (ch === '\\') {
        esc = true
      } else if (ch === '"') {
        inStr = false
      }
      continue
    }
    if (ch === '"') {
      inStr = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) return str.slice(start, i + 1)
    }
  }
  return ''
}

function tryParseJsonObject(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    try {
      return JSON.parse(repairJson(raw))
    } catch {
      return null
    }
  }
}

/** Check whether a raw LLM reply appears to contain an incomplete/truncated JSON object. */
export function looksTruncatedJson(raw) {
  const s = String(raw || '')
  const open = s.indexOf('{')
  if (open < 0) return false
  if (!s.includes('}')) return true
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = open; i < s.length; i += 1) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
    } else if (ch === '"') {
      inStr = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) return false
    }
  }
  return depth > 0 || inStr
}

/** Pull the first JSON object out of an LLM reply (tolerates code fences / prose). */
export function extractJson(text) {
  if (!text || typeof text !== 'string') return null
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  const candidates = []
  const seen = new Set()
  const addCandidate = (val) => {
    const c = String(val || '').trim()
    if (c && !seen.has(c)) {
      seen.add(c)
      candidates.push(c)
    }
  }

  const jsonFence = cleaned.match(/```json\s*([\s\S]*?)```/i)
  if (jsonFence) addCandidate(jsonFence[1])
  const genericFence = cleaned.match(/```(?:[a-z0-9_-]*)\s*([\s\S]*?)```/i)
  if (genericFence) addCandidate(genericFence[1])
  addCandidate(cleaned)

  for (const t of candidates) {
    const start = t.indexOf('{')
    const end = t.lastIndexOf('}')
    const sliced = start >= 0 && end > start ? t.slice(start, end + 1) : t
    const direct = tryParseJsonObject(sliced)
    if (direct) return direct
    const balanced = extractBalancedJsonObject(t)
    if (balanced && balanced !== sliced) {
      const parsed = tryParseJsonObject(balanced)
      if (parsed) return parsed
    }
  }
  return null
}

function skipWs(str, pos) {
  let i = pos
  while (i < str.length && /\s/.test(str[i])) i += 1
  return i
}

function readJsonString(str, quotePos) {
  let out = ''
  let i = quotePos + 1
  while (i < str.length) {
    const ch = str[i]
    if (ch === '"') {
      return { value: out, complete: true, nextIndex: i + 1 }
    }
    if (ch === '\\') {
      if (i + 1 >= str.length) {
        return { value: out, complete: false, nextIndex: str.length }
      }
      const esc = str[i + 1]
      if (esc === '"') {
        out += '"'
        i += 2
      } else if (esc === '\\') {
        out += '\\'
        i += 2
      } else if (esc === '/') {
        out += '/'
        i += 2
      } else if (esc === 'b') {
        out += '\b'
        i += 2
      } else if (esc === 'f') {
        out += '\f'
        i += 2
      } else if (esc === 'n') {
        out += '\n'
        i += 2
      } else if (esc === 'r') {
        out += '\r'
        i += 2
      } else if (esc === 't') {
        out += '\t'
        i += 2
      } else if (esc === 'u') {
        if (i + 6 > str.length) {
          const partialHex = str.slice(i + 2)
          if (/^[0-9a-fA-F]*$/.test(partialHex)) {
            return { value: out, complete: false, nextIndex: str.length }
          }
          out += 'u'
          i += 2
        } else {
          const hex = str.slice(i + 2, i + 6)
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16))
            i += 6
          } else {
            out += 'u'
            i += 2
          }
        }
      } else {
        out += esc
        i += 2
      }
      continue
    }
    out += ch
    i += 1
  }
  return { value: out, complete: false, nextIndex: str.length }
}

function skipJsonValue(str, pos) {
  const i = skipWs(str, pos)
  if (i >= str.length) return { complete: false, nextIndex: str.length }
  const ch = str[i]
  if (ch === '"') {
    const res = readJsonString(str, i)
    return { complete: res.complete, nextIndex: res.nextIndex }
  }
  if (ch === '{' || ch === '[') {
    let depth = 0
    let inStr = false
    let esc = false
    for (let k = i; k < str.length; k += 1) {
      const c = str[k]
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
        continue
      }
      if (c === '"') {
        inStr = true
      } else if (c === '{' || c === '[') {
        depth += 1
      } else if (c === '}' || c === ']') {
        depth -= 1
        if (depth === 0) return { complete: true, nextIndex: k + 1 }
      }
    }
    return { complete: false, nextIndex: str.length }
  }
  let k = i
  while (k < str.length) {
    const c = str[k]
    if (c === ',' || c === '}' || c === ']' || /\s/.test(c)) {
      return { complete: true, nextIndex: k }
    }
    k += 1
  }
  return { complete: false, nextIndex: str.length }
}

/**
 * Incrementally extract a top-level JSON string field from a partially streamed response.
 * Holds back incomplete escape sequences and ignores nested/quoted keys in other fields.
 * @returns {{ value: string, complete: boolean } | null}
 */
export function extractPartialJsonStringField(raw, fieldName) {
  if (!raw || typeof raw !== 'string' || !fieldName) return null
  const text = raw.replace(/^\uFEFF/, '')
  let start = -1
  const fenceMatch = text.match(/```(?:json)?/i)
  if (fenceMatch && typeof fenceMatch.index === 'number') {
    start = text.indexOf('{', fenceMatch.index + fenceMatch[0].length)
  }
  if (start < 0) start = text.indexOf('{')
  if (start < 0) return null

  let i = skipWs(text, start + 1)
  while (i < text.length) {
    const ch = text[i]
    if (ch === '}') return null
    if (ch === ',') {
      i = skipWs(text, i + 1)
      continue
    }
    if (ch !== '"') return null
    const keyRes = readJsonString(text, i)
    if (!keyRes.complete) return null
    i = skipWs(text, keyRes.nextIndex)
    if (i >= text.length || text[i] !== ':') return null
    i = skipWs(text, i + 1)
    if (i >= text.length) return null

    if (keyRes.value === fieldName) {
      if (text[i] !== '"') return null
      const valRes = readJsonString(text, i)
      return { value: valRes.value, complete: valRes.complete }
    }

    const skipped = skipJsonValue(text, i)
    if (!skipped.complete) return null
    i = skipWs(text, skipped.nextIndex)
  }
  return null
}
