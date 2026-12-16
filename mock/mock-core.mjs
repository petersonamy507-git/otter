// In-memory simulation of the Audio Transcription API (all 12 endpoints).
// Used by mock-backend.mjs (Node HTTP server) and by the browser demo.
// createMock({ password }) -> { handle(req) }  where req = { method, path, auth, json, upload }

const EXT = ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'wma', 'mp4', 'm4v']
const CANCEL = Symbol('cancel')

const SAMPLE = [
  'Hello thank you for calling Northwind support my name is Sam how can I help you today.',
  'Hi Sam I ordered a pair of headphones last week and they arrived broken so I would like a refund please.',
  'I am sorry to hear that. Could you give me your order number so I can look it up.',
  'Sure it is four seven one nine. The left speaker does not work at all.',
  'Thank you. I can see the order. I will start a refund now and it should reach your card within five business days.',
  'That is great thanks. Will I get an email confirmation about the refund.',
  'Yes you will receive a confirmation email in the next few minutes. Is there anything else I can help with.',
  'No that is all. Thank you for your help Sam goodbye.',
]

// A quiet tone, 8-bit mono WAV, so the player has something real to play in demos.
function makeWav(seconds, rate = 8000) {
  const n = Math.round(seconds * rate)
  const bytes = new Uint8Array(44 + n)
  const v = new DataView(bytes.buffer)
  const str = (o, s) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i) }
  str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVE'); str(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true)
  str(36, 'data'); v.setUint32(40, n, true)
  for (let i = 0; i < n; i++) bytes[44 + i] = 128 + Math.round(10 * Math.sin((2 * Math.PI * 220 * i) / rate))
  return bytes
}

