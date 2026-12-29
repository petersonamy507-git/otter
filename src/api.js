// Client for the Audio Transcription API (all endpoints, including /api/overview).
// Base URL: VITE_API_BASE_URL, with a per-browser override saved from the Settings page.
// Auth: optional. When the server reports auth_required, a bearer token is kept in localStorage.

// An empty VITE_API_BASE_URL means same-origin calls, for the Vite dev proxy (see vite.config.js).
const ENV_BASE = import.meta.env.VITE_API_BASE_URL ?? import.meta.env.VITE_API_URL
const DEFAULT_BASE = (ENV_BASE ?? 'http://127.0.0.1:8000').trim().replace(/\/+$/, '')
const BASE_KEY = 'otter.apiBaseUrl'
const TOKEN_KEY = 'otter.auth'

// The base URL is a per-browser setting (localStorage). The login token lives in sessionStorage so it ends with the tab.
function safeGet(k, store = 'localStorage') { try { return window[store].getItem(k) } catch { return null } }
function safeSet(k, v, store = 'localStorage') { try { v == null ? window[store].removeItem(k) : window[store].setItem(k, v) } catch { /* storage unavailable */ } }
const tokenGet = () => safeGet(TOKEN_KEY, 'sessionStorage')
const tokenSet = (v) => safeSet(TOKEN_KEY, v, 'sessionStorage')

let baseUrl = safeGet(BASE_KEY) || DEFAULT_BASE
let token = null
let tokenExpiresAt = 0
let onUnauthorized = null

;(function loadToken() {
  try {
    safeSet(TOKEN_KEY, null) // drop tokens left in localStorage by older versions
    const saved = JSON.parse(tokenGet() || 'null')
    if (saved?.token && saved.expiresAt > Date.now()) { token = saved.token; tokenExpiresAt = saved.expiresAt }
    else tokenSet(null)
  } catch { tokenSet(null) }
})()

export const getBaseUrl = () => baseUrl
/** What to show people: the address itself, or this page's own address in proxy mode. */
export const getDisplayBase = () => baseUrl || location.origin
export const getDefaultBaseUrl = () => DEFAULT_BASE
export function setBaseUrl(url) {
  const clean = (url || '').trim().replace(/\/+$/, '')
  baseUrl = clean || DEFAULT_BASE
  safeSet(BASE_KEY, clean && clean !== DEFAULT_BASE ? clean : null)
  return baseUrl
}

export function hasToken() {
  if (token && Date.now() >= tokenExpiresAt) clearToken()
  return !!token
}
export function setToken(t, expiresInSec) {
  token = t
  tokenExpiresAt = Date.now() + (Number(expiresInSec) > 0 ? Number(expiresInSec) * 1000 : 12 * 3600 * 1000) - 5000
  tokenSet(JSON.stringify({ token, expiresAt: tokenExpiresAt }))
}
export function clearToken() { token = null; tokenExpiresAt = 0; tokenSet(null) }
export function setUnauthorizedHandler(fn) { onUnauthorized = fn }

export class ApiError extends Error {
  constructor(message, { status = 0, network = false, unauthorized = false } = {}) {
    super(message)
    this.status = status
    this.network = network
    this.unauthorized = unauthorized
  }
}

/** FastAPI `detail` is a string, or an array of {msg, loc} on 422. */
function detailText(d) {
  if (d == null) return ''
  if (typeof d === 'string') return d
  if (Array.isArray(d)) return d.map((x) => (x && (x.msg || x.message)) || JSON.stringify(x)).join('; ')
  return typeof d === 'object' ? JSON.stringify(d) : String(d)
}

async function errorFromResponse(res) {
  let text = ''
  try { text = await res.text() } catch { /* ignore */ }
  let detail = text
  try { detail = detailText(JSON.parse(text).detail) || text } catch { /* plain text (e.g. 500) */ }
  detail = String(detail).slice(0, 300)
  return { status: res.status, detail }
}

