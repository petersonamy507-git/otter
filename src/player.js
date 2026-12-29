// Audio playback synced to word timestamps.
// Source order: a file picked/uploaded here (remembered in this browser), else the server's audio, else pick a file.
// Picked files are kept in this browser only (IndexedDB), so each recording needs choosing just once. Never uploaded.
import { h } from './dom.js'
import { formatSeconds } from './util.js'

/** Tiny IndexedDB key/value store for picked recordings. Every call degrades to "nothing saved" if storage is blocked. */
const store = {
  db: null,
  open() {
    if (!this.db) {
      this.db = new Promise((resolve, reject) => {
        try {
          const req = indexedDB.open('otter-audio', 1)
          req.onupgradeneeded = () => req.result.createObjectStore('files')
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        } catch (e) { reject(e) }
      })
    }
    return this.db
  },
  async run(mode, fn) {
    try {
      const db = await this.open()
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('files', mode)
        const req = fn(tx.objectStore('files'))
        req.onerror = () => reject(req.error)
        if (mode === 'readwrite') { // a write counts only once the browser has committed it
          tx.oncomplete = () => resolve(true)
          tx.onerror = tx.onabort = () => reject(tx.error)
        } else req.onsuccess = () => resolve(req.result)
      })
    } catch { return undefined }
  },
  get: (key) => store.run('readonly', (s) => s.get(key)),
  set: (key, blob) => store.run('readwrite', (s) => s.put(blob, key)),
  del: (key) => store.run('readwrite', (s) => s.delete(key)),
}

