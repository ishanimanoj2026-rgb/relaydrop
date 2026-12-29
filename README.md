# RelayDrop — Resumable Temporary File Sharing

RelayDrop is a full-stack web application for transferring files (up to **500 MB**) across devices using **temporary, revocable sharing codes**. It is engineered around an S3-style **multipart chunked upload protocol** with resumability, idempotency, SHA-256 integrity verification, byte-range streaming downloads, and strict access controls.

Built with **zero external runtime dependencies** using **Node.js 24 built-ins** (`node:http`, `node:sqlite`, `node:crypto`, `node:stream`, `node:fs`, `node:test`) and a CSP-strict modern web frontend (ES modules, HTML5, CSS3).

---

## Features

- **Account & session authentication** for senders (`scrypt` salted password hashing + SHA-256-hashed server sessions in `HttpOnly; SameSite=Lax` cookies).
- **Multipart chunked uploads (up to 500 MB)** in 5 MB chunks (configurable) with **constant server RAM** via streaming writes and assembly.
- **Resumable & fault-tolerant transfers**:
  - Persists active upload metadata locally (`localStorage`) so browser refreshes recover seamlessly.
  - Queries the server for already-verified parts and uploads **only missing/failed chunks**.
  - Bounded parallel uploads (1–4 concurrent chunks) with **exponential backoff + jitter** retries.
  - Automatic pause/recovery hints when the browser goes offline/online, plus Pause / Resume / Cancel controls.
  - Monotonic high-water progress bar (never jumps backward during chunk retries) with live transfer speed, ETA, and per-chunk status grid.
- **End-to-end integrity**: Per-chunk SHA-256 verification on upload (`X-Chunk-SHA256`) and full-file streaming SHA-256 verification on assembly (`X-Content-SHA256` & `ETag` on download).
- **Temporary & revocable sharing codes**:
  - Unambiguous 8-character CSPRNG codes (`XXXX-XXXX`, ~40 bits of entropy, excluding `0/O/1/I`).
  - Configurable expiry (`1h` to `7d`, max `30d`), optional `maxDownloads`, instant **Revoke**, **Rotate Code**, and **Extend +24h**.
  - Public recipients can retrieve files via code or direct link (`/r/XXXX-XXXX`) with no account required.
- **Resumable downloads**: `Accept-Ranges: bytes` / `206 Partial Content` support; resumed range requests starting past byte `0` do not double-count against `maxDownloads`.
- **Transfer history & audit log**: Per-user summary stats, share statuses (`active`, `revoked`, `expired`, `limit_reached`, `pending`, `aborted`), and expandable event log.
- **Automatic cleanup sweeper**: Reclaims expired sessions, stale incomplete multipart uploads, orphaned staging directories, and expired file objects past a 1-hour grace window.

---

## Quick Start

### Prerequisites
- **Node.js >= 24.0.0** (uses built-in `node:sqlite`)

### Run locally
```bash
git clone https://github.com/ishanimanoj2026-rgb/relaydrop.git
cd relaydrop
npm start
```
Open **http://127.0.0.1:3000**

For development with auto-restart:
```bash
npm run dev
```

### Run tests
```bash
npm test
```
Runs both unit tests (`test/unit.test.js`) and end-to-end API integration tests (`test/api.test.js`).

### Configuration
All settings have safe defaults and can be overridden via environment variables (see [`.env.example`](.env.example)):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `127.0.0.1` | Bind address |
| `DATA_DIR` | `./data` | Root directory for SQLite DB, staging chunks, and finalized objects |
| `MAX_FILE_SIZE_BYTES` | `524288000` | Max upload size (500 MB) |
| `DEFAULT_CHUNK_SIZE_BYTES` | `5242880` | Default chunk size (5 MB) |
| `SESSION_TTL_HOURS` | `168` | Session lifetime (7 days) |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS/TLS in production |
| `INCOMPLETE_UPLOAD_TTL_HOURS` | `24` | Age before incomplete uploads are swept |
| `SWEEP_INTERVAL_MS` | `600000` | Cleanup interval (10 minutes) |
| `RATE_LIMIT_AUTH_MAX` | `20` | Auth requests per IP per window |
| `RATE_LIMIT_SHARE_MAX` | `60` | Public share lookups/downloads per IP per window |
| `TRUST_PROXY` | `false` | Set `true` behind a trusted reverse proxy to read `X-Forwarded-For` |

---

## Architecture

