import './style.css'
import { api, ApiError, clearToken, getBaseUrl, getDefaultBaseUrl, getDisplayBase, hasToken, setBaseUrl, setToken, setUnauthorizedHandler } from './api.js'
import { h, loadingBlock } from './dom.js'
import { confirmDialog } from './dialog.js'
import { mountTranscript } from './transcript.js'
import { STAGES, copyText, formatBytes, formatDate, formatSeconds, stageLabel, str } from './util.js'

const STATUS_POLL_MS = 2000 // while running
const UPLOAD_POLL_MS = 5000 // while a file is being sent: pieces and polls share one connection
const STATUS_IDLE_MS = 5000 // while stopped, to notice runs started by other users
const HEALTH_RETRY_MS = 5000
const MAX_MISSED = 3 // failed polls in a row before showing offline (slow tunnels drop some requests)
const ALLOWED_EXT = ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'wma', 'mp4', 'm4v']

const $ = (id) => document.getElementById(id)

const AUTOSTOP_KEY = 'otter.autoStop'
const getAutoStop = () => { try { return localStorage.getItem(AUTOSTOP_KEY) !== '0' } catch { return true } } // on unless turned off
const setAutoStop = (on) => { try { localStorage.setItem(AUTOSTOP_KEY, on ? '1' : '0') } catch { /* storage unavailable */ } }

const S = {
  gen: 0,
  missed: 0,
  connected: null,
  authRequired: null,
  authed: false,
  running: false,
  starting: false,
  stopping: false,
  stopRequested: false,
  stopMessage: '',
  idlePolls: 0,
  autoStopping: false,
  status: { running: false, log_line_count: 0, stage: 'idle', current_file: null, chunk_current: null, chunk_total: null, paused: null, notice: null },
  files: null, // null = not loaded yet
  lineCount: -1,
  logEpoch: undefined,
  legacy: false, // true: the server has no /api/overview
  slowMs: 0,
  lastMs: 0,
  logText: '',
  retrying: new Set(),
  times: new Map(), // file name -> { queued, started, done } in ms, as seen by this page
  processNow: new Map(), // file name -> when Process now was pressed
  deleting: new Set(),
  openTab: '',
  viewing: '',
  uploads: [],
  view: 'home',
  retryTimer: null,
}

/* ------------------------------ toasts ------------------------------ */
const recentToasts = new Map()
function toast(message, kind = 'info', ms = 4500) {
  const now = Date.now()
  if (recentToasts.get(message) > now - 8000) return // dedupe repeating poll errors
  recentToasts.set(message, now)
  const el = h('div', { class: `toast toast-${kind}` }, message)
  $('toasts').append(el)
  requestAnimationFrame(() => el.classList.add('show'))
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300) }, ms)
}

/* ------------------------------ pollers ------------------------------ */
// Each poller runs one request at a time: the next poll is scheduled only after the previous finished.
function makePoller(fn, delay) {
  let timer = null
  let inflight = false
  let again = false
  let active = false
  async function run() {
    if (inflight) { again = true; return }
    inflight = true
    try { await fn() } catch { /* handled inside fn */ } finally { inflight = false }
    if (!active) return
    if (again) { again = false; return run() }
    timer = setTimeout(run, delay())
  }
  return {
    start() { active = true; clearTimeout(timer); run() },
    stop() { active = false; again = false; clearTimeout(timer) },
    kick() { if (!active) return; clearTimeout(timer); run() },
  }
}

// One poller, one request: /api/overview. At most one request every 2 s while running (5 s otherwise); 5 s while a file is being uploaded.
const statusPoller = makePoller(() => pollOverview(S.gen), () => {
  const base = S.status.running || S.starting || S.stopping ? STATUS_POLL_MS : STATUS_IDLE_MS
  return Math.max(api.isUploading() ? UPLOAD_POLL_MS : base, S.slowMs || 0)
})
const filesPoller = { start() {}, stop() {}, kick() {} } // files now come with every overview poll

function stopPollers() { statusPoller.stop(); filesPoller.stop() }

/* ------------------------------ connection & auth ------------------------------ */
function setConnected(value, detail = '') {
  S.connected = value
  $('conn').dataset.state = value === null ? 'checking' : value ? 'ok' : 'down'
  $('connText').textContent = value === null ? 'Connecting…' : value ? 'Connected' : 'Not connected'
  $('conn').title = getDisplayBase()
  $('offlineBanner').hidden = value !== false
  if (value === false) $('offlineDetail').textContent = `${detail || 'Could not reach'} (${getDisplayBase()}). Retrying every ${HEALTH_RETRY_MS / 1000}s…`
  render()
}

async function connect() {
  const gen = ++S.gen
  S.missed = 0
  stopPollers()
  clearTimeout(S.retryTimer)
  setConnected(null)
  try {
    const hres = await api.health()
    if (gen !== S.gen) return
    if (hres?.status !== 'ok') throw new ApiError('Unexpected health response', { network: true })
    S.authRequired = !!hres.auth_required
    setConnected(true)
    updateAuthUi()
    if (S.authRequired && !hasToken()) return showLogin('This server requires a login.')
    startApp()
  } catch (err) {
    if (gen !== S.gen) return
    goOffline(err)
  }
}

function goOffline(err) {
  stopPollers()
  S.status = { ...S.status, running: false }
  setConnected(false, err?.message)
  clearTimeout(S.retryTimer)
  S.retryTimer = setTimeout(connect, HEALTH_RETRY_MS)
}

function startApp() {
  S.authed = true
  if (S.view === 'transcript') route()
  $('login').hidden = true
  document.body.classList.remove('locked')
  S.lineCount = -1
  render()
  statusPoller.start()
  filesPoller.start()
}

function showLogin(message, isError = false) {
  stopPollers()
  S.authed = false
  S.files = null
  transcriptView?.reset()
  S.lineCount = -1
  S.starting = S.stopping = false
  $('login').hidden = false
  document.body.classList.add('locked')
  $('loginMsg').textContent = message || 'This server requires a login.'
  $('loginMsg').classList.toggle('error-text', isError)
  $('loginError').hidden = true
  $('loginBase').textContent = getDisplayBase()
  $('loginBaseInput').value = getBaseUrl()
  $('loginBtn').disabled = false
  $('loginBtn').textContent = 'Sign in'
  render()
  setTimeout(() => $('loginPass').focus(), 50)
}