/** scope: () => string, e.g. the server address, so recordings from different servers never mix. */
export function createPlayer({ scope = () => '' } = {}) {
  const keyOf = (n) => `${scope()}|${n}`
  let saved = false // the current local file is also kept in this browser
  const persisted = new Set() // transcript names whose recording is stored in this browser
  let name = null
  let expected = null // transcript duration in seconds, if known
  let url = null
  let words = [] // [{el, time}] sorted by time
  let active = -1
  let activeRow = null // the highlighted line or turn
  let frame = 0
  let changed = () => {}
  let wordCb = () => {}
  const known = new Map() // transcript name -> File/Blob chosen, uploaded or downloaded in this session
  let fetching = false // server audio is loading its metadata
  let remote = false // the current source is a server URL (not a local file)
  let fetchNote = ''
  let loadTimer = 0 // retries server audio that never starts loading
  let attempts = 0
  let buffering = false // playing, but waiting for the server to send more

  const audio = h('audio', { controls: true, preload: 'metadata' })
  const input = h('input', { type: 'file', accept: 'audio/*,video/mp4,.mp3,.wav,.m4a,.flac,.ogg,.aac,.wma,.mp4,.m4v' })
  input.hidden = true
  const pick = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => input.click() })
  const forget = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => forgetSaved() }, 'Remove saved audio')
  const note = h('p', { class: 'muted small player-note' })
  const el = h('div', { class: 'player' }, pick, forget, audio, input, note)

  function reflect(message) {
    audio.hidden = !url
    el.classList.toggle('has-audio', !!url)
    pick.textContent = url ? 'Change audio' : 'Choose audio file'
    pick.hidden = fetching
    forget.hidden = !(saved && url && !remote)
    note.textContent = message || (fetching ? 'Loading the recording from the server…' : url ? (saved && !remote ? 'Saved in this browser, so it is ready next time. It is not uploaded anywhere.' : '') : `${fetchNote ? fetchNote + ' ' : ''}Choose this recording from your computer to play it and see each word as it is spoken. The file stays on your computer.`)
    note.hidden = !note.textContent
  }

  /** Index of the last word that has started at time t, or -1. */
  function indexAt(t) {
    let lo = 0
    let hi = words.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (words[mid].time <= t) { found = mid; lo = mid + 1 } else hi = mid - 1
    }
    return found
  }

  const QUIET_AFTER = 4 // seconds with no new word before the big display shows "…"
  const QUIET = { text: '…' }
  let quiet = false

  function sync() {
    const t = audio.currentTime
    const i = url && (t > 0 || !audio.paused) ? indexAt(t + 0.05) : -1
    const q = i >= 0 && t - words[i].time > QUIET_AFTER
    if (i === active && q === quiet) return
    if (i !== active) {
      words.forEach((w, n) => {
        w.el.classList.toggle('spoken', n < i)
        w.el.classList.toggle('now', n === i)
      })
      active = i
      // The line (or speaker turn) that holds the current word is highlighted too
      const row = i >= 0 ? words[i].row ?? null : null
      if (row !== activeRow) { activeRow?.classList.remove('now-row'); row?.classList.add('now-row'); activeRow = row }
      if (i >= 0 && !audio.paused) words[i].el.scrollIntoView({ block: 'nearest' })
    }
    quiet = q
    wordCb(i < 0 ? null : q ? QUIET : words[i])
  }

  // timeupdate fires only a few times a second, which is too slow to follow single words.
  function tick() { sync(); frame = requestAnimationFrame(tick) }
  audio.addEventListener('play', () => { cancelAnimationFrame(frame); tick() })
  audio.addEventListener('pause', () => { cancelAnimationFrame(frame); sync() })
  audio.addEventListener('seeked', sync)
  audio.addEventListener('loadedmetadata', () => {
    clearTimeout(loadTimer)
    const wasLoading = fetching
    fetching = false
    const off = expected != null && Number.isFinite(audio.duration) && Math.abs(audio.duration - expected) > 3
    reflect(off ? `This audio is ${formatSeconds(audio.duration)} long but the transcript is for ${formatSeconds(expected)}. ${remote ? 'The server audio may not match this transcript.' : 'Check that you chose the right file.'}` : '')
    if (wasLoading) changed()
  })
  /** The server could not deliver the audio: use a saved copy, or let the user pick the file. */
  function failRemote(message) {
    fetchNote = message
    clear()
    reflect()
    restore(name)
    changed()
  }

  audio.addEventListener('error', () => {
    if (!url) return
    if (remote) failRemote('The server could not provide this audio.')
    else reflect('This browser cannot play that file. Try an MP3, WAV or M4A copy.')
  })

  // Some connections (e.g. dev tunnels) sometimes leave a request unanswered. Ask again instead of waiting forever.
  const LOAD_WAIT_MS = 15000
  const MAX_ATTEMPTS = 4
  function armLoadTimer() {
    clearTimeout(loadTimer)
    if (!remote || !fetching) return
    loadTimer = setTimeout(() => {
      if (!remote || !fetching) return
      if (++attempts >= MAX_ATTEMPTS) return failRemote('The server was too slow to send this audio.')
      reflect(`The server is slow to send the audio. Trying again (${attempts + 1} of ${MAX_ATTEMPTS})…`)
      audio.load()
      armLoadTimer()
    }, LOAD_WAIT_MS)
  }

  // While playing, show when the server is the one holding things up, so a paused-looking word is not a mystery.
  const BUFFERING = { text: 'Buffering…' }
  const current = () => (active >= 0 ? (quiet ? QUIET : words[active]) : null)
  audio.addEventListener('waiting', () => { if (url && !audio.paused) { buffering = true; wordCb(BUFFERING) } })
  audio.addEventListener('playing', () => { if (buffering) { buffering = false; wordCb(current()) } })
  audio.addEventListener('pause', () => { if (buffering) { buffering = false; wordCb(current()) } })

  function clear() {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    if (url && !remote) URL.revokeObjectURL(url)
    url = null
    remote = false
    fetching = false
    saved = false
    buffering = false
    clearTimeout(loadTimer)
    active = -1
  }

  /** Looks for a recording saved in this browser and plays it if found. */
  async function restore(forName) {
    const blob = await store.get(keyOf(forName))
    if (!blob || name !== forName || url) return // nothing saved, or the user moved on / already has audio
    known.set(forName, blob)
    persisted.add(forName)
    useFile(blob)
    saved = true
    reflect()
    changed()
  }

  async function forgetSaved() {
    if (!name) return
    await store.del(keyOf(name))
    persisted.delete(name)
    known.delete(name)
    clear()
    fetchNote = ''
    reflect()
    changed()
  }

  function useFile(file) {
    clear()
    url = URL.createObjectURL(file)
    audio.src = url
    reflect()
  }

  /** Play straight from the server (it supports Range, so seeking works without downloading everything). */
  function useUrl(src) {
    clear()
    url = src
    remote = true
    fetching = true
    attempts = 0
    audio.src = src
    reflect()
    armLoadTimer()
  }

  input.addEventListener('change', () => {
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    useFile(file)
    saved = false
    reflect()
    changed()
    if (name) {
      const mine = name
      known.set(mine, file)
      // Say "saved" only after the browser confirms it, so a reload right now never loses a recording we claimed to keep.
      store.set(keyOf(mine), file).then((ok) => {
        if (name !== mine || !url) return
        if (ok) { persisted.add(mine); saved = true; reflect() } else reflect('Could not keep this recording in the browser (storage blocked or full). You will need to choose it again next time.')
        changed()
      })
    }
  })

  reflect()

  return {
    el,
    hasAudio: () => !!url,
    choose: () => input.click(),
    onChange(fn) { changed = fn },
    /** Called with the word entry that is being spoken (or null) whenever it changes. */
    onWord(fn) {
      wordCb = fn
      fn(buffering ? BUFFERING : current()) // show what is happening right now, not only on the next change
    },
    /** Remember a file (e.g. one just uploaded) so its transcript can play it without asking. */
    remember(transcriptName, file) { known.set(transcriptName, file) },
    /** Forget everything kept for a deleted transcript (this session and the saved copy in this browser). */
    purge(transcriptName) { known.delete(transcriptName); persisted.delete(transcriptName); return store.del(keyOf(transcriptName)) },
    /** Keeps the chosen audio when the same transcript is reloaded; drops it for any other. */
    /**
     * src: URL of the server's audio for this transcript, null when the server has none, undefined when unknown.
     * Without usable server audio the user picks the file from their computer instead.
     */
    load(nextName, duration = null, src = undefined) {
      expected = duration
      if (nextName === name) return
      name = nextName
      fetching = false
      fetchNote = ''
      clear()
      if (known.has(name)) { useFile(known.get(name)); saved = persisted.has(name) } // picked or uploaded earlier: no need to pick it again
      else if (src) useUrl(src)
      else {
        if (src === null) fetchNote = 'The server has no audio for this file.'
        restore(name) // a copy saved in this browser from an earlier visit
      }
      reflect()
    },
    isFetching: () => fetching,
    isRemote: () => remote,
    /** list: [{ el, time, text, row? }]. row is the line or turn that contains the word, highlighted while it is spoken. */
    setWords(list) {
      activeRow?.classList.remove('now-row')
      activeRow = null
      words = [...list].sort((a, b) => a.time - b.time)
      active = -1
      quiet = false
      wordCb = () => {}
      sync()
    },
    seek(t) {
      if (!url) return
      audio.currentTime = t
      audio.play().catch(() => {})
    },
    pause() { audio.pause() },
  }
}
