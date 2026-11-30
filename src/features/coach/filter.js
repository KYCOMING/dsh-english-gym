import { cleanSessionText, extractTextFromBlocks } from '../phrase/session.js'

const MAX_INSTRUCTION_CHARS = 480

const BOILERPLATE_RE = new Set([
  '好的', '好', '好哒', '好嘞', '可以', '行', '行吧', '继续', '接着', '试试', '试试看',
  '开始', '开始吧', '提交', '提交吧', '谢谢', '感谢', '收到', '明白', '了解', '嗯', '嗯嗯',
  '对', '是的', '没错', '没问题', '看下', '看看', '下一步', '确认', '批准', '同意',
  'ok', 'okay', 'k', 'yes', 'no', 'yep', 'nope', 'yeah', 'sure', 'thanks', 'thx',
  'ty', 'continue', 'goahead', 'lgtm', 'done', 'nice', 'cool', 'good', 'great', 'go',
  'start', 'proceed', 'approved', 'confirm', 'retry', 'next',
])

const SPOKEN_LEAD_RE =
  /\b(?:please|could|can|would|should|why|how|what|when|where|which|help|check|explain|fix|debug|tell|show|make|do|does|did|is|are|was|were|have|has|need|want|trying|seems|looks)\b/i

const CLI_PROSE_RE =
  /\b(?:is|are|was|were|be|been|has|have|had|does|did|will|would|could|should|can|may|might|must|looks?|seems?|fails?|failed|keeps?|because|when|why|how|what|which|that|this|still|always|never|after|before|instead|please)\b/i

const CLI_CMD_RE =
  /^(?:npm|pnpm|yarn|bun|npx|node|deno|python3?|pip3?|uv|pytest|git|docker(?:-compose)?|kubectl|helm|terraform|curl|wget|ssh|scp|rsync|chmod|chown|mkdir|rm|cp|mv|ls|cat|grep|rg|sed|awk|find|tar|unzip|make|cmake|cargo|rustc|go|javac|java|mvn|gradle|ffmpeg|brew|apt(?:-get)?|systemctl|sudo)\b(?:\s|$)/

const SELECT_SQL_RE =
  /\bSELECT\s+(?:\*|[A-Za-z_][\w.*,\s`()"'-]{0,120}?)\s+FROM\s+(?!(?:the|a|an|this|that|these|those|my|your|our|their)\b)[A-Za-z_`"][\w.`"]*(?:\s+(?:AS\s+[A-Za-z_]\w*|[a-z]\d?))?(?:\s+(?:WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|GROUP|ORDER|HAVING|LIMIT|UNION|ON)\b|\s*;|\s*$)/i

const CODE_IDENT_RE =
  /\b(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-zA-Z]+_[a-zA-Z0-9_]+)\b/g

/**
 * Extract raw user text from a DSH `user/message` event.
 * Ignores non-user sources (timers, subagents, system triggers).
 */
export function extractUserMessageText(event) {
  if (!event || typeof event !== 'object' || event.type !== 'user/message') return ''
  const data = event.data
  if (!data || typeof data !== 'object') return ''
  if (data.source && data.source.kind && data.source.kind !== 'user') return ''
  return extractTextFromBlocks(data.content)
}

function clipInstruction(text, maxChars = MAX_INSTRUCTION_CHARS) {
  if (text.length <= maxChars) return text
  const slice = text.slice(0, maxChars)
  const boundary = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  )
  if (boundary >= Math.floor(maxChars * 0.45)) {
    return slice.slice(0, boundary + 1).trim()
  }
  return slice.trimEnd() + '…'
}

function isJsonBlob(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return false
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    return false
  }
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') return true
  } catch {
    /* fall through to non-Chinese JS literal check */
  }
  return !/[\u4e00-\u9fff]/.test(trimmed)
}