// Any 401 from a protected endpoint: the api layer already deleted the token.
setUnauthorizedHandler(() => {
  S.authRequired = true
  showLogin('Your session expired. Please sign in again.', true)
})

function updateAuthUi() {
  $('signOut').hidden = !(S.authRequired && S.authed)
  $('authInfo').textContent = S.authRequired === null
    ? 'Checking whether the server needs a login…'
    : S.authRequired
      ? 'This server requires a login. Tokens last about 12 hours and stop working when the backend restarts.'
      : 'This server has login turned off. The API is open to anyone who can reach it, so keep it on a private network.'
}

async function onLogin(e) {
  e.preventDefault()
  const btn = $('loginBtn')
  const err = $('loginError')
  err.hidden = true
  btn.disabled = true
  btn.textContent = 'Signing in…'
  try {
    const res = await api.login($('loginUser').value.trim(), $('loginPass').value)
    if (!res?.token) throw new ApiError('The server did not return a token')
    setToken(res.token, res.expires_in)
    $('loginPass').value = ''
    startApp()
    updateAuthUi()
  } catch (ex) {
    if (ex.status === 400) { // login not enabled: no token needed
      S.authRequired = false
      updateAuthUi()
      return startApp()
    }
    err.textContent = ex.network ? `Could not reach the backend. ${ex.message}` : ex.message
    err.hidden = false
    btn.disabled = false
    btn.textContent = 'Sign in'
  }
}

function signOut() {
  clearToken()
  showLogin('You have been signed out.')
  updateAuthUi()
}

function handleErr(err, gen) {
  if (gen !== S.gen) return
  if (err.unauthorized) return // login screen already shown
  if (err.network || (err.status >= 502 && err.status <= 504)) { // no answer, or a proxy/tunnel saying the backend is down
    if (++S.missed >= MAX_MISSED) goOffline(err)
    return
  }
  toast(err.message, 'error')
}

/* ------------------------------ polling work ------------------------------ */
function normStatus(s) {
  return {
    running: !!s.running,
    log_line_count: Number(s.log_line_count) || 0,
    stage: str(s.stage) || 'idle',
    current_file: s.current_file ?? null,
    chunk_current: s.chunk_current ?? null,
    chunk_total: s.chunk_total ?? null,
    paused: typeof s.paused === 'boolean' ? s.paused : null, // null: an older server that does not say
    notice: str(s.notice) || null,
    percent: s.percent != null && Number.isFinite(Number(s.percent)) ? Number(s.percent) : null, // how much of the current file is done
  }
}

/** True when a file uploaded now starts by itself (processor on, not stopped). */
function startsByItself() {
  const { paused } = S.status
  return paused === null ? S.running : !paused
}

/**
 * One poll = one request: GET /api/overview (status, files and new log lines together). Only one runs at a time;
 * a call made while one is running waits for it. Older servers without /api/overview get the three separate calls.
 */
let curPoll = null
let nextPoll = null
function pollOverview(gen) {
  if (!curPoll) { curPoll = doPoll(gen).finally(() => { curPoll = null }); return curPoll }
  if (!nextPoll) nextPoll = curPoll.then(() => { nextPoll = null; return pollOverview(gen) })
  return nextPoll
}

async function fetchOverview() {
  if (!S.legacy) {
    try { return await api.overview(S.lineCount < 0 ? 0 : S.lineCount, S.lineCount < 0 ? undefined : S.logEpoch) } catch (err) {
      if (err.status !== 404 && err.status !== 405) throw err
      S.legacy = true // an older server: no /api/overview
    }
  }
  const status = await api.status()
  const files = await api.files()
  let log = null
  const next = normStatus(status)
  if (next.log_line_count !== S.lineCount || (S.status.running && !next.running)) {
    const l = await api.log()
    log = { text: str(l.text), line_count: Number(l.line_count) || 0, reset: true, epoch: undefined }
  }
  return { status, files, log }
}

async function doPoll(gen) {
  const t0 = Date.now()
  try {
    const o = await fetchOverview()
    if (gen !== S.gen) return
    S.missed = 0
    S.lastMs = Date.now() - t0
    // A slow answer doubles the wait (up to 15 s). A quick one goes back to normal.
    S.slowMs = S.lastMs > 2000 ? Math.min(15000, Math.max(4000, (S.slowMs || 2000) * 2)) : 0
    if ($('conn').dataset.state === 'ok') $('connText').textContent = S.slowMs ? 'Connected (slow)' : 'Connected'
    const next = normStatus(o.status || {})
    const prev = S.status
    S.status = next
    S.running = next.running
    S.files = Array.isArray(o.files?.files) ? o.files.files : S.files || []
    S.filesAt = Date.now() // the server's running times are as of now: the page adds what passes after this
    trackTimes(S.files)
    for (const [n, since] of S.processNow) {
      const f = S.files.find((x) => x.name === n)
      if (matchesFile(next.current_file, n, f) || Date.now() - since > PROCESS_NOW_MS) S.processNow.delete(n)
    }
    if (o.log) {
      S.logText = o.log.reset ? str(o.log.text) : o.log.text ? `${S.logText}${S.logText ? '\n' : ''}${str(o.log.text)}` : S.logText
      S.lineCount = Number(o.log.line_count) || 0
      S.logEpoch = o.log.epoch
      renderLog()
    }
    const ended = prev.running && !next.running
    if (ended) {
      if (S.stopRequested) { toast(S.stopMessage || 'Processing stopped.', 'info', S.stopMessage ? 9000 : 4500); S.stopMessage = '' }
      else if (!S.processNow.size && next.paused !== true) toast('Processing ended unexpectedly. Check the log for errors.', 'error', 9000)
    }
    if (!next.running) { S.stopping = false; S.stopRequested = false }
    render()
    maybeAutoStop(next, gen)
  } catch (err) { handleErr(err, gen) }
}

