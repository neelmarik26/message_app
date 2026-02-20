# Pulse Chat (Ephemeral Mode)

Realtime messaging website built with:

- `Express` for static hosting.
- `ws` for WebSocket transport.
- JSON persistence only for users/tokens.
- Subprotocol: `rtmsg.v1.json`.

## Features

- Account auth: register/login/logout with bearer tokens.
- Messages are live-only (ephemeral) and not stored server-side.
- One-time file links (single download or automatic expiry).
- Ordered live delivery with room-level sequence numbers.
- Session resume for active reconnects (no history replay).
- Presence updates and typing indicators.
- Heartbeat/ping handling and stale socket termination.
- Security hardening: CSP, anti-framing headers, auth/upload rate limiting, strict upload validation.
- Privacy UX: tab-hide privacy shield and anti-copy actions on timeline.

## Quick Start

1. Install dependencies:

```bash
npm install
```

2. Start server:

```bash
npm start
```

3. Open:

`http://localhost:3000`

## Auth

- Username rules: `3-24` chars, `[a-zA-Z0-9_-]`.
- Password rules: `8-72` chars.
- Token auth is required for WebSocket `hello` and file uploads.
- Auth token lifetime: `12 hours`.

## File Sharing

- Upload endpoint: `POST /api/files` (`multipart/form-data`).
- Required fields:
  - `Authorization: Bearer <token>`
  - `file` (single file)
  - `room` (string)
- Max file size: `8MB`.
- File links are returned as one-time URLs and expire in `5 minutes`.

## Protocol Notes

Client to server message types:

- `hello` `{ token, room, sessionId? }`
- `message` `{ body, clientMsgId? }`
- `typing` `{ state }`
- `ack` `{ seq }`

Server to client message types:

- `server_ready`
- `welcome`
- `presence_snapshot`
- `presence`
- `message`
- `file`
- `message_ack`
- `typing`
- `error`

## Screenshot Note

Browsers cannot guarantee full screenshot prevention. This app enables best-effort privacy controls in the UI, but OS-level capture can still occur.
