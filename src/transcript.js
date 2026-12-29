import { createPlayer } from './player.js'
import { h, loadingBlock } from './dom.js'
import { renderConversation, renderMarkdown } from './markdown.js'
import { formatSeconds, str } from './util.js'
import { followConversation } from './follow.js'

const TABS = [
  { key: 'summary', label: 'Summary' },
  { key: 'conversation', label: 'Conversation' },
  { key: 'transcript', label: 'Transcript' },
  { key: 'play', label: '▶ Play' },
  { key: 'keywords', label: 'Keywords' },
]

const empty = (title, text) => h('div', { class: 'empty' }, h('p', { class: 'empty-title' }, title), h('p', null, text))

/** Long runs of the same punctuation (e.g. 1,332 dots marking silence) are shown as a single "…". Display only. */
const tidy = (v) => str(v).replace(/([^\p{L}\p{N}\s])\1{3,}/gu, '…')

/** Coerce a transcript payload into safe, typed values (older transcripts can have missing or odd fields). */
function normalize(t) {
  const words = Array.isArray(t.words)
    ? t.words.filter((w) => w && typeof w === 'object').map((w) => ({ word: tidy(w.word), time: typeof w.time === 'number' ? w.time : null })).filter((w) => w.word)
    : []
  const keywords = Array.isArray(t.keywords)
    ? t.keywords.map((k) => (typeof k === 'string' ? { keyword: k, count: null } : { keyword: str(k?.keyword), count: typeof k?.count === 'number' ? k.count : null })).filter((k) => k.keyword)
    : []
  return {
    name: str(t.name),
    status: str(t.status) || 'completed',
    duration: typeof t.duration_seconds === 'number' ? t.duration_seconds : null,
    wordCount: typeof t.word_count === 'number' ? t.word_count : null,
    transcript: tidy(t.transcript),
    words,
    conversation: str(t.conversation).trim(),
    summary: str(t.summary).trim(),
    chunkSummaries: Array.isArray(t.chunk_summaries) ? t.chunk_summaries.map(str).filter((s) => s.trim()) : [],
    keywords,
    error: str(t.error).trim(),
  }
}

/** Group timestamped words into readable lines. */
function groupWords(words) {
  const groups = []
  let cur = null
  let prevTime = null
  for (const w of words) {
    const gap = prevTime != null && w.time != null ? w.time - prevTime : 0
    const sentenceEnd = cur && /[.!?]$/.test(cur.words[cur.words.length - 1])
    if (!cur || gap > 1.5 || (sentenceEnd && cur.words.length >= 14) || cur.words.length >= 45) {
      cur = { time: w.time, words: [], items: [] }
      groups.push(cur)
    }
    cur.words.push(w.word)
    cur.items.push(w)
    if (w.time != null) prevTime = w.time
  }
  return groups
}