/** Stops the processor once it has gone idle with nothing queued, so it does not keep taking new files by itself. */
async function maybeAutoStop(next, gen) {
  if (next.paused !== null) { S.idlePolls = 0; return } // the server reports paused: it starts new uploads by itself and Stop is the user's choice
  if (!getAutoStop() || !next.running || next.stage !== 'idle' || S.starting || S.stopping || S.autoStopping) { S.idlePolls = 0; return }
  if (S.uploads.some((u) => u.state === 'waiting' || u.state === 'uploading')) { S.idlePolls = 0; return }
  if (++S.idlePolls < 2) return // idle on two checks in a row, not just between two files
  S.autoStopping = true
  try {
    const res = await api.files() // look at the server's own list right now, not the copy from up to 5 s ago
    if (gen !== S.gen) return
    const files = Array.isArray(res?.files) ? res.files : []
    S.files = files
    S.filesAt = Date.now()
    if (files.some((f) => f.status === 'queued' || f.status === 'processing')) return
    await onStop('Every queued file is done, so processing was stopped. It will not start again until you press Start. (Change this in Settings.)')
  } catch (err) { handleErr(err, gen) } finally { S.autoStopping = false; S.idlePolls = 0 }
}

/* ------------------------------ actions ------------------------------ */
async function onStart() {
  if (S.starting || S.running || !S.connected) return
  S.starting = true
  render()
  try {
    const res = await api.start()
    if (res.ok) { // always check ok, not only the HTTP status
      if (res.message === 'Started') { S.lineCount = -1; S.logText = ''; renderLog() }
      S.running = true
      S.stopRequested = false
      toast(res.message === 'Already running' ? 'Processing was already running.' : 'Processing started. Loading AI models…', 'success')
    } else {
      toast(`Could not start: ${res.message}`, 'error', 9000)
    }
  } catch (err) {
    // With no reply, the server may or may not have started. Status polling shows which.
    if (!err.unauthorized) toast(err.network ? `No reply to Start (${err.message}). Checking status…` : `Could not start: ${err.message}`, 'error', 9000)
  } finally {
    S.starting = false
    render()
    statusPoller.kick()
    filesPoller.kick()
  }
}

async function onStop(autoMessage = '') {
  if (S.stopping || !S.running) return
  S.stopping = true
  S.stopRequested = true
  S.stopMessage = typeof autoMessage === 'string' ? autoMessage : '' // the Stop button passes a click event, which is ignored
  render()
  statusPoller.kick()
  try {
    const res = await api.stop()
    toast(res.message || 'Stop requested', 'info')
    filesPoller.kick()
  } catch (err) {
    if (err.unauthorized) return
    toast(`Stop request: ${err.message}. Still checking status…`, 'error')
  }
}

async function onRetry(file, btn) {
  if (S.retrying.has(file.name)) return
  S.retrying.add(file.name)
  btn.disabled = true
  btn.classList.add('is-loading')
  try {
    const res = await api.retry(file.name)
    if (!res.ok) throw new ApiError(res.message || 'Retry failed')
    toast(S.running ? `${file.name} queued for retry.` : `${file.name} queued for retry. Press Start to process it.`, 'success')
  } catch (err) {
    if (!err.unauthorized) toast(err.message, 'error', 7000)
  } finally {
    S.retrying.delete(file.name)
    filesPoller.kick()
  }
}

/** Remembers when this page first saw each file queued, processing and finished (the server sends no timings). */
function trackTimes(files) {
  const now = Date.now()
  for (const f of files) {
    let t = S.times.get(f.name)
    if (f.status === 'queued') {
      if (!t || t.done) { t = { queued: Date.parse(f.modified_at) || now }; S.times.set(f.name, t) } // re-queued (retry) starts over
    } else if (f.status === 'processing') {
      if (!t) { t = { queued: now }; S.times.set(f.name, t) }
      if (t.done) { t = { queued: now }; S.times.set(f.name, t) }
      t.started ??= now
    } else if ((f.status === 'completed' || f.status === 'failed') && t && !t.done) {
      t.done = now
      t.started ??= t.queued
    }
  }
  for (const n of [...S.times.keys()]) if (!files.some((f) => f.name === n)) S.times.delete(n)
}

const dur = (ms) => formatSeconds(Math.max(0, ms) / 1000)
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * The times of one file as [label, "m:ss"] pairs: queued, processing and (when finished) the total.
 * They come from the server, which records them, so they survive a reload and cover earlier files.
 * Only an older server without them falls back to what this page has seen itself.
 */
function timeParts(f) {
  const parts = []
  const add = (label, secs) => { if (secs != null) parts.push([label, formatSeconds(secs)]) }
  const age = (Date.now() - (S.filesAt || Date.now())) / 1000 // time since the server's numbers were taken
  if (f.queued_at != null || f.finished_at != null || 'wait_seconds' in f) {
    const wait = num(f.wait_seconds), proc = num(f.process_seconds), total = num(f.total_seconds)
    if (f.status === 'queued') add('Queued', wait != null ? wait + age : null)       // still counting
    else if (f.status === 'processing') { add('Queued', wait); add('Processing', proc != null ? proc + age : null) } // still counting
    else { add('Queued', wait); add('Processing', proc); add('Total', total) }
    return parts
  }
  const t = S.times.get(f.name)
  if (!t) return parts
  const now = Date.now()
  if (f.status === 'queued') add('Queued', (now - t.queued) / 1000)
  else if (f.status === 'processing') { if (t.started > t.queued + 1000) add('Queued', (t.started - t.queued) / 1000); add('Processing', (now - (t.started ?? now)) / 1000) }
  else if (t.done) { add('Queued', (t.started - t.queued) / 1000); add('Processing', (t.done - (t.started ?? t.queued)) / 1000); add('Total', (t.done - t.queued) / 1000) }
  return parts
}

