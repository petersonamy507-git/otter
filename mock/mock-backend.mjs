// Fake backend for trying the UI without the real FastAPI server.
//   npm run mock                 -> http://127.0.0.1:8000, login off
//   API_PASSWORD=secret npm run mock   -> login on (username admin)
//   PORT=8080 npm run mock
import http from 'node:http'
import { createMock } from './mock-core.mjs'

const PORT = Number(process.env.PORT || 8000)
const password = process.env.API_PASSWORD || ''
const mock = createMock({ password, speed: Number(process.env.SPEED || 1), idleMs: Number(process.env.IDLE_MS || 4000), autoStart: process.env.AUTOSTART === '1' })

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'Content-Disposition',
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

function parseUpload(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '')
  if (!m) return null
  const boundary = Buffer.from('--' + (m[1] || m[2]))
  const start = buf.indexOf(boundary)
  const headEnd = buf.indexOf('\r\n\r\n', start)
  if (start < 0 || headEnd < 0) return null
  const head = buf.slice(start, headEnd).toString('latin1')
  const fn = /name="file"; filename="([^"]*)"/.exec(head)
  if (!fn) return null
  const end = buf.indexOf(boundary, headEnd)
  const size = Math.max(0, (end < 0 ? buf.length : end - 2) - (headEnd + 4))
  return { filename: Buffer.from(fn[1], 'latin1').toString('utf8'), size }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end() }
  let json
  let upload
  let rawSize = 0
  if (req.method === 'PUT') rawSize = (await readBody(req)).length
  if (req.method === 'POST') {
    const buf = await readBody(req)
    const ct = req.headers['content-type'] || ''
    if (ct.includes('application/json')) { try { json = JSON.parse(buf.toString('utf8')) } catch { json = null } }
    else if (ct.includes('multipart/form-data') && url.pathname === '/api/files') upload = parseUpload(buf, ct)
  }
  const out = await mock.handle({ method: req.method, path: url.pathname.replace(/%2F/gi, '%2F'), auth: req.headers.authorization, query: Object.fromEntries(url.searchParams), json, upload, rawSize })
  if (out.binary) {
    const all = Buffer.from(out.binary)
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
    const base = { ...CORS, 'Content-Type': out.contentType, 'Accept-Ranges': 'bytes', 'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length' }
    if (!range) { res.writeHead(200, { ...base, 'Content-Length': all.length }); return res.end(all) }
    const start = range[1] === '' ? Math.max(0, all.length - Number(range[2])) : Number(range[1])
    const end = range[1] === '' || range[2] === '' ? all.length - 1 : Math.min(Number(range[2]), all.length - 1)
    if (start > end || start >= all.length) { res.writeHead(416, { ...base, 'Content-Range': `bytes */${all.length}` }); return res.end() }
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${all.length}`, 'Content-Length': end - start + 1 })
    return res.end(all.subarray(start, end + 1))
  }
  if (out.text != null) { res.writeHead(out.status, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8', ...out.headers }); return res.end(out.text) }
  res.writeHead(out.status, { ...CORS, 'Content-Type': 'application/json' })
  res.end(JSON.stringify(out.body))
}).listen(PORT, '127.0.0.1', () => console.log(`Mock backend on http://127.0.0.1:${PORT} (login ${password ? 'ON, admin / ' + password : 'off'})`))
