# Otter Console

A Vite (vanilla JS) frontend for the Audio Transcription API. It covers all 19 endpoints. The current reference (endpoints, types, polling rules, screens) is [`docs/api_reference.md`](docs/api_reference.md); `docs/handover_api.md` is the older 5-endpoint version.

## Run it

```bash
npm install
cp .env.example .env      # optional: only if your backend isn't on http://127.0.0.1:8000
npm run dev               # http://localhost:5173
```

The base URL comes from `VITE_API_BASE_URL`. To avoid CORS problems in development, leave it empty and use the Vite proxy: `BACKEND_URL=http://127.0.0.1:8000 npm run dev` (see `vite.config.js`). It can also be changed per browser on the Settings page (some setups use port 8080).

### No backend handy?

```bash
npm run mock        # fake backend on :8000, login off
npm run mock:auth   # same, login on (admin / demo)
```

The mock keeps state in memory and simulates every stage, uploads, retry, transcripts (including older ones with missing fields) and downloads.

## API coverage

| Endpoint | Where it is used |
|---|---|
| `GET /api/health` | On load and when reconnecting. `auth_required` decides whether the login screen appears |
| `POST /api/login` | Login screen. The token is kept in sessionStorage (it ends with the tab) until it expires |
| `GET /api/overview` | **The only poll.** Status, files and new log lines (`log_since` + `log_epoch`) in one request, one at a time: every 2 s while running, 5 s otherwise or while uploading, doubled (up to 15 s) after a slow answer, nothing while the tab is hidden. "Backend not reachable" shows after 3 failed polls in a row. Older servers without it fall back to the three calls below |
| `GET /api/files` | Older servers only (see overview), and one-off refreshes |
| `POST /api/files` | Upload (drop zone or picker, one file per request, with progress). Name and type are checked first |
| `POST /api/uploads`, `PUT /api/uploads/{id}?offset=N`, `GET /api/uploads/{id}`, `POST /api/uploads/{id}/complete`, `DELETE /api/uploads/{id}` | Chunked upload, used for every upload (needed behind a dev tunnel or proxy). Each piece is retried and resumes from the server's `received` count; a failed upload is cancelled. Servers without these routes fall back to `POST /api/files` |
| `POST /api/files/{name}/retry` | Retry button on failed files |
| `POST /api/files/{name}/process?now=true` | **Process now** button on queued and failed rows (asks first if another file is running; spinner until `status.current_file` is that file). `now=false` ("up next") is in the API client but has no button |
| `DELETE /api/files/{name}` | **Delete** button on every row, after a confirm. Removes audio and transcript |
| `POST /api/start` / `POST /api/stop` | Home. `ok` is always checked; buttons are disabled while a request runs; stop has a 30 s timeout and polling continues until `running` is `false` |
| `GET /api/status` | Older servers only (see overview). Drives the stage tracker, current file and chunk progress. `paused: true` shows the **Stopped** banner (uploads wait for Start); `notice` is shown as a banner |
| `GET /api/log` | Older servers only. The activity log comes from `/api/overview` |
| `GET /api/transcripts/{name}` | Transcript viewer with Transcript, Conversation, Summary and Keywords tabs. The **Play** tab plays the recording and shows each word as it is spoken (click a word to jump to it). The audio streams from `GET /api/files/{name}/audio` when the file's `has_audio` is true (Range requests, so seeking is instant; when login is on, the token goes in `?access_token=`). Files without server audio (older ones) let you pick the file from your computer instead. The audio is never sent to the server |
| `GET /api/files/{name}/audio` | Transcript viewer, Play tab: `<audio>` source |
| `GET /api/transcripts/{name}/download` | Downloaded with `fetch` so the token is sent |

Notes:
- Any `401` deletes the token and shows the login screen.
- Everything from the server is rendered as text (never HTML). Missing summaries, conversations and keywords show friendly empty states. `422` error details (arrays) are shown as readable text.
- The processor keeps running after it finishes and takes any file that is uploaded or retried. By default this page stops it once every queued file is done (Settings → Processing, on by default, per browser), so nothing starts again until someone presses Start.
- Polling pauses while the tab is hidden and resumes, with an immediate refresh, when it is visible again.
- Requests time out after 20 s or more, and the app shows offline only after 3 failed checks in a row. When that happens, controls are disabled and a banner appears while it retries every 5 s.

## Build

```bash
npm run build   # outputs to dist/
```

Keep the API on a private network: with login off it has no protection.


## Slow or lossy connections

- Timeouts: polls 15 s, upload pieces 30 s, start/stop/process/delete 90 s. A timeout on delete, process, start or stop is not reported as a failure: the page polls once and shows what the server really did.
- Uploads send one piece at a time (size from the server), retry each piece up to 20 times with 1, 2, 4 … 10 s waits, continue from the server's `received` count, restart the whole upload if the server lost it (404), and can be cancelled. An unfinished upload is remembered for the tab: pick the same file again after a reload to continue.
- Queued files say what they wait for (paused, loading the AI models, waiting in line).
- Avoid testing uploads through a `*.devtunnels.ms` tunnel: it is slow, refuses requests of about 30 MB and drops about 1 request in 3. Use `http://localhost:8080` or the server's LAN address.