function authHeaders(auth) { return auth && token ? { Authorization: `Bearer ${token}` } : {} }

function handle401(auth, status) {
  if (auth && status === 401) {
    clearToken()
    if (onUnauthorized) onUnauthorized()
    return true
  }
  return false
}

async function request(method, path, { timeout = 15000, json, auth = true, blob = false } = {}) {
  const headers = { ...authHeaders(auth) }
  let body
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json) }
  let res
  try {
    res = await fetch(`${baseUrl}${path}`, { method, headers, body, signal: AbortSignal.timeout(timeout) })
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new ApiError(timedOut ? 'The request timed out' : 'Backend not reachable', { network: true })
  }
  if (!res.ok) {
    const unauth = handle401(auth, res.status)
    const { status, detail } = await errorFromResponse(res)
    throw new ApiError(unauth ? 'Your session has expired. Please sign in again.' : detail || `Request failed (${status})`, { status, unauthorized: unauth })
  }
  try {
    return await (blob ? res.blob() : res.json())
  } catch (err) {
    if (err?.name === 'SyntaxError') throw new ApiError('The server sent an unreadable response', { status: res.status })
    throw new ApiError('The request timed out', { network: true })
  }
}

const enc = encodeURIComponent

/**
 * For safe-to-repeat GETs. Some connections (e.g. dev tunnels) leave a request unanswered while the
 * next one succeeds in seconds, so several shorter attempts work better than one long wait.
 */
async function getWithRetry(path, options, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await request('GET', path, options)
    } catch (err) {
      if (!err.network || i >= attempts) throw err
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * XHR request with upload progress (fetch cannot report it). For a FormData body do not set Content-Type:
 * the browser adds the boundary.
 */
function xhrSend(method, path, { body, headers = {}, onProgress, timeout = 30 * 60 * 1000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, `${baseUrl}${path}`)
    if (hasToken()) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    xhr.timeout = timeout
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total) }
    xhr.onerror = () => reject(new ApiError('Backend not reachable', { network: true }))
    xhr.ontimeout = () => reject(new ApiError('The upload timed out', { network: true }))
    xhr.onload = () => {
      let parsed = null
      try { parsed = JSON.parse(xhr.responseText) } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(parsed)
      const unauth = handle401(true, xhr.status)
      const detail = detailText(parsed?.detail) || (xhr.responseText || '').slice(0, 300) || `Upload failed (${xhr.status})`
      reject(new ApiError(unauth ? 'Your session has expired. Please sign in again.' : detail, { status: xhr.status, unauthorized: unauth }))
    }
    xhr.onabort = () => reject(new ApiError('Upload cancelled'))
    signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.send(body)
  })
}

/** One request with the whole file (POST /api/files). Fails behind proxies and tunnels that limit the request size. */
function upload(file, onProgress) {
  const form = new FormData()
  form.append('file', file)
  return xhrSend('POST', '/api/files', { body: form, onProgress })
}

const PIECE_TRIES = 20 // tries per piece before giving up
const PIECE_TIMEOUT = 30000
const UPLOAD_KEY = 'otter.uploads'
let activeUploads = 0
/** True while a file is being sent: the page polls more slowly then, because pieces and polls share one connection. */
export const isUploading = () => activeUploads > 0

// Unfinished uploads are remembered for this tab. Picking the same file again after a reload continues where it stopped.
function savedUploads() { try { return JSON.parse(safeGet(UPLOAD_KEY, 'sessionStorage') || '{}') || {} } catch { return {} } }
function saveUpload(file, id) { const m = savedUploads(); m[`${file.name}|${file.size}`] = id; safeSet(UPLOAD_KEY, JSON.stringify(m), 'sessionStorage') }
function forgetUpload(file) { const m = savedUploads(); delete m[`${file.name}|${file.size}`]; safeSet(UPLOAD_KEY, Object.keys(m).length ? JSON.stringify(m) : null, 'sessionStorage') }

const RESTART = Symbol('restart')