/** The Time column of a row: one line per part. A finished file ends with a bold total. */
function timeEls(f) {
  const parts = timeParts(f)
  if (!parts.length) return [h('span', { class: 'muted' }, '–')]
  return parts.map(([label, value]) => h('div', { class: label === 'Total' ? 'tm-line total' : 'tm-line' }, h('span', { class: 'tm-label' }, label), ' ', h('b', null, value)))
}

/** How much of this file is done, as a bar and a percentage. Only the file being processed has one. */
function rowProgress(f) {
  if (f.status !== 'processing') return null
  const s = S.status
  const mine = s.current_file ? matchesFile(s.current_file, f.name, f) : true
  const pct = mine && s.percent != null ? Math.max(1, Math.min(99, s.percent)) : null
  return h('div', { class: 'fprog' },
    h('div', { class: pct == null ? 'bar small indeterminate' : 'bar small' }, h('div', { class: 'bar-fill', style: pct == null ? '' : `width:${pct}%` })),
    h('span', { class: 'fprog-num' }, pct == null ? 'Starting…' : `${pct}% done`),
  )
}

const PROCESS_NOW_MS = 90000
/** Does the status's current_file mean this list entry? (It may be the stem or the file name with extension.) */
function matchesFile(current, name, f) {
  if (!current) return false
  const c = String(current).toLowerCase()
  return c === name.toLowerCase() || (!!f?.filename && c === String(f.filename).toLowerCase()) || c.replace(/\.[^.]*$/, '') === name.toLowerCase()
}

async function onProcessNow(f) {
  if (S.processNow.has(f.name)) return
  const other = S.status.current_file
  if (S.running && S.status.stage !== 'idle' && other && !matchesFile(other, f.name, f)
      && !(await confirmDialog({
        title: `Process ${f.name} now?`,
        message: `${other} is being processed right now. Processing ${f.name} now stops it, and ${other} starts again from the beginning later.`,
        confirmLabel: 'Process now',
        cancelLabel: 'Keep waiting',
      }))) return
  if (S.processNow.has(f.name)) return // pressed twice while the dialog was open
  S.processNow.set(f.name, Date.now())
  renderFiles()
  try {
    const res = await api.process(f.name, { now: true })
    if (!res.ok) throw new ApiError(res.message || 'Could not start this file')
    toast(res.message || `${f.name} is being processed.`, 'success')
  } catch (err) {
    if (err.network) { // no reply is not a failure: the server may have started it. Look.
      await pollOverview(S.gen).catch(() => {})
      const cur = (S.files || []).find((x) => x.name === f.name)
      if (S.status.running && (matchesFile(S.status.current_file, f.name, cur) || cur?.status === 'processing')) return toast(`${f.name} is being processed.`, 'success')
      S.processNow.delete(f.name)
      return toast(`No reply to Process now (${err.message}). Check the file list, then try again if it did not start.`, 'error', 9000)
    }
    S.processNow.delete(f.name)
    if (!err.unauthorized) toast(`Process now: ${err.message}`, 'error', 9000)
  } finally {
    renderFiles()
    statusPoller.kick()
    filesPoller.kick()
  }
}

async function onDelete(f) {
  if (S.deleting.has(f.name)) return
  const busyNow = f.status === 'processing'
  if (!(await confirmDialog({
    title: `Delete ${f.name}?`,
    message: `${busyNow ? 'It is being processed right now, so processing will be stopped. ' : ''}The audio and its transcript will be deleted for good. This cannot be undone.`,
    confirmLabel: 'Delete',
    danger: true,
  }))) return
  if (S.deleting.has(f.name)) return // pressed twice while the dialog was open
  S.deleting.add(f.name)
  renderFiles()
  try {
    const res = await api.deleteFile(f.name)
    if (!res.ok) throw new ApiError(res.message || 'Could not delete')
    S.files = (S.files || []).filter((x) => x.name !== f.name)
    S.processNow.delete(f.name)
    await transcriptView.purge(f.name)
    if (S.view === 'transcript' && S.viewing === f.name) location.hash = '#/files' // do not keep showing a deleted file
    toast(res.message || `${f.name} deleted.`, 'success')
  } catch (err) {
    if (err.network) { // the server may have deleted it after the browser gave up. Look before saying anything.
      await pollOverview(S.gen).catch(() => {})
      if (S.files && !S.files.some((x) => x.name === f.name)) {
        await transcriptView.purge(f.name)
        if (S.view === 'transcript' && S.viewing === f.name) location.hash = '#/files'
        return toast(`${f.name} deleted.`, 'success')
      }
      return toast(`No reply to Delete (${err.message}). ${f.name} is still listed. Try again.`, 'error', 9000)
    }
    if (!err.unauthorized) toast(err.status === 404 ? `${f.name} was already deleted.` : `Delete failed: ${err.message}`, err.status === 404 ? 'info' : 'error', 9000)
  } finally {
    S.deleting.delete(f.name)
    renderFiles(); renderStats()
    filesPoller.kick(); statusPoller.kick()
  }
}

/** The "Stopped" banner and the server's notice. */
function renderBars() {
  const ok = S.connected && S.authed
  $('pausedBar').hidden = !(ok && S.status.paused)
  $('pausedStart').disabled = S.starting || S.running
  const n = ok ? S.status.notice : null
  $('noticeBar').hidden = !n
  if (n) $('noticeText').textContent = n
}

async function downloadTranscript(name, btn) {
  if (btn) { btn.disabled = true; btn.classList.add('is-loading') }
  try {
    const blob = await api.download(name)
    const url = URL.createObjectURL(blob)
    const a = h('a', { href: url })
    a.download = `${name}.txt`
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  } catch (err) {
    if (!err.unauthorized) toast(err.status === 404 ? 'Transcript not found.' : `Download failed: ${err.message}`, 'error')
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('is-loading') }
  }
}

/* ------------------------------ uploads ------------------------------ */
let uploadChain = Promise.resolve()
let uploadId = 0

