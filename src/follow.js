// Makes the Conversation tab follow the audio: every spoken word is wrapped in a <span class="w">, matched to
// the timed transcript, and handed to the player, which highlights the word and its speaker turn.
import { conversationTimes } from './align.js'

const MIN_MATCH = 0.5 // below this the AI rewrote too much for the timing to be trusted

/** Wraps each word of the element's text in a span. Returns the spans in reading order. */
function wrapWords(container) {
  const nodes = []
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n)
  const spans = []
  for (const node of nodes) {
    const frag = document.createDocumentFragment()
    for (const part of node.nodeValue.split(/(\s+)/)) {
      if (!part) continue
      if (/^\s+$/.test(part)) frag.append(part)
      else {
        const el = document.createElement('span')
        el.className = 'w'
        el.textContent = part
        frag.append(el)
        spans.push(el)
      }
    }
    node.replaceWith(frag)
  }
  return spans
}

/**
 * root: the element built by renderConversation. words: [{word, time}] of the transcript.
 * Returns true when the words now follow the audio, false when there is nothing to follow (no timing, or a
 * conversation that is too different from the transcript); the text is then left exactly as it was.
 */
export function followConversation(root, words, player) {
  if (!words.some((w) => typeof w.time === 'number')) return false
  const entries = []
  const wrapped = []
  for (const turn of root.querySelectorAll('.turn')) {
    const text = turn.querySelector('.turn-text')
    if (!text) continue
    for (const el of wrapWords(text)) { wrapped.push(el); entries.push({ el, row: turn, text: el.textContent }) }
  }
  if (!entries.length) return false
  const { times, matched } = conversationTimes(entries.map((e) => e.text), words)
  if (matched < MIN_MATCH || times.some((t) => t == null)) {
    for (const el of wrapped) el.replaceWith(el.textContent) // undo: plain text again
    return false
  }
  entries.forEach((e, i) => { e.time = times[i]; e.el.onclick = () => player.seek(e.time) })
  player.setWords(entries)
  return true
}