/** Waits, but ends early (rejecting) when the upload is cancelled. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApiError('Upload cancelled'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new ApiError('Upload cancelled')) }, { once: true })
  })
}

/** Starts a session, or continues one saved for this same file (after a reload). */
async function openSession(file, signal) {
  const saved = savedUploads()[`${file.name}|${file.size}`]
  if (saved) {
    try {
      const s = await request('GET', `/api/uploads/${enc(saved)}`, { timeout: 20000 })
      if (s?.upload_id && Number(s.size) === file.size) return s
    } catch (err) { if (err.unauthorized) throw err }
    forgetUpload(file)
  }
  let lastErr
  for (let i = 0; i < 3; i++) {
    try {
      const s = await request('POST', '/api/uploads', { json: { filename: file.name, size: file.size }, timeout: 30000 })
      saveUpload(file, s.upload_id)
      return s
    } catch (err) {
      if (err.status === 404 || err.status === 405) err.unsupported = true // the route itself is missing: an older server
      if (!err.network || err.unsupported) throw err
      lastErr = err
      await pause(1000 * (i + 1), signal)
    }
  }
  throw lastErr
}

/** One whole attempt: open a session, send every piece in turn, complete. Throws RESTART when the server lost the session. */
async function sendPieces(file, session, { onProgress, onNote, signal }) {
  const size = file.size
  const id = session.upload_id
  const piece = Math.max(64 * 1024, Number(session.chunk_size) || 1024 * 1024) // the server's size, never a fixed one
  let offset = Number(session.received) || 0
  let tries = 0
  if (onProgress) onProgress(size ? offset / size : 0)
  const resync = async () => {
    try {
      const s = await request('GET', `/api/uploads/${enc(id)}`, { timeout: 20000 })
      if (Number.isFinite(Number(s?.received))) offset = Number(s.received)
    } catch (e) {
      if (e.status === 404) throw RESTART
      if (e.unauthorized) throw e
    }
  }
  while (offset < size) {
    if (signal?.aborted) throw new ApiError('Upload cancelled')
    const start = offset
    const end = Math.min(size, start + piece)
    const n = Math.floor(start / piece) + 1
    try {
      const s = await xhrSend('PUT', `/api/uploads/${enc(id)}?offset=${start}`, {
        body: file.slice(start, end),
        headers: { 'Content-Type': 'application/octet-stream' },
        timeout: PIECE_TIMEOUT,
        signal,
        onProgress: (f) => { if (onProgress) onProgress((start + f * (end - start)) / size) },
      })
      const got = Number(s?.received)
      offset = Number.isFinite(got) && got > start ? got : end
      tries = 0
      if (onNote) onNote('')
    } catch (err) {
      if (err.unauthorized || signal?.aborted) throw err
      if (err.status === 404) throw RESTART // the server lost the upload (restart): start the whole upload again
      if ([400, 413, 415].includes(err.status)) { err.fatal = true; throw err } // will not get better by trying again
      if (++tries >= PIECE_TRIES) throw err
      if (onNote) onNote(`Retrying piece ${n}…`)
      if (err.status === 408) { await pause(500, signal); continue } // the server dropped a stalled piece: send it again
      if (err.status === 409) {
        if (/another piece|in progress/i.test(err.message)) await pause(3000, signal) // the earlier try is still being written
        else await resync() // wrong offset: continue from what the server has
        continue
      }
      if (err.network || err.status >= 500) {
        await pause(Math.min(10000, 1000 * 2 ** (tries - 1)), signal) // 1 s, 2 s, 4 s … up to 10 s
        await resync()
        continue
      }
      throw err
    }
  }
  for (let i = 0; i < 3; i++) {
    try {
      const done = await request('POST', `/api/uploads/${enc(id)}/complete`, { timeout: 30000 })
      if (onProgress) onProgress(1)
      return done
    } catch (err) {
      // No reply may still mean it finished: the next try then finds no session.
      if (err.status === 404 && i > 0) return { ok: true, message: 'Uploaded' }
      if (!err.network || i === 2) throw err
      await pause(1000, signal)
    }
  }
}

