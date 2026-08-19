# Share.Me

A minimal, self-hosted file sharing application. No accounts, no emails, no fuss.

Upload a file, get a shareable link. That's it.

## Quick Start

Both services are distributed as GitHub Container Registry images built by CI
(`ghcr.io/puv/share.me` and `ghcr.io/puv/share.me-upload-server`). They run from
two separate compose files:

```bash
# 1. Upload server + HTTPS reverse proxy (Caddy / Let's Encrypt)
docker compose -f docker-compose.uploads.yml up -d

# 2. Primary app (backend + frontend)
docker compose up -d
```

| Compose file                 | Container       | Ports               | Purpose                                                      |
| ---------------------------- | --------------- | ------------------- | ------------------------------------------------------------ |
| `docker-compose.uploads.yml` | `upload-server` | (via Caddy, `:443`) | High-bandwidth storage — direct uploads/downloads, encrypted |
| `docker-compose.uploads.yml` | `caddy`         | `:80` / `:443`      | TLS termination + reverse proxy for the upload server        |
| `docker-compose.yml`         | `app`           | `:3330`             | Primary backend + frontend (metadata, auth, admin, DB)       |

The app runs on `http://localhost:3330`. Browsers upload/download files directly
to/from `https://uploads.puv.pm` (the upload server), bypassing Cloudflare's
request-size limits.

> **Security:** before using in production, set a strong shared secret for the
> upload server via the `UPLOAD_SERVER_PRIVATE_KEY` environment variable in
> your `.env` file (see below). All stored files are encrypted at rest
> (AES-256-GCM) and all direct-upload/download URLs are short-lived signed
> tokens.

### Default Admin Credentials

- Username: `admin`
- Password: `changeme`

Change these via the `ADMIN_USERNAME` and `ADMIN_PASSWORD` environment variables.

## Features

- **Upload files** — Drag and drop or click to browse. Multiple files supported.
- **Direct upload to storage** — With the upload server configured, file bytes
  go straight from the browser to the upload server, so the primary backend
  only ever handles metadata.
- **Direct downloads** — Download URLs point at the upload server (high
  bandwidth); single files and ZIPs are served without touching the primary
  backend.
- **Encryption at rest** — Every file is encrypted with AES-256-GCM before it
  is written to disk on the upload server, and decrypted on the fly when served.
- **Share link** — Get a short, random URL. Optionally set a custom alias.
- **Password protection** — Optional bcrypt-hashed password required before viewing metadata.
- **Retention rules** — One download, time-based (days/weeks/months/years), or permanent.
- **QR codes** — Auto-generated QR code for each upload. Downloadable as PNG.
- **ZIP downloads** — Multi-file uploads can be downloaded as a single ZIP (streamed, never stored).
- **Admin panel** — Dashboard with stats, upload management, and settings.
- **Delete token** — Uploaders get a secure cookie to delete their own uploads.

## Architecture

| Layer         | Tech                                                   |
| ------------- | ------------------------------------------------------ |
| Frontend      | React (Vite), plain CSS, Lucide React icons            |
| Backend       | Node.js, Express                                       |
| Upload Server | Node.js, Express (separate image), AES-256-GCM at rest |
| Database      | Turso / libSQL (SQLite-compatible, local)              |
| Storage       | Local filesystem on the upload server (Docker volume)  |
| Deployment    | Docker + docker-compose                                |

```
Browser ── metadata (request/complete) ──► Primary backend ──► SQLite (DB)
   │                                             │ (signed URLs over HTTP,
   │                                             │  shared private key)
   │                                             ▼
   └── direct file upload ──────────────────► Upload Server (encrypted at rest)
   └── direct file download ◄──────────────── Upload Server (decrypted on the fly)
```

When `UPLOAD_SERVER_URL` and `UPLOAD_SERVER_PRIVATE_KEY` are not set, the app
falls back to the legacy mode where the backend receives and stores file bytes
itself.