```text
Browser (ES Modules, no build step)
  ├── File.slice() -> 5 MB chunks -> Web Crypto SHA-256
  ├── ResumableUploader (bounded concurrency, backoff + jitter, localStorage)
  └── XMLHttpRequest upload progress + Fetch API
                │
                ▼
Node.js HTTP Server (src/server.js)
  ├── Security headers (CSP, nosniff, DENY, no-referrer)
  ├── Same-Origin / Sec-Fetch-Site CSRF guard + Sliding-window Rate Limiter
  ├── REST Router (src/routes/api.js)
  └── Service Layer (auth, upload, share, sweeper)
        ├── SQLite (WAL mode, FK constraints, transactions)  [src/db.js]
        └── StorageAdapter -> LocalChunkStorage              [src/storage/]
              ├── data/staging/<uploadId>/part-<n>  (atomic temp write + rename)
              └── data/objects/<uuid>               (immutable assembled file)
```

### Multipart Upload Lifecycle (modeled on Amazon S3 Multipart Upload)

1. **`POST /api/uploads`** *(CreateMultipartUpload)* — Validates size/chunk rules, supports optional `idempotencyKey` (unique per user) to return an existing session safely on repeated init requests.
2. **`GET /api/uploads/:id`** *(ListParts)* — Returns uploaded part numbers, sizes, and SHA-256 digests so interrupted clients skip finished work.
3. **`PUT /api/uploads/:id/parts/:partNumber`** *(UploadPart)* — Streams raw chunk bytes to a temp file, enforces exact expected part size, verifies `X-Chunk-SHA256`, atomically renames into place, and upserts `(upload_id, part_number)`.
4. **`POST /api/uploads/:id/complete`** *(CompleteMultipartUpload)* — Acquires per-upload lock + atomic DB status transition (`pending -> assembling`), validates every part exists and passes size/SHA-256 re-verification while streaming into the final object, computes whole-file SHA-256, marks `completed`, and generates a unique sharing code in a single transaction. Calling `complete` again returns the existing result idempotently.
5. **`DELETE /api/uploads/:id`** *(AbortMultipartUpload)* — Marks the upload `aborted` and removes its staging directory.

---