function validateName(file) {
  const dot = file.name.lastIndexOf('.')
  const base = dot > 0 ? file.name.slice(0, dot) : file.name
  const ext = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : ''
  if (!ALLOWED_EXT.includes(ext)) return `Unsupported file type. Allowed: ${ALLOWED_EXT.map((e) => '.' + e).join(', ')}`
  if (file.size === 0) return 'File is empty'
  if (!base || base.startsWith('.') || base.length > 150 || !/^[A-Za-z0-9 _.()\-]+$/.test(base)) return 'Invalid file name. Use letters, numbers, spaces, - _ . ( ), up to 150 characters, and do not start with a dot'
  // Names must be unique ignoring extension and case (the server answers 409 otherwise).
  const key = base.toLowerCase()
  const pending = S.uploads.some((u) => u.base === key && u.state !== 'error')
  if (pending || (S.files || []).some((f) => str(f.name).toLowerCase() === key)) return `A file named '${base}' already exists. Rename the file and try again`
  return ''
}

function baseKey(name) {
  const dot = name.lastIndexOf('.')
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase()
}

function queueUploads(fileList) {
  for (const file of Array.from(fileList)) {
    const item = { id: ++uploadId, name: file.name, base: baseKey(file.name), size: file.size, pct: 0, state: 'waiting', msg: '' }
    const problem = validateName(file)
    S.uploads.unshift(item)
    if (problem) { item.state = 'error'; item.msg = problem; continue }
    uploadChain = uploadChain.then(() => uploadOne(file, item))
  }
  renderUploads()
}

async function uploadOne(file, item) {
  if (!S.authed) { item.state = 'error'; item.msg = 'Not signed in'; return renderUploads() }
  if (item.cancelled) return
  item.state = 'uploading'
  item.ctl = new AbortController()
  renderUploads()
  try {
    await api.uploadFile(file, (p) => { item.pct = p; renderUploads() }, { signal: item.ctl.signal, onNote: (n) => { item.note = n; renderUploads() } })
    transcriptView.remember(file.name.replace(/\.[^.]*$/, ''), file) // its transcript can then play this audio without picking it again
    item.state = 'done'
    item.pct = 1
    item.msg = startsByItself() ? 'Uploaded. It starts processing by itself' : 'Uploaded. Processing is stopped, so it waits until you press Start'
    statusPoller.kick() // one poll shows the new file
    setTimeout(() => { S.uploads = S.uploads.filter((u) => u !== item); renderUploads() }, 8000)
  } catch (err) {
    if (item.cancelled) { S.uploads = S.uploads.filter((u) => u !== item) } else { item.state = 'error'; item.msg = err.message }
  }
  item.note = ''
  renderUploads()
}

/* ------------------------------ rendering ------------------------------ */
function render() {
  const { connected, running, starting, stopping } = S
  const ready = connected && S.authed
  $('startBtn').disabled = !ready || running || starting || stopping
  $('stopBtn').disabled = !ready || !running || stopping
  $('startBtn').querySelector('span').textContent = starting ? 'Starting…' : 'Start processing'
  $('stopBtn').querySelector('span').textContent = stopping ? 'Stopping…' : 'Stop'
  updateAuthUi()
  renderBars()
  renderHero()
  renderProgress()
  renderStats()
  renderFiles()
  renderQueueHint()
}

function renderHero() {
  const st = S.status
  let title, sub, mode
  if (S.connected === null) { title = 'Checking status…'; sub = 'Connecting to the backend.'; mode = 'off' }
  else if (!S.connected) { title = 'Backend offline'; sub = 'Start the API server, then this page reconnects on its own.'; mode = 'off' }
  else if (!S.authed) { title = 'Sign in required'; sub = 'Log in to control processing.'; mode = 'off' }
  else if (S.stopping) { title = 'Stopping…'; sub = 'This can take 10 seconds or more. A file stopped partway stays queued for the next run.'; mode = 'busy' }
  else if (S.starting) { title = 'Starting…'; sub = 'Launching the processing script.'; mode = 'busy' }
  else if (S.running) {
    title = stageLabel(st.stage, true)
    sub = st.current_file ? st.current_file : st.stage === 'idle' ? (getAutoStop() ? 'The queue is empty, so processing will stop by itself.' : 'Processing is ON and checks for new audio every 10 seconds. Anything you upload now starts by itself. Press Stop to turn it off.') : 'Preparing…'
    mode = st.stage === 'idle' ? 'idle' : st.stage === 'loading' ? 'busy' : 'live'
  } else if (S.status.paused) { title = 'Paused'; sub = 'Processing is paused. Press Start to process the queue.'; mode = 'off' }
  else { title = 'Not running'; sub = S.logText ? 'The last run’s log is still available.' : 'Upload audio, then press Start to process the queue.'; mode = 'off' }
  $('heroTitle').textContent = title
  $('heroSub').textContent = sub
  $('hero').dataset.mode = mode
  $('heroEyebrow').textContent = S.running ? '● Live' : 'Transcription engine'
}

function renderProgress() {
  const st = S.status
  const body = $('progressBody')
  const chip = $('stageChip')
  if (!S.authed || !S.connected) { body.replaceChildren(h('div', { class: 'empty compact' }, h('p', null, 'Not connected.'))); chip.textContent = '–'; chip.className = 'chip'; return }
  if (!S.running) {
    chip.textContent = 'Stopped'; chip.className = 'chip'
    body.replaceChildren(h('div', { class: 'empty compact' }, h('p', null, 'Processing is not running. Press Start to work through the queued files, one at a time.')))
    return
  }
  chip.textContent = stageLabel(st.stage, true)
  chip.className = st.stage === 'idle' ? 'chip' : 'chip chip-live'
  if (st.stage === 'idle') {
    body.replaceChildren(h('div', { class: 'empty compact' }, h('p', null, 'All queued files are done. New uploads are picked up automatically.')))
    return
  }
  const idx = STAGES.findIndex((s) => s.key === st.stage)
  const hasChunks = ['transcribing', 'formatting'].includes(st.stage) && st.chunk_total
  // The server's overall percent (all stages). Without it (older server) only the chunk stages have one.
  const overall = st.percent != null ? Math.max(1, Math.min(99, st.percent)) : null
  const pct = overall ?? (hasChunks ? Math.max(2, Math.min(100, ((Number(st.chunk_current) - 0.5) / Number(st.chunk_total)) * 100)) : null)
  const detail = [pct != null ? `${Math.round(pct)}% done` : null, hasChunks ? `chunk ${st.chunk_current} of ${st.chunk_total}` : null].filter(Boolean).join(' · ') || 'Working…'
  body.replaceChildren(
    h('div', { class: 'file-row' },
      h('div', { class: 'file-icon' }, h('span', { class: 'fi-note' }, '♪')),
      h('div', { class: 'file-meta' }, h('div', { class: 'file-name' }, st.current_file || 'Starting up…'), h('div', { class: 'file-sub' }, stageLabel(st.stage, true))),
    ),
    h('ol', { class: 'stepper steps7' }, STAGES.map((s, i) => h('li', { class: i < idx ? 'done' : i === idx ? 'active' : '' }, h('span', { class: 'step-dot' }), h('span', null, s.short)))),
    h('div', { class: 'bar-row' },
      h('div', { class: 'bar-label' }, h('span', null, stageLabel(st.stage, true)), h('span', { class: 'bar-num' }, detail)),
      h('div', { class: `bar${pct != null ? '' : ' indeterminate'}` }, h('div', { class: 'bar-fill', style: pct != null ? `width:${pct}%` : '' })),
    ),
    h('p', { class: 'muted small' }, 'Short stages can pass between checks, so a step may be skipped on screen.'),
  )
}

