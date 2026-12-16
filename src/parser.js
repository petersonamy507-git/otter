// Derives display-only progress from the raw log text.
// These log lines are not a formal API (handover §4), so everything here is best effort
// and the raw log is always shown alongside it.

const RE = {
  modelsLoaded: /^Loading Completed\.\.\.\.!/,
  loadingModel: /^Loading AI Model/,
  processing: /^Processing: (.+?)\s*$/,
  completed: /^Completed processing: (.+?)\s*$/,
  errorProcessing: /^Error processing (.+?): (.*)$/,
  error: /^\[  Error  \]\s*(.*)$/,
  status: /^\[  Status  \]\s*(.*)$/,
  alreadyProcessed: /Found (\d+) file\(s\) already processed/,
  duration: /^Duration: ([\d.]+) seconds/,
  chunksTotal: /^Number of chunks: (\d+)/,
  transcribing: /^Transcribing chunk (\d+)\/(\d+)/,
  aligning: /^\[  Alignment  \] Aligning/,
  aligned: /^\[  Alignment  \] Successfully aligned (\d+) words/,
  fullTranscription: /^\[  Full Transcription  \]/,
  wordCount: /^\[  Word Count  \]: (\d+)/,
  openai: /^Processing chunk (\d+)\/(\d+) with OpenAI/,
  unified: /^\[  Unified Conversation  \]/,
  summary: /^\[  FINAL SUMMARY  \]/,
  keywords: /^\[  Keyword Counts  \]/,
  output: /^Output saved to: (.+)$/,
  traceback: /^Traceback \(most recent call last\)/,
}

function newFile(name) {
  return {
    name,
    state: 'processing', // processing | completed | failed
    duration: null,
    chunks: null,
    transcribe: null, // {done,total}
    aligning: false,
    alignedWords: null,
    preview: '',
    wordCount: null,
    ai: null, // {done,total}
    unified: false,
    summary: false,
    keywords: false,
    output: null,
    error: null,
  }
}

export const STAGES = [
  { key: 'transcribe', label: 'Transcribe' },
  { key: 'align', label: 'Align words' },
  { key: 'ai', label: 'AI formatting' },
  { key: 'summary', label: 'Summary & keywords' },
]

/** Which stage index (0..STAGES.length) the file has reached. */
export function stageIndex(f) {
  if (f.state === 'completed') return STAGES.length
  if (f.unified || f.summary || f.keywords) return 3
  if (f.ai || f.wordCount != null) return 2
  if (f.aligning || f.alignedWords != null) return 1
  return 0
}

export function parseLog(text) {
  const lines = (text || '').split('\n')
  const out = {
    phase: 'empty', // empty | loading | ready | processing | idle | crashed
    modelsLoaded: false,
    alreadyProcessed: null,
    files: [],
    current: null,
    idleMessage: '',
    errors: [],
    lastLine: '',
  }
  let cur = null
  let expectPreview = false
  let sawLoading = false

  for (const raw of lines) {
    const line = raw.trimEnd()
    const t = line.trim()
    if (t) out.lastLine = t
    if (expectPreview && t) {
      if (cur) cur.preview = t
      expectPreview = false
      continue
    }
    let m
    if (RE.loadingModel.test(t)) sawLoading = true
    if (RE.modelsLoaded.test(t)) { out.modelsLoaded = true; continue }
    if ((m = t.match(RE.alreadyProcessed))) { out.alreadyProcessed = Number(m[1]); continue }
    if ((m = t.match(RE.openai))) { if (cur) cur.ai = { done: +m[1], total: +m[2] }; continue }
    if ((m = t.match(RE.processing))) {
      cur = newFile(m[1])
      out.files.push(cur)
      out.idleMessage = ''
      continue
    }
    if ((m = t.match(RE.completed))) {
      const f = [...out.files].reverse().find((x) => x.name === m[1]) || cur
      if (f && f.state !== 'failed') f.state = 'completed'
      if (f === cur) cur = null
      continue
    }
    if ((m = t.match(RE.errorProcessing))) {
      const f = [...out.files].reverse().find((x) => x.name === m[1]) || cur
      if (f) { f.state = 'failed'; f.error = m[2] }
      out.errors.push(t)
      if (f === cur) cur = null
      continue
    }
    if ((m = t.match(RE.error))) { out.errors.push(t); if (cur && !cur.error) cur.error = m[1]; continue }
    if ((m = t.match(RE.status))) { out.idleMessage = m[1]; continue }
    if ((m = t.match(RE.output))) {
      const f = cur || out.files[out.files.length - 1]
      if (f) f.output = m[1]
      continue
    }
    if (RE.traceback.test(t)) { out.errors.push(t); continue }
    if (!cur) continue
    if ((m = t.match(RE.duration))) cur.duration = Number(m[1])
    else if ((m = t.match(RE.chunksTotal))) cur.chunks = Number(m[1])
    else if ((m = t.match(RE.transcribing))) cur.transcribe = { done: +m[1], total: +m[2] }
    else if (RE.aligning.test(t)) cur.aligning = true
    else if ((m = t.match(RE.aligned))) { cur.aligning = true; cur.alignedWords = Number(m[1]) }
    else if (RE.fullTranscription.test(t)) expectPreview = true
    else if ((m = t.match(RE.wordCount))) cur.wordCount = Number(m[1])
    else if (RE.unified.test(t)) cur.unified = true
    else if (RE.summary.test(t)) cur.summary = true
    else if (RE.keywords.test(t)) cur.keywords = true
  }

  out.current = cur
  if (!text || !text.trim()) out.phase = 'empty'
  else if (cur) out.phase = 'processing'
  else if (out.idleMessage) out.phase = 'idle'
  else if (out.modelsLoaded) out.phase = 'ready'
  else out.phase = sawLoading || text ? 'loading' : 'empty'
  return out
}

/** Splits "Hello (0.1 sec) thank (0.5 sec)" into [{word, t}]. */
export function parsePreviewWords(preview) {
  const words = []
  const re = /(\S+)\s*\((\d+(?:\.\d+)?) sec\)/g
  let m
  while ((m = re.exec(preview))) words.push({ word: m[1], t: Number(m[2]) })
  return words
}

export function formatSeconds(s) {
  if (s == null || Number.isNaN(s)) return ''
  const total = Math.round(s)
  const h = Math.floor(total / 3600)
  const mm = Math.floor((total % 3600) / 60)
  const ss = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`
}