export function mountTranscript(root, { onBack, onDownload, onCopy, scope }) {
  let data = null
  let tab = 'summary'
  let showTimes = true
  const player = createPlayer({ scope })

  function header() {
    const d = data
    const failed = d.status === 'failed'
    return h('div', { class: 'tv-head' },
      h('button', { class: 'btn btn-ghost btn-sm', onclick: onBack }, '← Files'),
      h('div', { class: 'tv-title' },
        h('h2', null, d.name),
        h('div', { class: 'tv-meta' },
          h('span', { class: `chip ${failed ? 'chip-bad' : 'chip-ok'}` }, failed ? 'Failed' : d.status === 'completed' ? 'Completed' : d.status),
          d.duration != null ? h('span', null, `${formatSeconds(d.duration)} audio`) : null,
          d.wordCount != null ? h('span', null, `${d.wordCount.toLocaleString()} words`) : null,
        ),
      ),
      h('div', { class: 'tv-actions' },
        h('button', { class: 'btn btn-ghost btn-sm', onclick: () => onCopy(currentText()) }, 'Copy tab'),
        h('button', { class: 'btn btn-primary btn-sm', onclick: (e) => onDownload(d.name, e.currentTarget) }, 'Download .txt'),
      ),
    )
  }

  function currentText() {
    if (!data) return ''
    if (tab === 'transcript' || tab === 'play') return data.transcript || data.words.map((w) => w.word).join(' ')
    if (tab === 'conversation') return data.conversation
    if (tab === 'summary') return [data.summary, ...data.chunkSummaries.map((s, i) => `Section ${i + 1}: ${s}`)].filter(Boolean).join('\n\n')
    return data.keywords.map((k) => (k.count != null ? `${k.keyword} (${k.count})` : k.keyword)).join(', ')
  }

  function tabBody() {
    const d = data
    if (tab === 'transcript') {
      if (!d.words.length && !d.transcript.trim()) return empty('No transcript text', d.status === 'failed' ? 'This file failed before a transcript was produced.' : 'This file has no transcript text.')
      // With audio loaded, words are always needed so they can be highlighted.
      const useWords = d.words.length > 0 && (showTimes || player.hasAudio())
      const wrap = h('div', { class: 'tv-transcript' })
      const bar = d.words.length
        ? h('label', { class: 'toggle tv-toggle' }, h('input', { type: 'checkbox', checked: showTimes, onchange: (e) => { showTimes = e.target.checked; render() } }), h('span', null, 'Show timestamps'))
        : null
      if (useWords) {
        const spans = []
        const lines = groupWords(d.words).map((g) => {
          const mine = [] // the words of this line: the line is highlighted while one of them is spoken
          const row = h('div', { class: `tline${showTimes ? '' : ' no-ts'}` },
            showTimes ? h('span', { class: 'ts' }, g.time != null ? formatSeconds(g.time) : '') : null,
            h('p', null, g.items.map((w) => {
              const el = h('span', { class: 'w', onclick: w.time != null ? () => player.seek(w.time) : null }, w.word)
              if (w.time != null) mine.push({ el, time: w.time, text: w.word })
              return [el, ' ']
            })),
          )
          for (const s of mine) { s.row = row; spans.push(s) }
          return row
        })
        player.setWords(spans)
        wrap.append(...[bar, h('div', { class: 'muted small' }, 'Timestamps are in seconds from the start and may be estimates. With audio loaded, click a word to jump to it.'), ...lines].filter(Boolean))
      } else {
        if (!d.words.length) wrap.append(h('div', { class: 'muted small' }, 'This transcript has no word timestamps, so words cannot be highlighted during playback.'))
        wrap.append(...[bar, h('p', { class: 'plain-text' }, d.transcript.trim() || d.words.map((w) => w.word).join(' '))].filter(Boolean))
      }
      return wrap
    }
    if (tab === 'play') {
      if (!d.words.length) return empty('No word timing', 'This transcript has no word timestamps, so words cannot follow the audio.')
      const spans = []
      const big = h('div', { class: 'pw-now', 'aria-live': 'off' })
      const idle = () => (player.hasAudio() ? 'Press play ▶' : player.isFetching() ? 'Loading audio…' : 'No audio yet')
      big.textContent = idle()
      const text = h('p', { class: 'pw-text' }, d.words.map((w) => {
        const el = h('span', { class: 'w', onclick: w.time != null ? () => player.seek(w.time) : null }, w.word)
        if (w.time != null) spans.push({ el, time: w.time, text: w.word })
        return [el, ' ']
      }))
      player.setWords(spans)
      player.onWord((entry) => { big.textContent = entry ? entry.text : idle() })
      return h('div', { class: 'pw' },
        h('div', { class: 'pw-stage' },
          h('div', { class: 'pw-label' }, 'Now speaking'),
          big,
          player.isFetching() ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : player.hasAudio() ? null : h('button', { class: 'btn btn-primary', onclick: () => player.choose() }, 'Choose the audio file to play'),
        ),
        h('div', { class: 'muted small' }, 'Listen with the player at the top: each word shows here as it is spoken, and "…" appears while no one is speaking. Click any word to jump to it. Timing comes from the server and may be a little off.'),
        text,
      )
    }
    if (tab === 'conversation') {
      if (!d.conversation) return empty('No conversation', 'No formatted conversation was generated for this file. Older transcripts may not have one.')
      const convo = renderConversation(d.conversation)
      // With timing, each spoken word and its speaker turn light up while the audio plays; click a word to jump there.
      const follows = followConversation(convo, d.words, player)
      return h('div', null,
        follows && !player.hasAudio() ? h('div', { class: 'muted small tv-note' }, 'Choose or load the audio at the top, then press play: each word and speaker turn is highlighted as it is spoken. Click a word to jump to it.') : null,
        convo,
      )
    }
    if (tab === 'summary') {
      if (!d.summary && !d.chunkSummaries.length) return empty('No summary', 'No summary was generated for this file. Older transcripts may not have one.')
      return h('div', { class: 'md' },
        d.summary ? renderMarkdown(d.summary) : null,
        d.chunkSummaries.length > 1 || (d.chunkSummaries.length === 1 && d.chunkSummaries[0] !== d.summary)
          ? h('div', { class: 'sections' }, h('h4', { class: 'md-h' }, 'Section summaries'), d.chunkSummaries.map((s, i) => h('div', { class: 'section-card' }, h('div', { class: 'section-n' }, `Section ${i + 1}`), h('div', null, renderMarkdown(s)))))
          : null,
      )
    }
    if (!d.keywords.length) return empty('No keywords', 'No keyword counts were generated for this file.')
    const sorted = [...d.keywords].sort((a, b) => (b.count ?? -1) - (a.count ?? -1))
    const max = Math.max(1, ...sorted.map((k) => k.count ?? 0))
    return h('div', null,
      h('div', { class: 'chips' }, sorted.map((k) => h('span', { class: 'kw' }, k.keyword, k.count != null ? h('b', null, k.count) : null))),
      h('div', { class: 'kw-table' }, sorted.map((k) => h('div', { class: 'kw-row' }, h('span', { class: 'kw-name' }, k.keyword), h('span', { class: 'kw-bar' }, h('i', { style: `width:${k.count != null ? Math.max(4, (k.count / max) * 100) : 0}%` })), h('span', { class: 'kw-count' }, k.count ?? '–')))),
      h('p', { class: 'muted small' }, 'Counts can be approximate for older transcripts.'),
    )
  }

  function render() {
    if (!data) return
    player.setWords([]) // the Transcript and Play tabs register their words again below
    const hasConv = !!data.conversation, hasSum = !!(data.summary || data.chunkSummaries.length)
    const dot = { transcript: false, conversation: !hasConv, summary: !hasSum, play: !data.words.length, keywords: !data.keywords.length }
    root.replaceChildren(...[
      header(),
      data.error ? h('div', { class: 'banner banner-inline' }, h('div', null, h('strong', null, 'Processing error. '), h('span', { class: 'pre' }, data.error))) : null,
      player.el,
      h('div', { class: 'tabs', role: 'tablist' }, TABS.map((t) => h('button', { class: `tab${tab === t.key ? ' active' : ''}${dot[t.key] ? ' dim' : ''}`, role: 'tab', onclick: () => { tab = t.key; render() } }, t.label))),
      h('div', { class: 'card tv-body' }, tabBody()),
    ].filter(Boolean))
  }

  player.onChange(() => render())

  return {
    pause() { player.pause() },
    remember(name, file) { player.remember(name, file) },
    purge(name) { return player.purge(name) },
    reset() { player.load(null) },
    loading(name) { data = null; player.pause(); root.replaceChildren(h('div', { class: 'card tv-body' }, loadingBlock(`Loading ${name}…`, { hint: 'On a slow connection this can take up to 45 seconds.' }))) },
    error(name, message, notFound, onRetry) {
      data = null
      root.replaceChildren(h('div', { class: 'tv-head' }, h('button', { class: 'btn btn-ghost btn-sm', onclick: onBack }, '← Files')),
        h('div', { class: 'card tv-body' }, empty(notFound ? 'Transcript not found' : `Could not load ${name}`, message),
          notFound || !onRetry ? '' : h('div', { class: 'empty compact' }, h('button', { class: 'btn btn-primary btn-sm', onclick: onRetry }, 'Try again'))))
    },
    /** audioSrc: the server's audio URL for this file, or null when it has none. */
    show(raw, audioSrc, openTab) { data = normalize(raw || {}); tab = openTab === 'play' ? 'play' : data.summary || data.chunkSummaries.length ? 'summary' : 'transcript'; player.load(data.name, data.duration, audioSrc); render() },
  }
}