const STATUS_CHIP = { queued: ['chip', 'Queued'], processing: ['chip chip-live', 'Processing'], completed: ['chip chip-ok', 'Completed'], failed: ['chip chip-bad', 'Failed'] }

function renderStats() {
  const f = S.files
  const count = (s) => (f ? f.filter((x) => x.status === s).length : '–')
  $('statQueued').textContent = count('queued')
  $('statProcessing').textContent = count('processing')
  $('statDone').textContent = count('completed')
  $('statFailed').textContent = count('failed')
  $('statFailedCard').classList.toggle('stat-bad', !!f && count('failed') > 0)
  const active = f ? f.filter((x) => x.status === 'queued' || x.status === 'processing').length : 0
  const badge = $('navFilesCount')
  badge.hidden = !active
  badge.textContent = String(active)
}

function renderQueueHint() {
  const el = $('queueHint')
  const queued = S.files ? S.files.filter((x) => x.status === 'queued').length : 0
  if (!S.authed || !queued) { el.hidden = true; return }
  el.hidden = false
  el.replaceChildren(
    h('span', null, S.running || startsByItself() ? `${queued} file${queued === 1 ? '' : 's'} queued. ${queued === 1 ? 'It' : 'They'} will be processed one at a time.` : `${queued} file${queued === 1 ? '' : 's'} queued. Processing is stopped, so ${queued === 1 ? 'it waits' : 'they wait'} for Start.`),
    S.running || startsByItself() ? null : h('button', { class: 'btn btn-primary btn-sm', disabled: S.starting || !S.connected, onclick: onStart }, 'Start processing'),
  )
}

/**
 * "Process now" only helps when this file would not start by itself soon: processing is stopped, or another
 * file is being processed and this one should jump the queue. While the processor is loading or picking its
 * next file it takes the queue by itself, and pressing the button would only restart the loading.
 */
function canProcessNow(f) {
  if (f.can_retry) return true // a failed file is not in line
  if (f.status !== 'queued') return false
  const s = S.status
  if (s.paused || !s.running) return true
  return !!s.current_file && s.stage !== 'idle' && !matchesFile(s.current_file, f.name, f)
}

function fileActions(f, compact = false) {
  const acts = []
  if (f.has_transcript) {
    acts.push(h('a', { class: 'btn btn-ghost btn-sm', href: `#/transcripts/${encodeURIComponent(f.name)}` }, 'View'))
    if (!compact) acts.push(h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => downloadTranscript(f.name, e.currentTarget) }, 'Download'))
  }
  if (!compact && f.status === 'completed' && f.has_transcript && (f.has_audio ?? !!f.filename)) {
    acts.push(h('a', { class: 'btn btn-ghost btn-sm', href: `#/transcripts/${encodeURIComponent(f.name)}`, onclick: () => { S.openTab = 'play' } }, '▶ Play'))
  }
  if (f.can_retry) acts.push(h('button', { class: 'btn btn-danger-soft btn-sm', disabled: S.retrying.has(f.name), onclick: (e) => onRetry(f, e.currentTarget) }, 'Retry'))
  if (!compact && canProcessNow(f) && (f.has_audio ?? !!f.filename) && f.status !== 'processing') {
    const busy = S.processNow.has(f.name)
    acts.push(h('button', { class: `btn btn-primary btn-sm${busy ? ' is-loading' : ''}`, disabled: busy, onclick: (e) => onProcessNow(f) }, busy ? 'Starting…' : 'Process now'))
  }
  if (!compact) acts.push(h('button', { class: `btn btn-danger-soft btn-sm${S.deleting.has(f.name) ? ' is-loading' : ''}`, disabled: S.deleting.has(f.name), onclick: () => onDelete(f) }, 'Delete'))
  return acts
}

/**
 * The small line under a file name, from has_audio (older servers: from filename).
 * Finished files without audio are normal (their audio was deleted when processed), so they show nothing.
 * A failed file without audio is the one case worth a note, because it cannot be retried.
 */
/** What a queued or processing file is really waiting for (it stays queued while the AI models load, 10 to 30 s). */
function fileLabel(f) {
  const s = S.status
  if (f.status === 'processing') return progressLabel(s)
  if (f.status === 'queued') {
    if (s.paused) return 'Paused. Press Start, or Process now on this file'
    if (!s.running) return s.paused === null ? 'Waiting for processing to start…' : 'Waiting for the server to start processing…'
    if (s.stage === 'loading') return 'Loading the AI models (10 to 30 s)…'
    return `Waiting in line (now: ${s.current_file ?? '…'})`
  }
  return f.status
}

