export const STAGES = [
  { key: 'loading', label: 'Loading AI models', short: 'Load models' },
  { key: 'preparing', label: 'Preparing file', short: 'Prepare' },
  { key: 'transcribing', label: 'Converting speech to text', short: 'Transcribe' },
  { key: 'aligning', label: 'Adding timestamps', short: 'Timestamps' },
  { key: 'formatting', label: 'Formatting conversation', short: 'Format' },
  { key: 'summarizing', label: 'Summarizing', short: 'Summarize' },
  { key: 'saving', label: 'Saving', short: 'Save' },
]

export function stageLabel(stage, running) {
  if (stage === 'idle') return running ? 'Waiting for new files' : 'Stopped'
  return STAGES.find((s) => s.key === stage)?.label || (stage ? String(stage) : 'Working')
}

export const str = (v) => (v == null ? '' : String(v))

export function formatSeconds(s) {
  if (typeof s !== 'number' || !Number.isFinite(s)) return ''
  const total = Math.max(0, Math.round(s))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

export function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '–'
  if (n < 1024) return `${n} B`
  const u = ['KB', 'MB', 'GB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`
}

export function formatDate(iso) {
  if (!iso) return '–'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return str(iso)
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** Copies text. Falls back to a hidden textarea where the Clipboard API is unavailable (e.g. plain http on a LAN address). */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true }
  } catch { /* fall through to the legacy path */ }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
  document.body.append(ta)
  ta.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  ta.remove()
  return ok
}
