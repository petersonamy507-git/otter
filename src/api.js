// Client for the Audio Transcription API (all 12 endpoints).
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

async function request(method, path, { timeout = 20000, json, auth = true, blob = false } = {}) {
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

/** Upload with progress (fetch cannot report upload progress). Do not set Content-Type: the browser adds the boundary. */
function upload(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${baseUrl}/api/files`)
    if (hasToken()) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.timeout = 30 * 60 * 1000
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total) }
    xhr.onerror = () => reject(new ApiError('Backend not reachable', { network: true }))
    xhr.ontimeout = () => reject(new ApiError('The upload timed out', { network: true }))
    xhr.onload = () => {
      let body = null
      try { body = JSON.parse(xhr.responseText) } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body)
      const unauth = handle401(true, xhr.status)
      const detail = detailText(body?.detail) || (xhr.responseText || '').slice(0, 300) || `Upload failed (${xhr.status})`
      reject(new ApiError(unauth ? 'Your session has expired. Please sign in again.' : detail, { status: xhr.status, unauthorized: unauth }))
    }
    const form = new FormData()
    form.append('file', file)
    xhr.send(form)
  })
}

export const api = {
  health: () => request('GET', '/api/health', { timeout: 20000, auth: false }),
  login: (username, password) => request('POST', '/api/login', { json: { username, password }, auth: false, timeout: 30000 }),
  files: () => request('GET', '/api/files'),
  upload,
  retry: (name) => request('POST', `/api/files/${enc(name)}/retry`),
  start: () => request('POST', '/api/start', { timeout: 30000 }),
  stop: () => request('POST', '/api/stop', { timeout: 30000 }), // can take 10 s or more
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
