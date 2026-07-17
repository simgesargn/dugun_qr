# Düğün Fotoğraf

A Vite and TypeScript wedding photo upload application. Server-side Google
OAuth refresh and Google Drive resumable-session creation are implemented. The
browser can queue up to 50 JPG, HEIC, MP4, or MOV files, run two uploads
concurrently, and send byte-preserving `Blob` slices directly to their Google
resumable-session URLs.

## Setup

Install dependencies:

    npm install

Start the local Vite development server:

    npm run dev

That command serves only the browser application. For the browser application
and Vercel Functions together on one local origin, use the full-stack command:

    npm run dev:full

The command uses Vercel CLI local mode, binds only to the loopback interface,
does not link or deploy the project, and reads local development configuration
from this workspace.

## Commands

- npm run dev starts the Vite development server.
- npm run dev:full serves Vite and the Vercel Functions together at
  http://localhost:3000.
- npm run build type-checks the project and creates a production build.
- npm run typecheck checks all TypeScript source, API, and script files.
- npm run test runs the Vitest suite once.
- npm run oauth:setup runs the one-time local Google authorization flow.

## API

- GET /api/health returns upload availability and whether the local OAuth
  environment configuration is present. It does not contact Google.
- POST /api/upload/start accepts JSON containing filename, MIME type, byte size,
  and event token. It validates the request and returns only a generated Drive
  filename and a resumable upload URL.