function isCliCommandLine(t, hasZh) {
  if (hasZh) return false
  if (/^\$\s+[a-zA-Z0-9_./~-]+(?:\s+|$)/.test(t)) return true
  if (!CLI_CMD_RE.test(t)) return false
  if (/\s--?[a-zA-Z0-9][\w-]*/.test(t)) return true
  if (/[|<>]|&&|\|\|/.test(t)) return true
  if (/\/[a-zA-Z0-9_.-]+/.test(t)) return true
  const words = t.split(/\s+/).filter(Boolean)
  return words.length <= 6 && !CLI_PROSE_RE.test(t)
}

function isStrongCodeOrLogLine(line) {
  const t = String(line || '').trim()
  if (!t) return false
  const hasZh = /[\u4e00-\u9fff]/.test(t)
  const hasZhSentencePunct = /[。！？；，、]/.test(t)

  // Unclosed markdown fences, single/block comments, preprocessors, decorators.
  if (/^```/.test(t)) return true
  if (/^(?:\/\/|\/\*|\*\/|<!--|-->|#!)/.test(t)) return true
  if (/^\*\s+@(?:param|returns?|type|typedef|property|throws|deprecated|example|see)\b/i.test(t)) return true
  if (/^#(?:include|define|ifdef|ifndef|endif|pragma|if|elif|else)\b/.test(t)) return true
  if (/^@(?:Override|Component|Injectable|Controller|Service|Repository|Entity|Test|Bean|Autowired|SuppressWarnings|media|keyframes|import|layer|supports|font-face)\b/i.test(t)) {
    return true
  }
  if (/^@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\s*\(/.test(t) || /^@[a-z_][a-z0-9_]*$/.test(t)) return true

  // Pure code symbol lines (e.g. "}", "});", "/>", "---").
  if (/^[\[\]{}();,<>/\\:=+*|&~^-]+$/.test(t) && (/[\[\]{}();<>/\\:=+*|&~^]/.test(t) || t.length >= 3)) {
    return true
  }

  // Git diff headers.
  if (/^(?:diff --git\b|index [0-9a-f]+\.\.[0-9a-f]+|(?:---|\+\+\+) (?:a\/|b\/|\/dev\/null)|@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/i.test(t)) {
    return true
  }

  // Stack traces, errors, timestamps, log levels, test runner summaries, HTTP headers/status.
  if (/^at\s+(?:async\s+)?[\w.$<>[\]]+\s*\(/.test(t) || /^at\s+(?:\/|[A-Za-z]:\\|\S+:\d+:\d+)/.test(t)) return true
  if (/^Traceback \(most recent call last\):/i.test(t) || /^File "[^"]+", line \d+/.test(t)) return true
  if (/^(?:[A-Z]\w*(?:Error|Exception|Panic|Failure)|AssertionError|Caused by):\s*/.test(t) || /^(?:ERR!|FATAL|PANIC)\b/.test(t)) {
    return true
  }
  if (/^(?:\[\s*)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?:\s*\])?(?:\s+|$)/.test(t)) {
    return true
  }
  if (/^\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]/.test(t)) return true
  if (/^\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\](?:\s|:|$)/.test(t)) return true
  if (/^(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)(?::|\s+\[|\s+-|\s+[A-Za-z0-9_./:-]+:)/.test(t)) {
    return true
  }
  if (/^[✔✖✗✓×]\s+/.test(t) || /^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+\d/.test(t)) {
    return true
  }
  if (/^(?:PASS|FAIL)\s+(?:\S+\.(?:js|ts|jsx|tsx|mjs|cjs|py|go|rs|java|test\b)|.*\(\d+(?:\.\d+)?\s*m?s\))/.test(t)) {
    return true
  }
  if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*\s+HTTP\/[\d.]+/i.test(t) || /^HTTP\/[\d.]+\s+\d{3}\b/i.test(t)) {
    return true
  }
  if (/^(?:Content-Type|Content-Length|Authorization|User-Agent|Accept|Accept-Encoding|Accept-Language|Cache-Control|Cookie|Set-Cookie|Host|Origin|Referer|X-[A-Za-z0-9-]+):\s*\S/i.test(t)) {
    return true
  }

  // Multi-language statement starters (guarded against English prose).
  if (/^import\s+(?:\*|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*\{[^}]*\})?)\s+from\s+['"][^'"]+['"]/.test(t)) return true
  if (/^import\s+['"][^'"]+['"]\s*;?$/.test(t) || /^import\s*\(/.test(t)) return true
  if (/^import\s+[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_][\w.]*(?:\s+as\s+[A-Za-z_]\w*)?)*\s*;?$/.test(t)) {
    return true
  }
  if (/^from\s+[A-Za-z_.][\w.]*\s+import\s+/.test(t)) return true
  if (/^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|abstract\s+class|interface|type|enum)\b/.test(t)) {
    return true
  }
  if (/^export\s+(?:default\s+)?(?:\{|\*|type\s+\{)/.test(t) || /^export\s+default\s+[A-Za-z_$][\w$]*\s*;?$/.test(t)) {
    return true
  }
  if (/^(?:const|let|var)\s+(?:\{[^}]*\}|\[[^\]]*\]|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/.test(t)) return true
  if (/^(?:let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^;]+)?;?$/.test(t) && !/^let\s+(?:us|me|it|them|him|her)\b/i.test(t)) {
    return true
  }
  if (/^(?:async\s+)?function\*?\s*(?:[A-Za-z_$][\w$]*\s*)?\(/.test(t)) return true
  if (/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\(/.test(t)) return true
  if (/^func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\(/.test(t)) return true
  if (/^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/.test(t)) return true
  if (/^(?:public|private|protected|internal|static|final|abstract|readonly|virtual|override|async)\s+(?:(?:static|final|async|readonly)\s+)*(?:class|interface|struct|enum|trait|void|int|long|float|double|boolean|bool|string|String|[A-Z]\w*(?:<[^>]+>)?)\s+[A-Za-z_]\w*/.test(t)) {
    return true
  }
  if (/^(?:class|interface|struct|enum|trait|impl)\s+[A-Za-z_]\w*(?:<[^>]*>)?(?:\s+(?:extends|implements|for)\s+[A-Za-z_][\w.<>,\s]*)?\s*[:{]/.test(t)) {
    return true
  }
  if (/^type\s+[A-Za-z_]\w*(?:<[^>]*>)?\s*=/.test(t)) return true
  if (/^package\s+[A-Za-z_][\w.]*\s*;?$/.test(t) || /^use\s+[A-Za-z_][\w:{}*,\s]*;$/.test(t)) return true

  // Control flow.
  if (/^(?:\}\s*)?(?:if|else\s+if|while|for(?:\s+await)?|switch|catch)\s*\([^)]*\)\s*\{?/.test(t)) return true
  if (/^\}\s*(?:else|catch|finally)\b/.test(t)) return true
  if (/^(?:try|else|finally)\s*:$/.test(t)) return true
  if (
    /^(?:if|elif|while|for|with|except)\b.+:\s*(?:#.*)?$/.test(t) &&
    !hasZhSentencePunct &&
    (/[=<>!+\-*/()[\].]|\b(?:in|is|not|and|or|as)\b/.test(t) || /^except\b/.test(t))
  ) {
    return true
  }
  if (
    /^(?:return|throw|yield|await)\b/.test(t) &&
    (
      /^(?:return|throw|yield)\s*(?:new\s+|null\b|undefined\b|true\b|false\b|-?\d+|[{\[\(<'"]|[A-Za-z_$][\w$.]*\s*\(|;?$)/.test(t) ||
      (!hasZh && /[;{}[\])]$/.test(t))
    )
  ) {
    return true
  }
  if (/^(?:case\s+(?:['"][^'"]*['"]|-?\d+|[A-Z_][\w.]*)|default)\s*:$/.test(t)) return true
  if (/^(?:case\s+\S+|default)\s*:\s*(?:return|break|throw|\{)/.test(t)) return true

  // SQL statements (strict enough to spare natural English like "Select the file from the folder").
  if (new RegExp('^' + SELECT_SQL_RE.source, 'i').test(t)) return true
  if (/^SELECT\s+(?:\*(?:\s*,\s*\S+)?|DISTINCT\s+\S+|[A-Za-z_]\w*\.[A-Za-z_*]+|[A-Za-z_][\w.`"()]*(?:\s+AS\s+[A-Za-z_]\w*)?(?:\s*,\s*[A-Za-z_][\w.`"()]+(?:\s+AS\s+[A-Za-z_]\w*)?)+)\s*$/i.test(t)) {
    return true
  }
  if (/^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+[A-Za-z_`"][\w.`"]*\s*(?:\(|VALUES\b|SELECT\b)/i.test(t)) return true
  if (/^UPDATE\s+[A-Za-z_`"][\w.`"]*\s+SET\s+[A-Za-z_`"][\w.`"]*\s*=/i.test(t)) return true
  if (/^DELETE\s+FROM\s+[A-Za-z_`"][\w.`"]*(?:\s+WHERE\b|\s*;|\s*$)/i.test(t)) return true
  if (/^(?:CREATE(?:\s+OR\s+REPLACE)?(?:\s+UNIQUE)?|ALTER|DROP)\s+(?:TABLE|INDEX|VIEW|DATABASE|SCHEMA|TRIGGER)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?[A-Za-z_`"]/i.test(t)) {
    return true
  }
  if (/^(?:(?:LEFT|RIGHT|INNER|OUTER|CROSS)\s+)?JOIN\s+[A-Za-z_`"][\w.`"]*(?:\s+(?:AS\s+)?\w+)?\s+ON\s+/i.test(t)) {
    return true
  }
  if (/^(?:WHERE|AND|OR)\s+[A-Za-z_`"][\w.`"]*\s*(?:=|!=|<>|<=|>=|<|>|\bIS\s+(?:NOT\s+)?NULL\b|\bIN\s*\(|\bLIKE\b)/i.test(t)) {
    return true
  }
  if (/^(?:ORDER|GROUP)\s+BY\s+[A-Za-z_`"][\w.`"]*(?:\s+(?:ASC|DESC))?(?:\s*,\s*[A-Za-z_`"][\w.`"]*)*(?:\s*;|\s*$)/i.test(t)) {
    return true
  }
  if (/^(?:LIMIT\s+\d+(?:\s+OFFSET\s+\d+)?|VALUES\s*\(.+\))\s*;?$/i.test(t)) return true

  // HTML / JSX / XML tag lines (strip before cleanSessionText removes tags and exposes inner text).
  if (/^<(?:\/?[A-Za-z][\w.:-]*|>)(?:\s[^>]*)?\/?>$/.test(t)) return true
  if (/^<([A-Za-z][\w.:-]*)(?:\s[^>]*)?>.*<\/\1>\s*;?$/.test(t)) return true
  if (/^<[A-Za-z][\w.:-]*(?:\s+[A-Za-z_:][\w.:-]*(?:=(?:\{[^}]*\}|"[^"]*"|'[^']*'))?)*\s*$/.test(t)) return true

  // CSS / SCSS selectors & declarations.
  if (/^(?:[.#:*][\w\-.*>+~:\[\]="'()\s,]*|(?:body|html|main|section|header|footer|nav|div|span|button|input|a|p|ul|li|h[1-6])(?:\s*[>+~]\s*[\w\-.#*:[\]]+)?)\s*\{$/i.test(t)) {
    return true
  }
  if (/^--[a-z0-9-]+\s*:\s*[^;]+;?$/i.test(t)) return true
  if (/^[a-z]+(?:-[a-z0-9]+)+\s*:\s*[^;]+;$/i.test(t)) return true
  if (/^(?:display|position|top|right|bottom|left|width|height|padding|margin|color|background|border|font|gap|flex|grid|opacity|transform|transition|animation|cursor|overflow|content|z-index)\s*:\s*[^;]+;$/i.test(t)) {
    return true
  }

  // .env / Shell / CLI commands.
  if (/^(?:export\s+)?[A-Z][A-Z0-9_]{1,}=.+$/i.test(t) && /^(?:export\s+)?[A-Z][A-Z0-9_]{1,}=/.test(t)) return true
  if (isCliCommandLine(t, hasZh)) return true

  // Object property line ending with comma (e.g. "tone: 'is-idle',").
  if (/^[A-Za-z_$][\w$]*\s*:\s*(?:['"`].*['"`]|-?\d+(?:\.\d+)?|true|false|null|undefined|\[.*\]|\{.*\})\s*,$/.test(t)) {
    return true
  }

  // Generic non-Chinese code density heuristics.
  if (!hasZh) {
    if (/(?:=>|===|!==|&&|\|\||::|\?\?)/.test(t)) return true
    if (/[{;]$/.test(t) && /[()[\]=<>:.]/.test(t)) return true
    if (/^(?:this\.|self\.)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*(?:\+=|-=|\*=|\/=|=(?!=))\s*(?:['"`\[{!\d-]|[A-Za-z_$][\w$.]*\s*\(|(?:true|false|null|undefined)\b)/.test(t)) {
      return true
    }
    const callMatches = t.match(/\b[A-Za-z_$][\w$]*\s*\(/g) || []
    if (callMatches.length >= 2) return true
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([^)]*\)\s*;?$/.test(t)) return true

    const nonSpace = t.replace(/\s+/g, '')
    if (nonSpace.length >= 8) {
      const codePunct = (nonSpace.match(/[{}()[\];=<>]/g) || []).length
      if (codePunct >= 3 && codePunct / nonSpace.length >= 0.18) return true
    }
  }

  return false
}

function isYamlKvLine(line) {
  const t = String(line || '').trim()
  if (!t || /[。！？；，、]/.test(t)) return false
  if (/^https?:\/\//i.test(t)) return false
  const m = t.match(/^(?:-\s+)?([A-Za-z_][\w.-]{0,40}):(?:\s+(.*))?$/)
  if (!m) return false
  const key = m[1]
  const val = (m[2] || '').trim()
  if (/^(?:Note|Tip|Warning|Error|Info|Hint|Example|Question|Answer|Summary|Step)$/i.test(key)) return false
  if (!val) return true
  if (/^\s{2,}/.test(line)) return true
  if (/[_-]|\./.test(key)) return true
  if (/^(?:true|false|null|none|yes|no|-?\d+(?:\.\d+)?|['"].*['"]|\[.*\]|\{.*\}|\/[\w./-]+|[\w.-]+\.[\w.-]+)$/i.test(val)) {
    return true
  }
  return !/\s/.test(val)
}

function isContinuationCodeLine(line) {
  const t = String(line || '').trim()
  if (!t) return false
  if (/^#/.test(t) && !/[。！？]/.test(t)) return true
  if (/^['"][^'"]*['"]\s*,?$/.test(t)) return true
  if (/^[A-Za-z_$][\w$]*\s*,$/.test(t)) return true
  if (/^FROM\s+(?!(?:the|a|an|this|that|these|those|my|your|our|their)\b)[A-Za-z_`"][\w.`"]*(?:\s+(?:AS\s+[A-Za-z_]\w*|[a-z]\d?))?\s*;?$/i.test(t)) {
    return true
  }
  if (!/[\u4e00-\u9fff]/.test(t) && /^\s{2,}\S/.test(line) && (!/[.!?]$/.test(t) || /[;,)\]}>]$/.test(t))) {
    return true
  }
  return false
}

function stripCodeAndLogLines(raw) {
  let text = String(raw || '')
  if (!text) return ''

  // Strip closed markdown fenced blocks and C-style block comments while preserving line breaks.
  text = text.replace(/```[\s\S]*?```/g, '\n')
  text = text.replace(/(?:^|(?<=\s))\/\*[\s\S]*?\*\//g, '\n')

  const lines = text.split(/\r?\n/)
  const drop = new Array(lines.length).fill(false)
  const kvFlags = new Array(lines.length).fill(false)

  let inDiff = false
  let inUnclosedFence = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const t = line.trim()
    if (!t) continue

    if (/^```/.test(t)) {
      inUnclosedFence = true
      drop[i] = true
      continue
    }
    if (inUnclosedFence) {
      drop[i] = true
      continue
    }

    if (/^diff --git\b/.test(t)) {
      inDiff = true
      drop[i] = true
      continue
    }
    if (inDiff) {
      if (
        /^(?:index [0-9a-f]+\.\.[0-9a-f]+|(?:---|\+\+\+) |@@ -\d+)/i.test(t) ||
        /^[+-\\]/.test(line) ||
        /^\s+\S/.test(line)
      ) {
        drop[i] = true
        continue
      }
      inDiff = false
    }

    if (isStrongCodeOrLogLine(line)) {
      drop[i] = true
      continue
    }

    if (isYamlKvLine(line)) {
      kvFlags[i] = true
    }
  }

  // Drop YAML / KV configuration blocks (either >= 3 KV lines overall or >= 2 adjacent KV lines).
  const kvTotal = kvFlags.filter(Boolean).length
  if (kvTotal >= 3) {
    for (let i = 0; i < lines.length; i += 1) {
      if (kvFlags[i]) drop[i] = true
    }
  } else {
    for (let i = 0; i < lines.length; i += 1) {
      if (!kvFlags[i]) continue
      const prevKv = i > 0 && kvFlags[i - 1]
      const nextKv = i + 1 < lines.length && kvFlags[i + 1]
      const adjDrop = (i > 0 && drop[i - 1]) || (i + 1 < lines.length && drop[i + 1])
      if (prevKv || nextKv || adjDrop) drop[i] = true
    }
  }

  // Propagate code context to adjacent continuation lines (comments, indented code args, comma items).
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < lines.length; i += 1) {
      if (drop[i] || !lines[i].trim()) continue
      if (!isContinuationCodeLine(lines[i])) continue
      let prevIdx = i - 1
      while (prevIdx >= 0 && !lines[prevIdx].trim()) prevIdx -= 1
      let nextIdx = i + 1
      while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx += 1
      if ((prevIdx >= 0 && drop[prevIdx]) || (nextIdx < lines.length && drop[nextIdx])) {
        drop[i] = true
        changed = true
      }
    }
  }

  return lines.filter((_, i) => !drop[i]).join('\n').trim()
}

function looksLikeSingleLineCode(text) {
  const t = String(text || '').trim()
  if (!t || /[\u4e00-\u9fff]/.test(t)) return false

  if (/\bimport\s+\{[^}]*\}\s+from\s+['"]/.test(t)) return true
  if (/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+[A-Za-z_$]/.test(t)) {
    return true
  }
  if (/\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*/.test(t)) return true
  if (/\b(?:function|def|func|pub\s+fn)\s+[A-Za-z_$][\w$]*\s*\(/.test(t)) return true
  if (SELECT_SQL_RE.test(t) || /\b(?:INSERT\s+INTO|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|DELETE\s+FROM)\s+[A-Za-z_`"]/i.test(t)) {
    return true
  }

  const nonSpace = t.replace(/\s+/g, '')
  const codePunct = (nonSpace.match(/[{}()[\];=<>]/g) || []).length
  if (/(?:=>|===|!==|&&|\|\||::|\?\?)/.test(t) && codePunct >= 2) return true
  if (codePunct >= 4 && codePunct / Math.max(1, nonSpace.length) >= 0.08) return true

  const words = t.split(/\s+/).filter(Boolean)
  const idents = t.match(CODE_IDENT_RE) || []
  if (words.length >= 4 && idents.length >= 3 && idents.length / words.length >= 0.45) {
    if (!SPOKEN_LEAD_RE.test(t) || codePunct >= 3) return true
  }

  return false
}

/**
 * Clean a user prompt for live spoken coaching: strip mentions, slash commands,
 * fenced/raw code, stack traces, logs, diff patches, SQL/CLI/config blocks, URLs, paths, and secrets.
 */
export function cleanCoachInstruction(raw) {
  let text = String(raw || '').trim()
  if (!text) return ''

  // Remove DSH @[type:"label"] mentions.
  text = text.replace(/@\[[^\]]{1,160}\]/g, ' ')
  // Remove leading slash commands (e.g. /plan, /compact, /grill-me).
  text = text.replace(/^(?:\s*\/[a-zA-Z0-9_-]+\b)+/g, ' ')
  // Remove stack trace lines and error tracebacks.
  text = text.replace(/^\s*at\s+\S+.*$/gm, ' ')

  if (isJsonBlob(text)) return ''

  text = stripCodeAndLogLines(text)
  if (!text) return ''
  if (isJsonBlob(text)) return ''

  text = cleanSessionText(text)
  if (!text) return ''

  // Collapse whitespace before final single-line code check.
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  if (looksLikeSingleLineCode(text)) return ''

  return clipInstruction(text, MAX_INSTRUCTION_CHARS)
}

function isBoilerplate(text) {
  const compact = String(text || '')
    .toLowerCase()
    .replace(/[\s~`!@#$%^&*()_+\-=\[\]{};':"\\|,.<>/?！，。？、：；（）【】「」]+/g, '')
  if (!compact) return true
  return BOILERPLATE_RE.has(compact)
}

/**
 * Decide whether a raw user message should trigger live coaching and classify its
 * direction (`zh2en` vs `en2zh` with optional `mixed` flag).
 */
export function evaluateInstruction(raw, { liveCoachMode = 'both' } = {}) {
  const text = cleanCoachInstruction(raw)
  if (!text) return { skip: true, reason: 'empty_or_code' }
  if (isBoilerplate(text)) return { skip: true, reason: 'boilerplate' }

  const zhChars = (text.match(/[\u4e00-\u9fff]/g) || []).length
  const enWordMatches = text.match(/[A-Za-z][A-Za-z'-]*/g) || []
  const enWords = enWordMatches.length
  const hasLongEnRun = /(?:[A-Za-z][A-Za-z'-]*\s+){4,}[A-Za-z][A-Za-z'-]*/.test(text)

  let mode = ''
  let mixed = false

  if (zhChars >= 4 && enWords <= Math.max(4, Math.floor(zhChars * 0.65)) && !hasLongEnRun) {
    mode = 'zh2en'
    mixed = false
  } else if (zhChars === 0 && enWords >= 4) {
    mode = 'en2zh'
    mixed = false
  } else if (enWords >= 4 && zhChars >= 1 && zhChars <= 8 && enWords > zhChars) {
    mode = 'en2zh'
    mixed = true
  } else if (zhChars >= 5) {
    mode = 'zh2en'
    mixed = false
  } else {
    return { skip: true, reason: 'too_short' }
  }

  const setting = typeof liveCoachMode === 'string' ? liveCoachMode.trim().toLowerCase() : 'both'
  if (setting === 'zh2en' && mode !== 'zh2en') {
    return { skip: true, reason: 'mode_filtered' }
  }
  if (setting === 'en2zh' && mode !== 'en2zh') {
    return { skip: true, reason: 'mode_filtered' }
  }

  return { skip: false, text, mode, mixed }
}
