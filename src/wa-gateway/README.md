# wa-gateway

Local macOS capability gateway for scoped WhatsApp Desktop access.

`wa-gateway` reads local macOS WhatsApp Desktop SQLite archives through read-only snapshots, enforces per-grant chat handles and privacy invariants, transcribes voice notes on-device, and hands off reply drafts to WhatsApp Desktop without any send capability or WhatsApp network protocol traffic.

## Architecture

```mermaid
flowchart LR
  BBUI["BB UI / Server"] -->|/admin/*| HTTP["HTTP Shell<br/>internal/httpapi"]
  Agent["Coding Agent"] -->|/v1/* Bearer wa_cap_...| HTTP
  HTTP --> Svc["Gateway Service<br/>internal/gateway"]
  Svc --> Core["Functional Core<br/>internal/domain"]
  Svc --> Archive["ChatArchive Port<br/>v1: SQLite Desktop<br/>v2: Beeper Desktop"]
  Svc --> Presence["PresenceVerifier Port<br/>macOS Touch ID"]
  Svc --> ASR["AudioTranscriber Port<br/>ffmpeg + fluidaudiocli"]
  Svc --> Opener["URLOpener Port<br/>/usr/bin/open"]
  Archive --> SQLite["ChatStorage / ContactsV2 / LID<br/>0700 Temp Snapshots"]
```

## Security and Privacy Invariants

- **Loopback only.** The binary refuses any non-loopback bind address.
- **Human presence gate.** `GET /admin/chats` and `POST /admin/grants` require native macOS Touch ID or login password via `LocalAuthentication.framework`.
- **Instant revocation.** `DELETE /admin/grants/{grantId}` requires no Touch ID, invalidates the capability token, discards grant drafts, and deletes staged media.
- **Zero PII on `/v1/*`.** Agent responses never include phone numbers, `@s.whatsapp.net`, `@lid`, `@g.us`, raw sender JIDs, or `whatsapp://` URLs.
- **Opaque per-grant handles.** Chats map to `chat_1`, `chat_2`, and senders map to deterministic per-grant salted `sender_<8hex>` handles. Phone-like display names substitute `"Member"`.
- **SQL-level containment.** Archive queries require unforgeable `domain.AuthorizedChat` proofs and filter `c.ZCONTACTJID IN (...)` in SQL before text matching.
- **Zero send capability.** Agents store drafts via optimistic revision checks (`409` on conflict). Only `POST /admin/grants/{grantId}/drafts/{draftId}/open` resolves `whatsapp://send?...` internally and invokes `/usr/bin/open`.

## Build and Test

Run unit, adapter, service, and HTTP integration tests with the race detector:

```zsh
mise exec -- go test -count=1 -race ./...
```

Build the production binary:

```zsh
mise exec -- go build -o bin/wa-gateway ./cmd/wa-gateway
```

Run the real-binary end-to-end verification script against synthetic WAL SQLite databases and live `fluidaudiocli`:

```zsh
./scripts/verify.sh
```

## Install on macOS

Build and install the interactive `LaunchAgent` (`dev.connorads.wa-gateway`, listening on `127.0.0.1:47829`):

```zsh
./scripts/install.sh
```

Then grant **Full Disk Access** once in System Settings -> Privacy & Security -> Full Disk Access to:

`~/Library/Application Support/wa-gateway/wa-gateway`

Never grant Full Disk Access to terminals, editors, or BB.

## HTTP Contract Summary

### Health

- `GET /health` -> `200 {"ok":true,"version":"0.1.0","backend":"sqlite-desktop"}`

### Human Admin Plane (`/admin/*`)

- `GET /admin/chats` - Touch ID gated directory (omits raw `phoneDigits`, exposes boolean `canDirectPrefill`).
- `POST /admin/grants` - Touch ID gated grant minting naming exact chats and tier; returns `grantId`, `token`, and opaque `chats` handles.
- `DELETE /admin/grants/{grantId}` - Instant revocation (`204`), cleaning up staged media and drafts.
- `GET /admin/grants/{grantId}/drafts` - Lists drafts for a grant.
- `PUT /admin/grants/{grantId}/drafts/{draftId}` - Updates a draft with optimistic revision check (`409` on conflict).
- `POST /admin/grants/{grantId}/drafts/{draftId}/open` - Resolves `whatsapp://` internally and opens WhatsApp Desktop locally (`200 {"opened":true,"mode":"..."}`).

### Agent Data Plane (`/v1/*`, `Authorization: Bearer wa_cap_...`)

- `GET /v1/chats` - Lists scoped chats using opaque `chat_<n>` handles.
- `GET /v1/chats/{handle}/messages?limit=50&includeSystem=false` - Reads scoped messages with inline `@<lid>` mention resolution.
- `GET /v1/search?q=...&limit=30&includeSystem=false` - Searches within grant-scoped chats only.
- `GET /v1/chats/{handle}/messages/{msgId}/media` - Copies media to a per-grant staging directory (`403` when `allowMedia=false`, `409` for macOS `SF_DATALESS` stubs).
- `POST /v1/chats/{handle}/messages/{msgId}/transcribe` - Transcribes audio messages locally via `ffmpeg` and `fluidaudiocli` with `sha256` caching.
- `GET /v1/chats/{handle}/draft` - Reads the current draft for `{handle}` (`null` when absent).
- `POST /v1/chats/{handle}/draft` - Creates or updates a draft on `draft-only` grants with optimistic revision checking (`409` on conflict).
