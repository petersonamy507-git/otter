// Gives every word of the formatted conversation a time, so it can follow the audio.
// The conversation is the transcript rewritten into speaker turns, so most words are the same and in the
// same order. Words the AI dropped (um, uh), joined ("all right" to "alright") or changed are skipped; they
// take the time of the word before.

const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const DP_LIMIT = 400000 // gaps up to this many cells (rows x columns) are aligned exactly

/** Longest increasing run of `pairs` ([i, j], sorted by i) by j. */
function increasing(pairs) {
  const tails = [] // tails[k]: index in pairs of the smallest j that ends a run of length k + 1
  const prev = new Array(pairs.length).fill(-1)
  for (let p = 0; p < pairs.length; p++) {
    let lo = 0, hi = tails.length
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]][1] < pairs[p][1]) lo = mid + 1; else hi = mid }
    if (lo > 0) prev[p] = tails[lo - 1]
    tails[lo] = p
  }
  const out = []
  for (let p = tails.length ? tails[tails.length - 1] : -1; p >= 0; p = prev[p]) out.push(pairs[p])
  return out.reverse()
}

/** Exact alignment (longest common subsequence) of two short ranges. */
function lcs(c, t, c0, c1, t0, t1, out) {
  const n = c1 - c0, m = t1 - t0, w = m + 1
  const d = new Uint16Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      d[i * w + j] = c[c0 + i] === t[t0 + j] ? d[(i + 1) * w + j + 1] + 1 : Math.max(d[(i + 1) * w + j], d[i * w + j + 1])
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (c[c0 + i] === t[t0 + j]) { out[c0 + i] = t0 + j; i++; j++ } else if (d[(i + 1) * w + j] >= d[i * w + j + 1]) i++; else j++
  }
}

/** Fills out[i] = j for the words of c[c0, c1) that match words of t[t0, t1). */
function align(c, t, c0, c1, t0, t1, out, size) {
  while (c0 < c1 && t0 < t1 && c[c0] === t[t0]) { out[c0] = t0; c0++; t0++ } // same start
  while (c0 < c1 && t0 < t1 && c[c1 - 1] === t[t1 - 1]) { out[c1 - 1] = t1 - 1; c1--; t1-- } // same end
  if (c0 >= c1 || t0 >= t1) return
  if ((c1 - c0) * (t1 - t0) <= DP_LIMIT) return lcs(c, t, c0, c1, t0, t1, out)

  // Large gap: use runs of `size` words that occur exactly once on both sides as anchors.
  for (let n = size; n >= 1; n--) {
    const key = (arr, i) => arr.slice(i, i + n).join(' ')
    const inT = new Map()
    for (let j = t0; j + n <= t1; j++) { const k = key(t, j); inT.set(k, inT.has(k) ? -1 : j) }
    const seen = new Map()
    for (let i = c0; i + n <= c1; i++) { const k = key(c, i); seen.set(k, seen.has(k) ? -1 : i) }
    const pairs = []
    for (const [k, i] of seen) { const j = inT.get(k); if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]) }
    if (!pairs.length) continue
    pairs.sort((a, b) => a[0] - b[0])
    let ci = c0, tj = t0
    for (const [i, j] of increasing(pairs)) {
      if (i < ci || j < tj) continue // overlaps the anchor before it
      align(c, t, ci, i, tj, j, out, n) // the gap before this anchor
      for (let k = 0; k < n; k++) out[i + k] = j + k
      ci = i + n
      tj = j + n
    }
    align(c, t, ci, c1, tj, t1, out, n) // the gap after the last anchor
    return
  }
  // no common run at all: this part was rewritten, leave it unmatched
}

/**
 * For each word of `conv` (strings), the index of the transcript word (`trans`, strings) it came from, or -1.
 * Words are compared without capitals or punctuation, and the order is never broken.
 */
export function alignWords(conv, trans) {
  const cIdx = [], tIdx = []
  const c = [], t = []
  conv.forEach((w, i) => { const n = norm(w); if (n) { c.push(n); cIdx.push(i) } })
  trans.forEach((w, i) => { const n = norm(w); if (n) { t.push(n); tIdx.push(i) } })
  const compact = new Array(c.length).fill(-1)
  align(c, t, 0, c.length, 0, t.length, compact, 3)
  const out = new Array(conv.length).fill(-1)
  compact.forEach((j, i) => { if (j >= 0) out[cIdx[i]] = tIdx[j] })
  return out
}

/**
 * Time of each conversation word, from the timed transcript words ({word, time}).
 * Returns { times, matched }: times never go backwards, and a word that found no match takes the time of the
 * last one that did. matched is the share (0 to 1) of conversation words that were found in the transcript.
 */
export function conversationTimes(convWords, transWords) {
  const timed = transWords.filter((w) => typeof w.time === 'number')
  const map = alignWords(convWords, timed.map((w) => w.word))
  const real = convWords.filter((w) => norm(w)).length
  let found = 0
  let last = null
  const times = map.map((j) => {
    if (j >= 0) { found++; last = last == null ? timed[j].time : Math.max(last, timed[j].time) }
    return last
  })
  const first = times.find((x) => x != null) // words before the first match start with it
  return { times: times.map((x) => x ?? first ?? null), matched: real ? found / real : 0 }
}
