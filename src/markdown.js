// Minimal, safe Markdown-ish renderer. Builds DOM nodes only (no innerHTML).
import { h } from './dom.js'
import { str } from './util.js'

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\s][^*\n]*\*)/g

export function inline(parent, text) {
  let last = 0
  let m
  INLINE.lastIndex = 0
  while ((m = INLINE.exec(text))) {
    if (m.index > last) parent.append(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith('**')) parent.append(h('strong', null, tok.slice(2, -2)))
    else if (tok[0] === '`') parent.append(h('code', null, tok.slice(1, -1)))
    else parent.append(h('em', null, tok.slice(1, -1)))
    last = m.index + tok.length
  }
  if (last < text.length) parent.append(text.slice(last))
  return parent
}

export function renderMarkdown(text) {
  const frag = document.createDocumentFragment()
  const lines = str(text).replace(/\r\n?/g, '\n').split('\n')
  let list = null
  let listType = ''
  let para = []
  const flushPara = () => {
    if (para.length) { frag.append(inline(h('p'), para.join(' '))); para = [] }
  }
  const flushList = () => { if (list) { frag.append(list); list = null; listType = '' } }
  for (const raw of lines) {
    const t = raw.trim()
    if (!t) { flushPara(); flushList(); continue }
    let m
    if ((m = t.match(/^(#{1,4})\s+(.*)$/))) {
      flushPara(); flushList()
      frag.append(inline(h('h' + Math.min(m[1].length + 2, 6), { class: 'md-h' }), m[2]))
    } else if ((m = t.match(/^[-*•]\s+(.*)$/))) {
      flushPara()
      if (listType !== 'ul') { flushList(); list = h('ul'); listType = 'ul' }
      list.append(inline(h('li'), m[1]))
    } else if ((m = t.match(/^\d+[.)]\s+(.*)$/))) {
      flushPara()
      if (listType !== 'ol') { flushList(); list = h('ol'); listType = 'ol' }
      list.append(inline(h('li'), m[1]))
    } else {
      flushList(); para.push(t)
    }
  }
  flushPara(); flushList()
  return frag
}

const SPEAKER = /^(?:\*\*)?((?:Person|Speaker)\s*\d+|Agent|Customer|Caller|Interviewer|Interviewee)(?:\*\*)?\s*:\s*(.*)$/i

/** Conversation text: "Person 1: ..." lines become chat-style turns; everything else is Markdown. */
export function renderConversation(text) {
  const root = h('div', { class: 'convo' })
  const colors = new Map()
  let buf = []
  const flush = () => {
    if (buf.length) { root.append(h('div', { class: 'md' }, renderMarkdown(buf.join('\n')))); buf = [] }
  }
  for (const raw of str(text).replace(/\r\n?/g, '\n').split('\n')) {
    const m = raw.trim().match(SPEAKER)
    if (!m) { buf.push(raw); continue }
    flush()
    const name = m[1].replace(/\s+/g, ' ')
    const key = name.toLowerCase()
    if (!colors.has(key)) colors.set(key, colors.size % 6)
    root.append(
      h('div', { class: `turn c${colors.get(key)}` },
        h('span', { class: 'turn-avatar' }, name.replace(/\D/g, '') || name.slice(0, 1).toUpperCase()),
        h('div', { class: 'turn-body' }, h('div', { class: 'turn-name' }, name), inline(h('div', { class: 'turn-text' }), m[2])),
      ),
    )
  }
  flush()
  return root
}
