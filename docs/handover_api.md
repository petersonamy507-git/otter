# Audio Transcription API: Frontend Handover

This document describes the backend API you need to build the frontend.

The backend (FastAPI) controls an audio processing script. The frontend can **start** it, **stop** it, check its **status** and show its **log output**.

---

## 1. General Information

| Item | Value |
|---|---|
| Base URL (local) | `http://127.0.0.1:8000` |
| Base URL (another machine on the network) | `http://<backend-machine-IP>:8000` |
| Authentication | None. No token, API key or cookie |
| Response format | JSON |
| Request body | **None of the endpoints take a body** |
| Path or query parameters | None |
| CORS | All origins, methods and headers are allowed |
| Real-time updates | No WebSocket or SSE. Use polling |

> **Port:** `8000` is the default. The port depends on how the backend is started, and some local setups use `8080`. Confirm it with the backend owner and keep the base URL configurable (for example, in an environment variable).

**Run the backend:**

```bash
uvicorn backend:app --host 0.0.0.0 --port 8000
```

**Interactive docs** (while the backend is running):

- Swagger UI: `http://127.0.0.1:8000/docs`
- OpenAPI schema: `http://127.0.0.1:8000/openapi.json`

---

## 2. Endpoint Summary

| # | Method | Endpoint | Purpose |
|---|---|---|---|
| 1 | `GET` | `/api/health` | Check that the backend is reachable |
| 2 | `POST` | `/api/start` | Start audio processing |
| 3 | `POST` | `/api/stop` | Stop audio processing |
| 4 | `GET` | `/api/status` | Check whether processing is running |
| 5 | `GET` | `/api/log` | Get the log output |

---

## 3. Endpoints

### 3.1 Health Check

`GET /api/health`

**Request payload:** none

**Response `200 OK`:**

```json
{
  "status": "ok"
}
```

| Field | Type | Description |
|---|---|---|
| `status` | string | `"ok"` when the API server is up |

This only confirms that the API server is up. It does not tell you whether processing is running. Use `/api/status` for that.

---

### 3.2 Start Processing

`POST /api/start`

**Request payload:** none

**Response `200 OK`: started**

```json
{
  "ok": true,
  "message": "Started"
}
```

**Response `200 OK`: already running**

```json
{
  "ok": true,
  "message": "Already running"
}
```

**Response `200 OK`: script missing**

```json
{
  "ok": false,
  "message": "main5.py not found"
}
```

**Response `200 OK`: any other startup failure**

```json
{
  "ok": false,
  "message": "<error details>"
}
```

| Field | Type | Description |
|---|---|---|
| `ok` | boolean | `true` if processing was started or is already running |
| `message` | string | Result or error text |

**Important:**

- A failure still returns HTTP `200`. **Always check `ok`**, not only the HTTP status.
- Starting a new run **clears the previous log**. An "Already running" response does not clear it.
- `"Started"` means the process was launched, not that it is ready. Loading the AI models takes some time. If the script crashes while loading, `running` changes to `false` and the error appears in the log.
- **Disable the Start button while the request is in progress.** The backend does not fully protect against two Start requests arriving at the same moment.

---

### 3.3 Stop Processing

`POST /api/stop`

**Request payload:** none

**Response `200 OK`:**

```json
{
  "ok": true,
  "message": "Stop requested"
}
```

| Field | Type | Description |
|---|---|---|
| `ok` | boolean | Always `true` |
| `message` | string | Always `"Stop requested"` |

**Important:**

- The response is the same even if nothing was running.
- The request can take **10 seconds or more** in the worst case. Use a client timeout of at least 15 seconds for this call.
- `/api/status` may report `running: true` for a short time afterwards. After Stop, keep polling until it returns `running: false`, then enable the Start button again.
- Stopping does not clear the log. You can still read it until the next run starts.
- A file that is stopped partway through gets no transcript. It stays in the queue for the next run.

---

### 3.4 Processing Status

`GET /api/status`

**Request payload:** none

**Response `200 OK`:**

```json
{
  "running": true,
  "log_line_count": 42
}
```

| Field | Type | Description |
|---|---|---|
| `running` | boolean | `true` while the processing script is running |
| `log_line_count` | integer | Number of lines in the log |

**Important:** the script runs **continuously**. When no files are left, it waits and checks for new ones every 10 seconds. `running` stays `true` until the user clicks Stop or the script crashes. There is **no "completed" status**, so don't wait for `running: false` to show that the work is done.

---

### 3.5 Get Log

`GET /api/log`

**Request payload:** none

**Response `200 OK`:**

```json
{
  "text": "Loading.....\nLoading AI Model...\nAI Model loaded successfully!",
  "line_count": 3
}
```

**Response `200 OK`: no run since the backend started**

```json
{
  "text": "",
  "line_count": 0
}
```

| Field | Type | Description |
|---|---|---|
| `text` | string | The **full** log. Lines are separated by `\n` |
| `line_count` | integer | Number of lines, including blank lines |

**Important:**

- Every call returns the **whole log**, not only the new lines. **Replace** the displayed text instead of appending to it.
- There is no pagination. The log keeps growing during a long run, including the repeated "waiting for files" messages. To reduce traffic, request the log only when `log_line_count` has changed. Reset your saved count when a new run starts.
- The log is held in memory and is lost when the backend restarts.
- Show it as plain text with line breaks preserved (`white-space: pre-wrap`). Do not insert it as raw HTML.

---

## 4. Log Content