/**
 * Chunked upload (POST /api/uploads, PUT pieces one at a time, POST .../complete). Needed behind a dev tunnel or proxy,
 * and it survives dropped pieces: after a failure it asks the server how many bytes arrived and continues from there.
 * Processing starts by itself afterwards, so nothing else is called.
 */
async function uploadChunked(file, opts) {
  let restarts = 0
  for (;;) {
    const session = await openSession(file, opts.signal)
    try {
      const done = await sendPieces(file, session, opts)
      forgetUpload(file)
      return done
    } catch (err) {
      if (err === RESTART) {
        forgetUpload(file)
        if (++restarts > 3) throw new ApiError('The server keeps losing this upload. Try again later.', { status: 404 })
        if (opts.onNote) opts.onNote('The server lost the upload. Starting it again…')
        continue
      }
      const cancelled = opts.signal?.aborted
      if (cancelled || err.fatal) { // nothing to resume: remove the half-sent file from the server
        forgetUpload(file)
        request('DELETE', `/api/uploads/${enc(session.upload_id)}`, { timeout: 15000 }).catch(() => {})
      }
      throw cancelled ? new ApiError('Upload cancelled') : err
    }
  }
}

/** Uploads one file: chunked when the server supports it, otherwise one request. opts: { onNote, signal }. */
async function uploadFile(file, onProgress, opts = {}) {
  activeUploads++
  try {
    return await uploadChunked(file, { ...opts, onProgress })
  } catch (err) {
    if (err.unsupported) return upload(file, onProgress) // older server without the chunked routes
    throw err
  } finally {
    activeUploads--
  }
}

export const api = {
  health: () => request('GET', '/api/health', { timeout: 20000, auth: false }),
  login: (username, password) => request('POST', '/api/login', { json: { username, password }, auth: false, timeout: 30000 }),
  files: () => request('GET', '/api/files'),
  upload,
  uploadFile,
  isUploading,
  retry: (name) => request('POST', `/api/files/${enc(name)}/retry`),
  // The AI models reload on these calls (10 to 30 s), so they get 90 s. A timeout does not mean they failed: check with a poll.
  start: () => request('POST', '/api/start', { timeout: 90000 }),
  stop: () => request('POST', '/api/stop', { timeout: 90000 }),
  /** Status, files and new log lines in one request (replaces polling the three separately). */
  overview: (logSince = 0, logEpoch) => request('GET', `/api/overview?log_since=${Number(logSince) || 0}${logEpoch !== undefined && logEpoch !== null ? `&log_epoch=${enc(logEpoch)}` : ''}`),
  /** Process this file first. now=true stops what is running and starts it; now=false puts it next in line. */
  process: (name, { now = true } = {}) => request('POST', `/api/files/${enc(name)}/process?now=${now ? 'true' : 'false'}`, { timeout: 90000 }),
  /** Deletes the file for good: its audio and its transcript or failure report. Stops it first if it is being processed. */
  deleteFile: (name) => request('DELETE', `/api/files/${enc(name)}`, { timeout: 90000 }),
  status: () => request('GET', '/api/status'),
  log: () => request('GET', '/api/log'),
  /**
   * URL of the recording for an <audio> tag (endpoint 12). A tag cannot send headers, so when login is on the
   * token goes in ?access_token=. That form is accepted only by this endpoint. The server supports Range requests.
   */
  audioUrl: (name) => `${baseUrl}/api/files/${enc(name)}/audio${hasToken() ? `?access_token=${enc(token)}` : ''}`,
  transcript: (name) => getWithRetry(`/api/transcripts/${enc(name)}`, { timeout: 15000 }),
  /** Downloads go through fetch so the Authorization header is sent. */
  async download(name) {
    // The body is read inside the attempt, so a download that stalls partway is retried too.
    return getWithRetry(`/api/transcripts/${enc(name)}/download`, { blob: true, timeout: 30000 })
  },
}