## Environment Variables

### Primary backend (`app`)

| Variable                    | Default    | Description                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                      | `3000`     | Server port                                                                                                                                                                                                                                                                                                                                                                       |
| `ADMIN_USERNAME`            | `admin`    | Admin panel username                                                                                                                                                                                                                                                                                                                                                              |
| `ADMIN_PASSWORD`            | `changeme` | Admin panel password                                                                                                                                                                                                                                                                                                                                                              |
| `SESSION_SECRET`            | (random)   | Session encryption secret                                                                                                                                                                                                                                                                                                                                                         |
| `UPLOAD_SERVER_URL`         | —          | URL the backend uses to reach the upload server. In the default setup this is the same public URL browsers use (`UPLOAD_SERVER_PUBLIC_URL`), since uploads bypass the backend. If the backend runs in a Linux container and the URL uses `localhost`, it won't reach the host — use the host IP, `host.docker.internal`, or the service name instead. Enables the offloaded flow. |
| `UPLOAD_SERVER_PRIVATE_KEY` | —          | Shared secret used to authenticate the backend to the upload server. Must match the upload server's `UPLOAD_SERVER_PRIVATE_KEY`.                                                                                                                                                                                                                                                  |

### Upload server (`upload-server`)

| Variable                        | Default             | Description                                                                                                                                     |
| ------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                          | `8080`              | Server port                                                                                                                                     |
| `PUBLIC_URL`                    | (request host)      | Externally reachable base URL used in signed upload/download URLs. Should match the backend's `UPLOAD_SERVER_URL` in the standard bypass setup. |
| `UPLOAD_SERVER_PRIVATE_KEY`     | `insecure-dev-key`  | Shared secret (must match the backend). Also derives the encryption key if none is given.                                                       |
| `UPLOAD_SERVER_ENCRYPTION_KEY`  | (derived)           | Optional dedicated AES-256 key for encrypting files at rest.                                                                                    |
| `UPLOAD_SERVER_MAX_UPLOAD_SIZE` | `5368709120` (5 GB) | Maximum single upload size                                                                                                                      |
| `UPLOAD_SERVER_DATA_DIR`        | `/data`             | Where encrypted files + session data are stored                                                                                                 |

> Provide the shared secret once in your environment (e.g. a `.env` file used
> by docker-compose):
>
> ```bash
> UPLOAD_SERVER_PRIVATE_KEY=$(openssl rand -hex 32)
> UPLOAD_SERVER_PUBLIC_URL=https://uploads.example.com
> ```

## Project Structure

```
.
├── backend/
│   ├── src/
│   │   ├── index.js          # Express server entry
│   │   ├── db.js             # Database initialization
│   │   ├── routes/
│   │   │   ├── upload.js     # Upload, request/complete, metadata, password, ZIP, QR, delete
│   │   │   ├── download.js   # Single file download (redirects to upload server)
│   │   │   └── admin.js      # Admin dashboard, settings
│   │   ├── middleware/
│   │   │   ├── auth.js       # Admin & delete token auth
│   │   │   └── upload.js     # Multer config (legacy fallback)
│   │   └── utils/
│   │       ├── id.js         # Share ID generation
│   │       ├── validation.js # Input validation
│   │       ├── cleanup.js    # Retention cleanup job
│   │       ├── zip.js        # Streaming ZIP creation (legacy fallback)
│   │       ├── qr.js         # QR code generation
│   │       └── uploadServer.js # Upload server HTTP client
│   └── tests/
├── upload-server/            # Dedicated high-bandwidth storage server
│   ├── src/
│   │   ├── index.js          # Express entry
│   │   ├── routes.js         # Internal API + signed public upload/download/zip
│   │   ├── security.js       # Private-key auth, signed tokens, AES-256-GCM
│   │   └── store.js          # File-backed session store + encrypted storage
│   ├── tests/
│   └── Dockerfile
├── frontend/
│   ├── src/
│   │   ├── main.jsx          # React entry
│   │   ├── App.jsx           # Router setup
│   │   ├── api.js            # API client (incl. direct-to-upload-server)
│   │   ├── index.css         # All styles
│   │   ├── pages/
│   │   │   ├── UploadPage.jsx
│   │   │   ├── DownloadPage.jsx
│   │   │   ├── AdminPage.jsx
│   │   │   └── AdminLoginPage.jsx
│   │   └── components/       # (shared components)
│   └── tests/
├── e2e/
│   ├── tests/
│   │   └── full-flow.spec.js # Playwright E2E tests
│   └── playwright.config.js
├── Dockerfile
├── docker-compose.yml            # Primary app (GHCR image)
├── docker-compose.uploads.yml    # Upload server + Caddy (HTTPS)
├── caddy/
│   └── Caddyfile                 # Reverse proxy for the upload server
└── README.md
```