The log is the plain console output of the processing script. It can also contain library warnings and Python error traces.

**Shortened example.** The values are illustrative:

```text
Loading.....
Loading AI Model...
AI Model loaded successfully!
Loading Backend.......
Loading Completed....!

[  Checking DocFiles  ] Scanning for already processed files...
[  Already Processed  ] Found 12 file(s) already processed in DocFiles folder.

================================================================================
Processing: audio25.mp3
================================================================================

[  Audio Info  ]
Duration: 142.35 seconds
Sample rate: 16000 Hz
Number of chunks: 6

[  Transcription  ] Transcribing 6 chunk(s)...
Transcribing chunk 1/6...
Transcribing chunk 2/6...
...
[  Alignment  ] Aligning transcription with Audio ...
[  Alignment  ] Successfully aligned 320 words with timestamps.

[  Full Transcription  ]
Hello (0.1 sec) thank (0.5 sec) you (0.7 sec) for (0.9 sec) calling (1.1 sec) ...
[  Word Count  ]: 960 words
[  500-word Chunks  ]: 2 chunks created
Processing chunk 1/2 with OpenAI...
Processing chunk 2/2 with OpenAI...

[  Unified Conversation  ] - Generated
[  FINAL SUMMARY  ] - Generated
[  Keyword Counts  ] - Completed

================================================================================
Completed processing: audio25.mp3
================================================================================

Output saved to: D:\Audio-2\DocFiles\audio25.txt
```

If you want to show progress in the UI, you can match these lines. Note the **two spaces** inside the square brackets.

| Log text | Meaning |
|---|---|
| `Loading Completed....!` | The alignment model has loaded |
| `Processing: <file>` | A file has started processing |
| `Transcribing chunk X/Y...` | Transcription progress |
| `Processing chunk X/Y with OpenAI...` | AI formatting progress (not shown if no chunks exist) |
| `Completed processing: <file>` | The file was processed |
| `Error processing <file>: ...` | The file failed. `Output saved to:` can still appear afterwards, so don't treat that line as success |
| `[  Error  ] ...` | An error while handling a file |
| `[  Status  ] Waiting for new files to arrive...` | Idle. Other idle messages also start with `[  Status  ]` |

These lines are not a formal API and can change if the script changes. Use them only for display features, and always keep the raw log available.

---

## 5. HTTP Errors

Processing errors are reported through `ok: false` (Start only) or in the log. You may also get these standard errors:

| Status | When | Body |
|---|---|---|
| `404` | Wrong URL | `{"detail": "Not Found"}` |
| `405` | Wrong HTTP method | `{"detail": "Method Not Allowed"}` |
| `500` | Unexpected server error | Plain text, not JSON |

Also handle network errors and timeouts, such as when the backend is not running.

---

## 6. Recommended Frontend Flow

1. **On page load:** call `/api/health`, then `/api/status` and `/api/log`. If `running` is `true`, begin polling. Processing may already be running, for example after a page refresh.
2. **On Start:** disable the button and call `/api/start`. If `ok` is `true`, begin polling. Otherwise, show `message`.
3. **While running:** call `/api/status` and `/api/log` about every **1.5 seconds**. Don't send a new poll until the previous one has finished.
4. **On Stop:** disable the button and call `/api/stop`. Keep polling until `running` is `false`.
5. **When `running` becomes `false`:** fetch the log one last time, then stop polling. If the user did not click Stop, tell them that processing ended unexpectedly.
6. **If the backend is unreachable:** show a "Backend not connected" message, disable the controls and retry the health check periodically.

The backend runs **one shared process**. All users see the same status and log, and any user can start or stop it.

---

## 7. TypeScript Types and Client

```ts
export interface HealthResponse {
  status: string
}

export interface ActionResponse {
  ok: boolean
  message: string
}

export interface StatusResponse {
  running: boolean
  log_line_count: number
}

export interface LogResponse {
  text: string
  line_count: number
}

const BASE_URL = 'http://127.0.0.1:8000' // move this to an environment variable

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  timeoutMs = 10000,
): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`Request failed (${res.status})`)
  return res.json() as Promise<T>
}

export const api = {
  health: () => request<HealthResponse>('GET', '/api/health'),
  start: () => request<ActionResponse>('POST', '/api/start'),
  stop: () => request<ActionResponse>('POST', '/api/stop', 15000),
  status: () => request<StatusResponse>('GET', '/api/status'),
  log: () => request<LogResponse>('GET', '/api/log'),
}
```

---

## 8. cURL Examples

```bash
curl http://127.0.0.1:8000/api/health
curl -X POST http://127.0.0.1:8000/api/start
curl http://127.0.0.1:8000/api/status
curl http://127.0.0.1:8000/api/log
curl -X POST http://127.0.0.1:8000/api/stop
```

---

## 9. Not Available in the Current API

Don't design screens that depend on these. If you need any of them, ask the backend owner to add an endpoint.

- Uploading audio files. Files are added to the `voices` folder on the server, outside this API.
- Listing queued or processed files.
- Getting or downloading transcripts. They are saved as `.txt` files in the `DocFiles` folder on the server.
- Getting summaries, conversations or keyword counts. The saved transcript files contain these when they are generated. The log shows only progress messages and a preview of up to 200 characters of each transcription.
- Structured progress data, such as a percentage or the current file name.
- Login or user roles.

**Security note:** the API has no authentication. Anyone who can reach it can start or stop processing and read the log, which includes parts of the transcriptions. Don't expose it to the public internet in its current form.