function progressLabel(s) {
  const n = s.chunk_total ? ` ${s.chunk_current ?? 0}/${s.chunk_total}` : ''
  switch (s.stage) {
    case 'loading': return 'Loading the AI models…'
    case 'preparing': return 'Preparing…'
    case 'transcribing': return `Transcribing${n}`
    case 'aligning': return 'Aligning words with time…'
    case 'formatting': return `Formatting${n}`
    case 'summarizing': return 'Summarizing…'
    case 'saving': return 'Saving…'
    default: return 'Working…'
  }
}

function audioNote(f) {
  const hasAudio = f.has_audio ?? !!f.filename
  if (hasAudio) return `♪ ${f.filename || 'Audio available'}`
  if (f.status === 'failed' || f.status === 'queued' || f.status === 'processing') return 'The audio file is gone. Upload it again.'
  return ''
}

function renderFiles() {
  const files = S.files
  // Files table
  const body = $('filesBody')
  const rows = (files || []).map((f) => {
    const [cls, label] = STATUS_CHIP[f.status] || ['chip', str(f.status) || 'Unknown']
    return h('tr', null,
      h('td', { class: 'fname' }, h('div', { class: 'fn' }, f.name), audioNote(f) ? h('div', { class: 'fsub' }, audioNote(f)) : null),
      h('td', null, h('span', { class: cls }, label), (f.status === 'queued' || f.status === 'processing') ? h('div', { class: 'fsub' }, fileLabel(f)) : null, rowProgress(f)),
      h('td', { class: 'tm tcell', 'data-name': f.name }, timeEls(f)),
      h('td', null, formatBytes(f.size_bytes)),
      h('td', null, formatDate(f.modified_at)),
      h('td', { class: 'right' }, h('div', { class: 'row-actions' }, fileActions(f))),
    )
  })
  const waiting = !files && S.authed && S.connected
  body.replaceChildren(...(waiting ? [h('tr', null, h('td', { colSpan: 6 }, loadingBlock('Loading files…', { compact: true })))] : rows))
  $('filesEmpty').hidden = !files || files.length > 0
  $('filesMeta').textContent = files ? `${files.length} file${files.length === 1 ? '' : 's'}` : 'Loading…'

  // Latest files on Home
  const latest = $('latestFiles')
  if (!files) { latest.replaceChildren(S.authed && S.connected ? loadingBlock('Loading files…', { compact: true }) : h('div', { class: 'empty compact' }, h('p', null, 'Not connected.'))); return }
  if (!files.length) { latest.replaceChildren(h('div', { class: 'empty compact' }, h('p', null, 'No files yet. Upload audio on the Files page.'))); return }
  const sorted = [...files].sort((a, b) => str(b.modified_at).localeCompare(str(a.modified_at))).slice(0, 6)
  latest.replaceChildren(h('ul', { class: 'files' }, sorted.map((f) => {
    const [cls, label] = STATUS_CHIP[f.status] || ['chip', str(f.status)]
    return h('li', { class: `file-item ${f.status}` },
      h('div', { class: 'fi-meta' }, h('div', { class: 'fi-name' }, f.name), h('div', { class: 'fi-sub' }, `${formatBytes(f.size_bytes)} · ${formatDate(f.modified_at)}`)),
      h('span', { class: cls }, label),
      fileActions(f, true),
    )
  })))
}

function cancelUpload(u) {
  u.cancelled = true
  if (u.ctl) u.ctl.abort() // also deletes the half-sent upload on the server
  S.uploads = S.uploads.filter((x) => x !== u)
  renderUploads()
}

function renderUploads() {
  $('uploads').replaceChildren(...S.uploads.map((u) => h('div', { class: `upload ${u.state}` },
    h('div', { class: 'u-main' },
      h('span', { class: 'u-name' }, u.name),
      h('span', { class: 'u-meta' }, u.state === 'uploading' ? `${Math.round(u.pct * 100)}% of ${formatBytes(u.size)}${u.note ? ` · ${u.note}` : ''}` : u.state === 'waiting' ? 'Waiting…' : u.msg || formatBytes(u.size)),
    ),
    h('div', { class: 'bar small' }, h('div', { class: 'bar-fill', style: `width:${u.state === 'error' ? 100 : Math.round(u.pct * 100)}%` })),
    u.state === 'error' ? h('button', { class: 'link-btn', onclick: () => { S.uploads = S.uploads.filter((x) => x !== u); renderUploads() } }, 'Dismiss') : null,
    u.state === 'uploading' || u.state === 'waiting' ? h('button', { class: 'link-btn', onclick: () => cancelUpload(u) }, 'Cancel') : null,
  )))
}

/* ------------------------------ log ------------------------------ */
function classifyLine(t) {
  if (/^\[  Error  \]|^Error processing|^Traceback|Error:|Exception/.test(t)) return 'l-err'
  if (/^Completed processing:/.test(t)) return 'l-ok'
  if (/^Processing: /.test(t)) return 'l-file'
  if (/^\[  Status  \]/.test(t)) return 'l-status'
  if (/^={10,}$/.test(t)) return 'l-rule'
  if (/^\[  .+  \]/.test(t)) return 'l-tag'
  if (/warning/i.test(t)) return 'l-warn'
  return ''
}

function renderLog() {
  const pre = $('log')
  const q = $('logSearch').value.trim().toLowerCase()
  const onlyErrors = $('onlyErrors').checked
  const lines = S.logText ? S.logText.split('\n') : []
  const frag = document.createDocumentFragment()
  let shown = 0
  for (const line of lines) {
    const cls = classifyLine(line.trim())
    if (onlyErrors && cls !== 'l-err') continue
    if (q && !line.toLowerCase().includes(q)) continue
    frag.append(h('span', { class: 'll ' + cls }, line + '\n')) // text node only, never HTML
    shown++
  }
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40 || !pre.childElementCount
  if (!lines.length) pre.textContent = S.connected ? 'No log yet. Start processing to see output here.' : 'Not connected.'
  else pre.replaceChildren(frag)
  if ($('autoScroll').checked && atBottom) pre.scrollTop = pre.scrollHeight
  $('logFoot').textContent = q || onlyErrors ? `Showing ${shown.toLocaleString()} of ${lines.length.toLocaleString()} lines.` : `${lines.length.toLocaleString()} lines. The log is held in memory on the server and is cleared when a new run starts.`
  const tail = lines.filter((l) => l.trim() && !/^={10,}$/.test(l.trim())).slice(-10)
  $('tail').replaceChildren(...(tail.length ? tail.map((l) => h('span', { class: 'll ' + classifyLine(l.trim()) }, l + '\n')) : ['Nothing yet.']))
}