## API Endpoints

### Public

| Method   | Path                       | Description                                            |
| -------- | -------------------------- | ------------------------------------------------------ |
| `GET`    | `/api/config`              | Client config (is the upload server enabled?)          |
| `POST`   | `/api/upload`              | Legacy direct upload to backend (multipart)            |
| `POST`   | `/api/upload/request`      | Prepare an offloaded upload → signed upload URLs       |
| `POST`   | `/api/upload/complete`     | Finalize after files were pushed to the upload server  |
| `GET`    | `/api/upload/:id`          | Get upload metadata (with signed download URLs)        |
| `POST`   | `/api/upload/:id/password` | Verify password                                        |
| `GET`    | `/api/file/:fileId`        | Download single file (redirects to upload server)      |
| `GET`    | `/api/upload/:id/zip`      | Download all files as ZIP (redirects to upload server) |
| `GET`    | `/api/upload/:id/qr`       | Download QR code PNG                                   |
| `DELETE` | `/api/upload/:id`          | Delete upload (cookie auth; purges upload server)      |

### Admin (session auth required)

| Method   | Path                    | Description          |
| -------- | ----------------------- | -------------------- |
| `POST`   | `/api/admin/login`      | Admin login          |
| `POST`   | `/api/admin/logout`     | Admin logout         |
| `GET`    | `/api/admin/check`      | Check auth status    |
| `GET`    | `/api/admin/stats`      | Dashboard statistics |
| `GET`    | `/api/admin/uploads`    | List uploads         |
| `GET`    | `/api/admin/upload/:id` | Upload detail        |
| `DELETE` | `/api/admin/upload/:id` | Delete upload        |
| `GET`    | `/api/admin/settings`   | Get settings         |
| `PUT`    | `/api/admin/settings`   | Update settings      |

## Frontend Routes

| Path           | Page                        |
| -------------- | --------------------------- |
| `/`            | Upload page                 |
| `/d/:id`       | Download page (ID or alias) |
| `/admin`       | Admin dashboard             |
| `/admin/login` | Admin login                 |

## Testing

### Backend Tests (Jest)

```bash
cd backend && npm test
```

### Upload Server Tests (Jest)

```bash
cd upload-server && npm test
```

### Frontend Tests (React Testing Library)

```bash
cd frontend && npm test
```

### E2E Tests (Playwright)

```bash
cd e2e && npx playwright install && npm test
```

## Development

```bash
# Terminal 1: Upload server (optional — required for the offloaded flow)
cd upload-server && npm install && UPLOAD_SERVER_PRIVATE_KEY=dev-key \
  UPLOAD_SERVER_PUBLIC_URL=http://localhost:8081 npm run dev

# Terminal 2: Backend
cd backend && npm install && UPLOAD_SERVER_URL=http://localhost:8081 \
  UPLOAD_SERVER_PRIVATE_KEY=dev-key npm run dev

# Terminal 3: Frontend
cd frontend && npm install && npm run dev
```