export function createMock({ password = '', speed = 1, idleMs = 4000 } = {}) {
  const sleepMs = (ms) => ms * speed
  const tokens = new Map()
  const files = new Map()
  const transcripts = new Map()
  let lines = []
  const run = { running: false, stage: 'idle', current: null, chunkCur: null, chunkTotal: null, id: 0 }

  const now = () => new Date().toISOString()
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString()

  function makeTranscript(name, dur) {
    const words = []
    let t = 0.1
    for (let rep = 0; rep < Math.max(1, Math.round(dur / 45)); rep++) {
      for (const s of SAMPLE) for (const w of s.split(' ')) { words.push({ word: w, time: Math.round(t * 10) / 10 }); t += 0.3 + (w.length > 6 ? 0.15 : 0) }
      t += 2
    }
    const text = SAMPLE.join(' ')
    const conv = SAMPLE.map((s, i) => `Person ${(i % 2) + 1}: ${s}`).join('\n')
    return {
      name, status: 'completed', duration_seconds: dur, word_count: words.length,
      transcript: words.map((w) => w.word).join(' '), words,
      conversation: conv,
      summary: '**Refund request.** A customer reports a faulty pair of headphones and asks for a refund.\n\n- Order number 4719 was verified\n- Refund started, expected within 5 business days\n- A confirmation email will follow',
      chunk_summaries: ['The customer reports broken headphones and the agent asks for the order number.', 'The agent starts a refund and promises a confirmation email.'],
      keywords: [{ keyword: 'refund', count: 4 }, { keyword: 'headphones', count: 3 }, { keyword: 'order', count: 3 }, { keyword: 'email', count: 2 }, { keyword: 'confirmation', count: 2 }],
      error: null, _text: text,
    }
  }

  function seed() {
    files.set('call_01', { name: 'call_01', filename: 'call_01.mp3', status: 'completed', size: 1483488, modified: ago(240), dur: 142.35 })
    transcripts.set('call_01', makeTranscript('call_01', 142.35))
    // Older transcript: no audio, no conversation or summary, approximate keywords
    files.set('call_02', { name: 'call_02', filename: null, status: 'completed', size: null, modified: ago(1500), dur: 98 })
    transcripts.set('call_02', { name: 'call_02', status: 'completed', duration_seconds: null, word_count: null, transcript: 'Hello refund please.', words: [], conversation: null, summary: null, chunk_summaries: [], keywords: [], error: null })
    files.set('call_03', { name: 'call_03', filename: 'call_03.mp3', status: 'failed', size: 2030112, modified: ago(60), dur: 200 })
    transcripts.set('call_03', { name: 'call_03', status: 'failed', duration_seconds: null, word_count: null, transcript: '', words: [], conversation: null, summary: null, chunk_summaries: [], keywords: [], error: 'Error processing call_03.mp3: AI step failed: rate limit exceeded' })
    files.set('call_04', { name: 'call_04', filename: 'call_04.wav', status: 'queued', size: 5120000, modified: ago(5), dur: 120 })
    files.set('my call (1)', { name: 'my call (1)', filename: 'my call (1).m4a', status: 'queued', size: 880000, modified: ago(2), dur: 60 })
  }
  seed()

  const view = (f) => {
    const processing = run.running && run.current === f.name && f.status === 'queued'
    const status = processing ? 'processing' : f.status
    return {
      name: f.name, filename: f.filename, status, size_bytes: f.size, modified_at: f.modified,
      has_transcript: transcripts.has(f.name), can_retry: f.status === 'failed' && !!f.filename, has_audio: !!f.filename,
    }
  }

  /* ---------- engine ---------- */
  const log = (...l) => { lines.push(...l) }
  const sleep = (ms, id) => new Promise((res, rej) => setTimeout(() => (run.id === id ? res() : rej(CANCEL)), sleepMs(ms)))
  const setStage = (stage, cur = null, total = null) => { run.stage = stage; run.chunkCur = cur; run.chunkTotal = total }

  async function processFile(f, id) {
    const bar = '='.repeat(80)
    run.current = f.name
    const chunks = Math.max(2, Math.ceil(f.dur / 30))
    log(bar, `Processing: ${f.filename}`, bar, '', '[  Audio Info  ]', `Duration: ${f.dur} seconds`, 'Sample rate: 16000 Hz', `Number of chunks: ${chunks}`, '')
    setStage('preparing'); await sleep(900, id)
    log(`[  Transcription  ] Transcribing ${chunks} chunk(s)...`)
    for (let i = 1; i <= chunks; i++) {
      setStage('transcribing', i, chunks); log(`Transcribing chunk ${i}/${chunks}...`)
      await sleep(800, id)
      if (/fail|broken/i.test(f.name) && i === 2) {
        const msg = `Error processing ${f.filename}: could not decode audio`
        log(`[  Error  ] ${msg}`)
        f.status = 'failed'; f.modified = now()
        transcripts.set(f.name, { name: f.name, status: 'failed', duration_seconds: null, word_count: null, transcript: '', words: [], conversation: null, summary: null, chunk_summaries: [], keywords: [], error: msg })
        run.current = null; setStage('idle'); return
      }
    }
    setStage('aligning'); log('[  Alignment  ] Aligning transcription with Audio ...'); await sleep(1000, id)
    log('[  Alignment  ] Successfully aligned words with timestamps.')
    const fchunks = 2
    for (let i = 1; i <= fchunks; i++) { setStage('formatting', i, fchunks); log(`Processing chunk ${i}/${fchunks} with OpenAI...`); await sleep(800, id) }
    setStage('summarizing'); log('[  Unified Conversation  ] - Generated'); await sleep(1100, id)
    setStage('saving'); log('[  FINAL SUMMARY  ] - Generated', '[  Keyword Counts  ] - Completed'); await sleep(600, id)
    transcripts.set(f.name, makeTranscript(f.name, f.dur))
    f.status = 'completed'; f.modified = now()
    log('', bar, `Completed processing: ${f.filename}`, bar, '', `Output saved to: D:\\Audio-2\\DocFiles\\${f.name}.txt`, '')
    run.current = null; setStage('idle')
  }

  async function engine(id) {
    try {
      setStage('loading'); log('Loading.....', 'Loading AI Model...'); await sleep(1500, id)
      log('AI Model loaded successfully!', 'Loading Backend.......', 'Loading Completed....!', '')
      while (run.running && run.id === id) {
        const next = [...files.values()].filter((f) => f.status === 'queued' && f.filename).sort((a, b) => a.name.localeCompare(b.name))[0]
        if (!next) {
          setStage('idle'); run.current = null
          if (lines[lines.length - 1] !== '[  Status  ] Waiting for new files to arrive...') log('[  Status  ] Waiting for new files to arrive...')
          await sleep(idleMs, id)
          continue
        }
        await processFile(next, id)
      }
    } catch (e) { if (e !== CANCEL) throw e }
  }

  /* ---------- http ---------- */
  const json = (status, body) => ({ status, body })
  const unauth = () => json(401, { detail: 'Not authenticated' })
  const authed = (auth) => !password || (auth && /^Bearer (.+)$/.test(auth) && tokens.has(RegExp.$1) && tokens.get(RegExp.$1) > Date.now())

  async function handle({ method, path, auth, json: body, upload, query }) {
    if (path === '/api/health' && method === 'GET') return json(200, { status: 'ok', auth_required: !!password })
    if (path === '/api/login') {
      if (method !== 'POST') return json(405, { detail: 'Method Not Allowed' })
      if (!password) return json(400, { detail: 'Login is not enabled on this server' })
      if (!body || typeof body.username !== 'string' || typeof body.password !== 'string') return json(422, { detail: [{ loc: ['body'], msg: 'Field required', type: 'missing' }] })
      if (body.username !== 'admin' || body.password !== password) { await new Promise((r) => setTimeout(r, 1000)); return json(401, { detail: 'Invalid username or password' }) }
      const t = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
      tokens.set(t, Date.now() + 43200 * 1000)
      return json(200, { token: t, token_type: 'bearer', expires_in: 43200 })
    }
    if (!path.startsWith('/api/')) return json(404, { detail: 'Not Found' })
    // <audio> cannot send headers, so only the audio endpoint also accepts ?access_token=
    const audioPath = /^\/api\/files\/.+\/audio$/.test(path)
    if (!authed(auth || (audioPath && query?.access_token ? `Bearer ${query.access_token}` : ''))) return unauth()

    if (path === '/api/files' && method === 'GET') {
      const list = [...files.values()].sort((a, b) => a.name.localeCompare(b.name)).map(view)
      return json(200, { files: list, total: list.length })
    }
    if (path === '/api/files' && method === 'POST') {
      if (!upload) return json(422, { detail: [{ loc: ['body', 'file'], msg: 'Field required', type: 'missing' }] })
      const dot = upload.filename.lastIndexOf('.')
      const base = dot > 0 ? upload.filename.slice(0, dot) : upload.filename
      const ext = dot > 0 ? upload.filename.slice(dot + 1).toLowerCase() : ''
      if (!EXT.includes(ext)) return json(415, { detail: `Unsupported file type. Allowed: ${EXT.map((e) => '.' + e).join(', ')}` })
      if (!upload.size) return json(400, { detail: 'File is empty' })
      if (!base || base.startsWith('.') || base.length > 150 || !/^[A-Za-z0-9 _.()\-]+$/.test(base)) return json(400, { detail: 'Invalid file name. Use letters, numbers, spaces, - _ . ( )' })
      if (upload.size > 500 * 1024 * 1024) return json(413, { detail: 'File is too large' })
      if ([...files.keys()].some((k) => k.toLowerCase() === base.toLowerCase())) return json(409, { detail: `A file named '${base}' already exists. Rename the file and try again` })
      const f = { name: base, filename: upload.filename, status: 'queued', size: upload.size, modified: now(), dur: 30 + (upload.size % 90) }
      files.set(base, f)
      return json(201, { ok: true, message: 'Uploaded', file: view(f) })
    }
    let m
    if ((m = path.match(/^\/api\/files\/(.+)\/retry$/)) && method === 'POST') {
      const f = files.get(decodeURIComponent(m[1]))
      if (!f || f.status !== 'failed') return json(404, { detail: 'No failed file with this name' })
      if (!f.filename) return json(409, { detail: 'The audio is gone. Upload it again' })
      f.status = 'queued'; f.modified = now(); transcripts.delete(f.name)
      return json(200, { ok: true, message: 'Queued for retry', file: view(f) })
    }
    if ((m = path.match(/^\/api\/files\/(.+)\/audio$/)) && method === 'GET') {
      const f = files.get(decodeURIComponent(m[1]))
      if (!f || !f.filename) return json(404, { detail: 'Audio not found' })
      return { status: 200, binary: makeWav(f.dur), contentType: 'audio/wav' }
    }
    if (path === '/api/start' && method === 'POST') {
      if (run.running) return json(200, { ok: true, message: 'Already running' })
      run.running = true; run.id++; lines = []; setStage('loading'); engine(run.id)
      return json(200, { ok: true, message: 'Started' })
    }
    if (path === '/api/stop' && method === 'POST') {
      const id = ++run.id
      await new Promise((r) => setTimeout(r, sleepMs(1500)))
      if (run.running) {
        run.running = false
        run.current = null
        setStage('idle')
        if (run.id === id) log('Stopped by user.')
      }
      return json(200, { ok: true, message: 'Stop requested' })
    }
    if (path === '/api/status' && method === 'GET') {
      return json(200, { running: run.running, log_line_count: lines.length, stage: run.running ? run.stage : 'idle', current_file: run.running && run.current ? files.get(run.current)?.filename ?? run.current : null, chunk_current: run.running ? run.chunkCur : null, chunk_total: run.running ? run.chunkTotal : null })
    }
    if (path === '/api/log' && method === 'GET') return json(200, { text: lines.join('\n'), line_count: lines.length })
    if ((m = path.match(/^\/api\/transcripts\/(.+?)(\/download)?$/)) && method === 'GET') {
      const name = decodeURIComponent(m[1])
      const t = transcripts.get(name)
      if (!t) return json(404, { detail: 'Transcript not found' })
      if (m[2]) {
        const text = [`Transcript report: ${name}`, `Status: ${t.status}`, '', '[  Full Transcription  ]', t.transcript || '(empty)', '', t.summary ? `[  FINAL SUMMARY  ]\n${t.summary}` : '', t.error ? `Error: ${t.error}` : ''].join('\n')
        return { status: 200, text, headers: { 'Content-Disposition': `attachment; filename="${name}.txt"` } }
      }
      const { _text, ...pub } = t
      return json(200, pub)
    }
    return json(['/api/files', '/api/start', '/api/stop', '/api/status', '/api/log', '/api/login', '/api/health'].includes(path) ? 405 : 404, { detail: path.match(/^\/api\/(files|start|stop|status|log|login|health)/) ? 'Method Not Allowed' : 'Not Found' })
  }

  return { handle }
}
