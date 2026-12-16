# Audio endpoint (now provided by the backend)

This file used to describe the backend route that was missing. The backend now has it, so nothing needs to be added.

See `api_reference.md`, section 11a (endpoint 12): `GET /api/files/{name}/audio`, with Range support, and `?access_token=` for `<audio>` tags when login is on.

The frontend plays from that URL when a file's `has_audio` is `true`. Files with `has_audio: false` (older transcripts whose audio was deleted) fall back to choosing the file from your computer.