The client sends only request metadata and the event token to this API, and the
API sends only validated Drive metadata to Google. The browser slices the
original `File` into byte-preserving 8 MiB chunks and sends them directly to the
returned Google session URL with XHR `PUT` requests; this API route does not
receive, proxy, buffer, or store those bytes. See Google's
[resumable upload flow](https://developers.google.com/workspace/drive/api/guides/manage-uploads).

Non-final chunks are aligned to Google's 256 KiB requirement. The browser uses
each `308 Resume Incomplete` response and its cumulative `Range` header to pick
the next byte, and queries the same session after a temporary network or server
failure with bounded exponential backoff. Session URLs and confirmed offsets
remain only in page memory. An interrupted upload can continue while this page
stays open, but it does not resume after a refresh or browser restart.

## Environment

Server functions validate their environment before reporting a healthy status.
Copy .env.example to a local .env.local file and replace its example-only
values locally or in the deployment environment. Never expose these server
values through Vite variables or commit real credentials.

For local full-stack testing:

1. Copy `.env.example` to `.env.local`.
2. Set the real values locally for `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`,
   `GOOGLE_DRIVE_FOLDER_ID`, and `EVENT_TOKEN`.
3. Set `UPLOADS_ENABLED=true`.
4. Keep `ALLOWED_ORIGIN=http://localhost:3000` for `npm run dev:full`.
5. Keep all values server-only. Do not prefix any of them with `VITE_`, commit
   them, or paste them into chat.

Generate `EVENT_TOKEN` locally with a cryptographically secure source; for
example, `openssl rand -hex 32`. It must contain at least 32 characters. Put the
result only in the server environment and distribute event links privately.

`UPLOAD_RATE_LIMIT` and `UPLOAD_RATE_WINDOW_MS` configure the number of valid
session-creation requests allowed per privacy-preserving client key and the
window duration in milliseconds. The server defaults are 10 requests per
60,000 milliseconds; the example local configuration raises the limit to 50 so
one full queue can start within that window. Choose a production limit that
matches the intended batch size and abuse controls. `ALLOWED_ORIGIN` must be one
exact HTTP or HTTPS origin, with no path or trailing slash. Upload POST and
OPTIONS requests must carry that exact Origin; wildcard CORS is not used.

## Upload security boundaries

- `EVENT_TOKEN` is a shared authorization secret. CORS is browser enforcement,
  not authentication, so use a high-entropy token and rotate it if disclosed.
- The returned resumable URL is a short-lived bearer capability. Do not log,
  persist, or share it. The browser keeps it in memory only and
  uploads bytes only to that Google URL.
- Filename, extension, declared MIME type, and declared size are validated, but
  they remain client claims. Because bytes bypass this server, this endpoint
  cannot inspect content, detect malware, or confirm the completed upload.
- The endpoint creates no Drive permissions. Files inherit the destination
  folder's permissions, so the configured folder must remain private and must
  not be shared publicly or by link.
- Rate limiting is best-effort. Its bounded in-memory state is local to one warm
  serverless instance, resets on cold starts and deployments, can group clients
  behind one NAT, and is not globally consistent. Raw IP addresses are not
  stored; the default identifier is hashed with a process-local random key.
  Moving to a shared store requires replacing both the async limiter and the
  client-key provider with a stable, privacy-preserving implementation; the
  endpoint exposes both boundaries without changing its request flow.

## Manual browser-to-Drive proof

The unit tests prove request composition, byte-object identity, progress
handling, and final-response handling without contacting Google. They cannot
prove the CORS behavior of a fresh Google session URL. Perform that proof only
with your own local secrets:

1. Run `npm run dev:full`.
2. Open this URL, substituting the URL-encoded local event token yourself:

       http://localhost:3000/#eventToken=YOUR_LOCAL_EVENT_TOKEN

   The fragment form is recommended because browsers do not send it in HTTP
   requests or referrers. The page reads it once and removes it from the address
   bar and current history entry. Query-string event tokens are rejected.
3. Open the browser Network and Console panels, choose up to 50 supported files,
   and start the upload. The page uploads no more than two files concurrently,
   shows per-file and total progress, and lets you retry individual failures.
4. Confirm `POST /api/upload/start` succeeds, followed by the Google chunk
   requests. Non-final chunks can return `308`; the UI reports success only
   after the final Google `PUT` or a resumable status check returns a 2xx
   completion response.
5. Confirm JavaScript can read the cumulative `Range` header on every `308`
   response, then confirm the uploaded file appears in the configured private
   Drive folder.

Google's Drive documentation specifies the direct resumable `PUT`, `308` range
handling, and a final 200 or 201 response. It does not explicitly guarantee CORS
for the returned session URL. If the browser blocks the request or does not
expose `Range`, stop: the application will report a sanitized network/CORS
failure, XHR may have status 0 with no readable response, and DevTools may show
a failed Google `OPTIONS` preflight or CORS-blocked `PUT`. Do not add a Vercel
byte-proxy fallback.

## One-time Google OAuth setup

The setup tool uses a temporary loopback callback on the developer machine. It
does not add or require a deployed OAuth callback endpoint.

1. In Google Cloud Console, create a project or select the project that will own
   this application.
2. Enable the Google Drive API for that project.
3. Configure the OAuth consent screen. While the application is in testing,
   keep the audience in testing mode and add only the application owner's
   Google account as a test user.
4. Configure the consent screen to request only the non-sensitive
   https://www.googleapis.com/auth/drive.file scope. This scope permits creating
   new files and working with existing files the user explicitly makes
   available to the app; do not broaden it to full Drive access.
5. Create an OAuth client with the Web application client type. Add this exact
   authorized redirect URI:

       http://127.0.0.1:53682/oauth2/callback

6. Create .env.local from .env.example. Replace GOOGLE_CLIENT_ID and
   GOOGLE_CLIENT_SECRET with the new client's values only on your local
   machine.
7. Run:

       npm run oauth:setup

8. Open the authorization URL printed by the script, sign in as the owner test
   user, and approve access. The localhost callback validates the OAuth state
   and exchanges the code without a public callback.
9. Store the single refresh token printed by the script as
   GOOGLE_REFRESH_TOKEN in .env.local.

An External OAuth app left in Testing issues refresh tokens that expire after
seven days when using `drive.file`. Before relying on a production token, move
the OAuth app to Production (and complete any Google production-app requirements)
or use an appropriate Google Workspace Internal configuration, then run
`npm run oauth:setup` again and replace the earlier refresh token. See Google's
[OAuth app-state guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview).

Set `GOOGLE_DRIVE_FOLDER_ID` to a private **My Drive** folder that is accessible
to this OAuth application under the per-file `drive.file` scope. Ownership or
writability by the OAuth user alone is not proof of app authorization, so a live
session-creation and upload test is mandatory. This version does not explicitly
support shared-drive destinations. The route requests
`ignoreDefaultVisibility=true`, creates no permissions, and preserves the
parent folder's inherited permissions. See Google's
[Drive scope guidance](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
and [files.create guidance](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create).

The authorization request uses access_type=offline and prompt=consent. Offline
access is required for Google to issue a refresh token that the server can use
when the owner is not present. See Google's
[OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server)
and [Drive scope guidance](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

Never commit .env.local, automatically write tokens into project files, or
paste credentials or tokens into chat, logs, issues, or source code.

## Production deployment checklist

Deployment is intentionally manual:

1. Put this directory in its intended Git repository and import or link this
   directory as the Vercel project root. The Vite preset, npm lockfile, `dist`
   output, and `/api` Node functions require no custom build rewrite.
2. Configure the canonical HTTPS production domain before setting CORS.
3. In Vercel Production environment settings, add every variable shown in
   `.env.example`. Store OAuth values and `EVENT_TOKEN` as sensitive values,
   set `ALLOWED_ORIGIN` to the one exact canonical origin, and initially keep
   `UPLOADS_ENABLED=false`. Environment changes apply only to new deployments.
4. Do not copy production OAuth or event secrets into Preview. Either leave
   Preview uploads unavailable or use a separate Google project, folder, token,
   and stable preview origin.
5. Publish/configure OAuth for long-lived use, generate a fresh production
   refresh token, and verify the private My Drive folder's access and ACL.
6. Choose production limits deliberately. The 10 GiB per-file default and
   50-file queue can consume substantial Drive storage and quota. The built-in
   rate limiter is per warm function instance; add Vercel/platform protection or
   a durable shared limiter if the event link may face hostile traffic.
7. Create the deployment manually with uploads still disabled. Verify
   `/api/health`, method rejection, exact-origin CORS, `Cache-Control: no-store`,
   CSP and security headers, and confirm that no secret appears in browser code,
   responses, or logs.
8. Enable uploads in a new deployment only after real browser tests from the
   canonical origin succeed with a small file and a file larger than 8 MiB.
   Confirm Google preflight, readable `308 Range`, final 2xx, original bytes,
   private placement, two-upload concurrency, retry behavior, and iPhone Safari.

Before sharing event links, publish an appropriate privacy notice, define media
retention/deletion and incident-response procedures, monitor Drive quota and
function errors, and plan to rotate or revoke `EVENT_TOKEN` after the event.
Vercel environment setup and deployment behavior are documented in
[Vercel environment variables](https://vercel.com/docs/environment-variables)
and the [Vercel production checklist](https://vercel.com/docs/production-checklist).