## API Overview

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/health` | Public | Health check |
| `GET` | `/api/config` | Public | Client limits & defaults |
| `POST` | `/api/auth/register` | Public (RL) | Create account & session cookie |
| `POST` | `/api/auth/login` | Public (RL) | Sign in & session cookie |
| `POST` | `/api/auth/logout` | Public | Revoke session & clear cookie |
| `GET` | `/api/auth/me` | Public | Current user or `null` |
| `POST` | `/api/uploads` | User | Initialize (or resume via `idempotencyKey`) multipart upload |
| `GET` | `/api/uploads/:id` | Owner | Fetch upload status & uploaded parts manifest |
| `PUT` | `/api/uploads/:id/parts/:partNumber` | Owner | Upload single chunk with optional `X-Chunk-SHA256` |
| `POST` | `/api/uploads/:id/complete` | Owner | Assemble, verify, and mint sharing code (idempotent) |
| `DELETE` | `/api/uploads/:id` | Owner | Abort incomplete upload and delete staged chunks |
| `POST` | `/api/uploads/:id/rotate-code` | Owner | Revoke current active code and issue a new one |
| `GET` | `/api/history` | User | List uploads, shares, download counts, and event logs |
| `POST` | `/api/shares/:id/revoke` | Owner | Immediately revoke access to a share |
| `PATCH` | `/api/shares/:id` | Owner | Extend expiry or update/remove `maxDownloads` |
| `GET` | `/api/shares/:code/meta` | Public (RL) | Inspect metadata for an active sharing code |
| `GET` | `/api/shares/:code/download` | Public (RL) | Stream file download (supports `Range: bytes=...`) |

*(RL = rate limited per client IP)*

---

## Technical Decisions & Trade-offs

| Decision | Why | Trade-off / Production Upgrade |
|---|---|---|
| **Local chunked storage behind `StorageAdapter`** | Zero-infra setup (`npm start` works immediately with no Docker or AWS keys) while faithfully mirroring S3 Multipart Upload semantics and streaming constant RAM. | Single-node disk storage. For horizontal scaling, implement an `S3MultipartStorage` adapter (S3 / MinIO / R2) with presigned `UploadPart` URLs so 500 MB traffic bypasses the API server entirely. |
| **SQLite (`node:sqlite`, WAL mode)** | Zero native compilation, strong ACID transactions (`BEGIN IMMEDIATE`), `UNIQUE` constraints, and foreign-key cascades out of the box on Node 24. | Single-writer bottleneck across multiple servers. Swap for PostgreSQL when running multiple API replicas. |
| **Per-chunk SHA-256 on client + full-file streaming SHA-256 on server** | Hashing a whole 500 MB file in browser RAM via `arrayBuffer()` risks tab crashes on low-memory devices; hashing 5 MB chunks keeps browser RAM bounded while guaranteeing bit-for-bit integrity end-to-end. | Doesn't detect corruption before upload begins, though it catches every bit flip in transit and on disk during assembly. |
| **Server-side opaque session tokens (SHA-256 hashed at rest)** | Allows instant revocation (logout, stolen-cookie cleanup) and avoids leaking user data if the DB is ever exposed. `HttpOnly; SameSite=Lax` + Origin check protects against XSS exfiltration and CSRF. | Requires a DB lookup per authenticated request (negligible in SQLite; Redis cache at scale). |
| **In-memory sliding-window rate limiter** | Zero external dependencies and effectively mitigates sharing-code brute-forcing and credential stuffing on a single node. | Not shared across multiple processes. Replace with Redis sorted sets or an API gateway rate limiter in multi-instance deployments. |
| **Zero-dependency ES module frontend** | Instant load, zero build pipeline, strict CSP (`script-src 'self'`), and DOM creation exclusively via `textContent` (no `innerHTML`). | Less convenient for massive multi-developer UIs than React/TypeScript, though clean and modular for this scope. |

---

## Identified Edge Cases & Mitigations

1. **Network drop or browser refresh mid-upload** — Client persists the upload session + file fingerprint (`name + size + lastModified`) in `localStorage`. On reload, the UI queries `GET /api/uploads/:id` and resumes strictly from missing chunks.
2. **Repeated `POST /uploads` requests** — Unique partial index `(owner_id, idempotency_key)` ensures retries return the existing session instead of creating duplicates; mismatched file metadata with the same key returns `409 IDEMPOTENCY_CONFLICT`.
3. **Concurrent / repeated `POST /complete` requests** — Guarded by both an in-memory per-upload promise lock and atomic SQL transition (`WHERE status = 'pending'`). Duplicate calls return `200` with `idempotentReplay: true` and the exact same share code.
4. **Out-of-order or duplicate chunk uploads** — Parts are keyed by `(upload_id, part_number)` and written via atomic temp-file-then-rename. Uploading a part twice safely replaces it without corrupting assembly.
5. **Corrupt or tampered chunk** — SHA-256 mismatch returns `422 CHECKSUM_MISMATCH` without committing the part row, so only that single chunk is retried.
6. **Size-limit spoofing (exceeding 500 MB)** — Server validates both declared `totalSize` at init *and* exact expected byte length of every streamed part, aborting immediately if a chunk overflows.
7. **Incomplete assembly after missing part** — `POST /complete` returns `400 MISSING_PARTS` listing exact missing part numbers so clients can repair without restarting.
8. **Client disconnect during download** — Download listener binds to `res.on('close')` (when `!res.writableEnded`) to destroy the file read stream promptly and avoid leaking file descriptors.
9. **Resumed `Range` downloads vs. `maxDownloads`** — Only requests starting at byte `0` atomically increment `download_count` (conditional SQL `UPDATE`), preventing resumed downloads from burning quota and preventing race-condition over-downloads.
10. **Simultaneous revoke during lookup/download** — Revocation sets `revoked_at` immediately; all subsequent metadata and download requests return `410 SHARE_REVOKED`. *(Note: an already-streaming HTTP response is allowed to finish rather than severing mid-packet; enforcing hard mid-stream cutoff would require tracking active sockets per share ID.)*
11. **Abandoned uploads & expired files** — Background sweeper deletes expired sessions, aborts stale `pending` uploads (removing staging directories), deletes orphaned staging folders, and removes finalized object files past a 1-hour grace window.
12. **Unauthorized access / IDOR** — Every upload and share mutation checks `owner_id === req.user.id`, returning `403 FORBIDDEN`.
13. **Malicious filenames & XSS** — Objects are stored solely under server-generated UUIDs. Original filenames are sanitized and served exclusively via `Content-Disposition: attachment` with `X-Content-Type-Options: nosniff`.
14. **Sharing-code collisions & brute force** — CSPRNG generation retries up to 12 times on DB `UNIQUE` collision, and public share endpoints are rate-limited per IP (`429` + `Retry-After`).
15. **Empty (0-byte) files** — Rejected upfront with `400 INVALID_SIZE` to avoid ambiguous zero-chunk state.

---

## Known Limitations & Future Improvements

- **Single-node deployment**: SQLite + local disk + in-memory rate limits/completion locks assume one process. Scaling horizontally would move metadata to PostgreSQL, blobs to S3/MinIO (with presigned multipart URLs), and locks/rate limits to Redis.
- **Browser file re-selection on refresh**: Due to browser security sandboxing, a web page cannot keep a persistent handle to a local file across full page reloads; users re-select the matching file and Resume skips all already-uploaded parts.
- **No end-to-end encryption at rest**: Files are integrity-verified via SHA-256 and served over TLS in production, but the server stores plaintext bytes. Adding optional client-side AES-GCM encryption (key in URL fragment `#key=...`) is a clean follow-up.
- **Optional malware scanning / MIME sniffing**: Not included; mitigated for browsers via `attachment` + `nosniff`.
