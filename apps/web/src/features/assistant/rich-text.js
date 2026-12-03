// Minimal, escaping-safe Markdown subset for assistant answers: paragraphs,
// "- " / "* " / "1. " lists, **bold** and `code`. Produces plain data that the
// component renders with text interpolation only (never v-html).

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g

/** `[{type: 'text'|'bold'|'code', text}]` */
export const parseInline = (text) => {
  const parts = []
  let last = 0
  for (const match of String(text ?? '').matchAll(INLINE)) {
    if (match.index > last) parts.push({ type: 'text', text: text.slice(last, match.index) })
    const token = match[0]
    parts.push(token.startsWith('**') ? { type: 'bold', text: token.slice(2, -2) } : { type: 'code', text: token.slice(1, -1) })
    last = match.index + token.length
  }
  if (last < String(text ?? '').length) parts.push({ type: 'text', text: String(text).slice(last) })
  return parts
}

const BULLET = /^\s*[-*•]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/
const HEADING = /^\s*#{1,6}\s+(.*)$/

/** `[{type: 'p', lines: [inline[]]} | {type: 'ul'|'ol', items: [inline[]]}]` */
export const parseBlocks = (source) => {
  const blocks = []
  let current = null
  const flush = () => {
    if (current) blocks.push(current)
    current = null
  }
  for (const raw of String(source ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trimEnd()
    if (!line.trim()) {
      flush()
      continue
    }
    const bullet = BULLET.exec(line)
    const numbered = !bullet && NUMBERED.exec(line)
    const type = bullet ? 'ul' : numbered ? 'ol' : 'p'
    const text = bullet ? bullet[1] : numbered ? numbered[1] : (HEADING.exec(line)?.[1] ?? line.trim())
    if (type === 'p') {
      if (current?.type !== 'p') {
        flush()
        current = { type: 'p', lines: [] }
      }
      current.lines.push(parseInline(HEADING.test(line) ? `**${text}**` : text))
    } else {
      if (current?.type !== type) {
        flush()
        current = { type, items: [] }
      }
      current.items.push(parseInline(text))
    }
  }
  flush()
  return blocks
}