/* ------------------------------ router ------------------------------ */
const TITLES = { home: 'Home', files: 'Files', transcript: 'Transcript', log: 'Activity log', settings: 'Settings' }
let transcriptView = null
let transcriptReq = 0

function route() {
  const hash = location.hash.replace(/^#\/?/, '')
  const [first, ...rest] = hash.split('/')
  let view = TITLES[first] ? first : first === 'transcripts' ? 'transcript' : 'home'
  const param = rest.length ? decodeURIComponent(rest.join('/')) : ''
  if (view === 'transcript' && !param) view = 'files'
  S.view = view
  S.viewing = view === 'transcript' ? param : ''
  document.querySelectorAll('.view').forEach((v) => (v.hidden = v.dataset.view !== view))
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.view === (view === 'transcript' ? 'files' : view)))
  $('pageTitle').textContent = TITLES[view]
  document.body.classList.remove('nav-open')
  if (view === 'log') $('log').scrollTop = $('log').scrollHeight
  if (view === 'transcript') loadTranscript(param)
  else transcriptView.pause()
}

async function loadTranscript(name) {
  const req = ++transcriptReq
  transcriptView.loading(name)
  if (!S.authed) return // reloads after sign-in via route()
  try {
    const t = await api.transcript(name)
    if (req !== transcriptReq) return
    // On a direct visit or reload the file list may not be loaded yet. Know has_audio before asking for audio.
    if (!S.files) {
      try { const res = await api.files(); if (Array.isArray(res?.files)) S.files = res.files } catch { /* unknown: the player falls back by itself */ }
      if (req !== transcriptReq) return
    }
    // Play from the server when the file list says it has the audio (has_audio). Unknown: try it, fall back if it fails.
    const entry = (S.files || []).find((f) => f.name === name)
    const hasAudio = entry ? (entry.has_audio ?? !!entry.filename) : true
    const openTab = S.openTab; S.openTab = ''
    transcriptView.show(t, hasAudio ? api.audioUrl(name) : null, hasAudio ? openTab : '')
  } catch (err) {
    if (req !== transcriptReq || err.unauthorized) return
    transcriptView.error(name, err.status === 404 ? 'There is no transcript with this name.' : err.message, err.status === 404, () => loadTranscript(name))
  }
}

/* ------------------------------ init ------------------------------ */
function init() {
  transcriptView = mountTranscript($('transcriptRoot'), {
    onBack: () => { location.hash = '#/files' },
    onDownload: downloadTranscript,
    scope: getDisplayBase,
    onCopy: async (text) => { const ok = await copyText(text); toast(ok ? 'Copied.' : 'Copy failed.', ok ? 'success' : 'error') },
  })
  $('menuBtn').addEventListener('click', () => document.body.classList.toggle('nav-open'))
  $('startBtn').addEventListener('click', onStart)
  $('stopBtn').addEventListener('click', onStop)
  $('retryBtn').addEventListener('click', connect)
  $('pausedStart').addEventListener('click', onStart)
  $('autoStop').checked = getAutoStop()
  $('autoStop').addEventListener('change', (e) => { setAutoStop(e.target.checked); toast(e.target.checked ? 'Processing will stop by itself when the queue is empty.' : 'Processing will keep running and take new files by itself until you press Stop.', 'info') })
  $('signOut').addEventListener('click', signOut)
  $('loginForm').addEventListener('submit', onLogin)
  $('loginBaseSave').addEventListener('click', () => { setBaseUrl($('loginBaseInput').value); connect() })
  $('logSearch').addEventListener('input', renderLog)
  $('onlyErrors').addEventListener('change', renderLog)
  $('copyLog').addEventListener('click', async () => { const ok = await copyText(S.logText); toast(ok ? 'Log copied.' : 'Copy failed.', ok ? 'success' : 'error') })
  $('downloadLog').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([S.logText], { type: 'text/plain' }))
    const a = h('a', { href: url })
    a.download = `transcription-log-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.txt`
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })

  const dz = $('dropzone')
  $('fileInput').addEventListener('change', (e) => { queueUploads(e.target.files); e.target.value = '' })
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click() } })
  ;['dragenter', 'dragover'].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.add('drag') }))
  ;['dragleave', 'drop'].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.remove('drag') }))
  dz.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) queueUploads(e.dataTransfer.files) })

  const applyUrl = (url) => { $('baseUrl').value = url; $('docsLink').href = `${url || location.origin}/docs` }
  applyUrl(getBaseUrl())
  $('defaultUrl').textContent = getDefaultBaseUrl()
  $('settingsForm').addEventListener('submit', (e) => { e.preventDefault(); const u = setBaseUrl($('baseUrl').value); applyUrl(u); toast(`Connecting to ${u}…`, 'info'); connect() })
  $('resetUrl').addEventListener('click', () => { applyUrl(setBaseUrl('')); connect() })

  // No point polling a hidden tab. Resume (and refresh at once) when it is visible again.
  document.addEventListener('visibilitychange', () => {
    if (!S.authed || !S.connected) return
    if (document.hidden) stopPollers()
    else { statusPoller.start(); filesPoller.start() }
  })

  // Running timers (queued / processing) tick every second without redrawing the table.
  setInterval(() => {
    if (document.hidden || !S.files) return
    for (const el of document.querySelectorAll('#filesBody .tm')) {
      const f = S.files.find((x) => x.name === el.dataset.name)
      if (f && (f.status === 'queued' || f.status === 'processing')) el.replaceChildren(...timeEls(f))
    }
  }, 1000)

  window.addEventListener('hashchange', route)
  route()
  renderLog()
  renderUploads()
  render()
  connect()
}

init()
