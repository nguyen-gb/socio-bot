# Operations runbook

## Required production secrets

- `CONTROL_API_KEY`: internal service credential, at least 24 characters.
- `ACCESS_TOKEN_SECRET`: independent HMAC key, at least 32 characters.
- `REMOTE_SESSION_SECRET`: independent HMAC key, at least 32 characters.
- `PROFILE_ENCRYPTION_KEY`: base64-encoded random 32-byte AES key. It encrypts browser snapshots, per-profile session-cookie state, and account/proxy credentials submitted through the dashboard. Losing it makes those values unrecoverable.
- `BOOTSTRAP_ADMIN_PASSWORD`: only used by the explicit seed command.

Generate the profile key with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Do not rotate `PROFILE_ENCRYPTION_KEY` until existing snapshots have been re-encrypted.

## Health and metrics

### Local Windows startup

From the repository directory, run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/start-local.ps1 -SkipMigrate
```

Use `-InfrastructureOnly` to start/check only PostgreSQL, Redis and Temporal without launching applications. PostgreSQL is launched through a detached hidden `pg_ctl` process; Ctrl+C stops the application terminal, not the database. The script uses `pg_isready`, not just TCP, and verifies API readiness when the application ports are already open.

Check `http://localhost:3001/api/health/ready` before using the dashboard. `/health/live` only confirms that the API process is alive; it can return 200 while the database is unavailable. PostgreSQL logs are in `.local/logs/postgres.log`. Do not delete `postmaster.pid` or reset/reinitialize the data directory to repair a busy port. First determine whether the cluster is running or has a verified orphan child; do not stop unrelated PostgreSQL services.

- API liveness: `GET /api/health/live`
- API readiness: `GET /api/health/ready`
- API Prometheus metrics: `GET /api/metrics` (internal API key only)
- Worker liveness: `GET :3010/health`
- Worker metrics: `GET :3010/metrics`

Application logs are newline-delimited JSON. Propagate `x-request-id` from the ingress; the API generates one when absent and returns it in the response.

The optional Compose monitoring profile exposes Grafana (`127.0.0.1:3002`) and Prometheus (`127.0.0.1:9090`) only on localhost. Loki has no host port and requires a tenant header. API and browser-worker logs use separate volumes so their non-root runtime users retain write access; Promtail mounts both volumes read-only. Create `secrets/control-api-key` with the exact control key before starting the profile.

## Scaling

The Kubernetes base under `infra/k8s/` uses managed PostgreSQL, Redis, Temporal and S3, non-root containers, HPA, PDB, TLS ingress and ingress isolation. Run the migration Job before rolling out the API. Worker scale-out requires `REMOTE_SESSION_REDIS_RELAY=true`; keep Redis private and authenticated in production.

## Backup and restore

Back up PostgreSQL and the object-storage volume together. Profile snapshot rows reference immutable encrypted objects by URI and version. Test restore regularly using a copy of both stores and the production profile encryption key.

## Incident response

1. Drain workers and stop new task creation.
2. Revoke affected refresh tokens and rotate access/remote-session secrets.
3. Rotate platform credentials at the platform provider.
4. Preserve audit logs and failure artifacts according to the retention policy.
5. Resume with a single canary worker before restoring full capacity.

## External publishing boundary

### Browser compatibility

Interactive remote sessions opened after the renewal update show an extension prompt when five minutes remain. The prompt closes after 30 seconds with no extension unless the user explicitly accepts. Acceptance adds 30 minutes to the existing expiry, with a maximum session lifetime of 24 hours. Each expiry gets one prompt; reloads preserve its countdown/decision. Automation sessions cannot be extended through this endpoint. Renewal requires OPERATOR access and is scoped to the user's organization.

Deploy the updated browser worker/workflows before the API and web frontend, then open a new interactive session to test renewal. Existing workflows retain their original 35-minute activity timeout and do not offer renewal. No database migration is required.

The worker launches persistent Google Chrome profiles through Patchright (`BROWSER_CHANNEL=chrome`). Campaign/automation mode follows `NODE_ENV` by default, with `BROWSER_HEADLESS` available as an explicit override for a local headed run. Interactive sessions opened from **Profiles** use the same browser mode.

With `BROWSER_FINGERPRINT_EMULATION=true` (the default), the first launch creates a desktop-only `fingerprint-emulation.json` inside that profile. New **Profiles** store desktop-bundle mode (`auto` or `native`) and use automatic proxy locale. A proxy cannot be assigned until its connectivity test also resolves and validates locale, language fallback and an exact IANA timezone through that proxy. The successful result is stored on the proxy and applied directly whenever its profile opens; browser startup performs no geolocation request. Changing the proxy connection clears the saved environment, removes its profile bindings and requires another successful test. The exit IP itself is never stored or logged. A profile without a proxy does not override locale, languages or timezone, leaving Chrome to use the browser server's native environment. `BROWSER_IP_GEOLOCATION_URL` can replace the default `https://ipwho.is/` endpoint with a compatible internal service used during proxy testing. Responses support `country_code` + `timezone.id`, or the legacy `countryCode` + `timezone.time_zone` schema (optionally under `data`). The default endpoint requires no API key but is rate-limited; HTTP failures remain failed checks, with an explicit geolocation error. Existing proxy checks are reset by the migration because older checks did not include locale validation.

The runtime generates and persists a stable desktop bundle per profile (desktop viewport, canvas, WebGL and GPU surfaces). Default language lists follow the native locale fallback (`locale, base language`), for example `de-DE, de`; `en-US` is not added implicitly to non-English profiles. User-Agent and Client Hints are not fixed per account: their Chrome version fields are refreshed from the installed browser when Chrome updates, while the profile's device bundle remains stable. Mobile mode, touch emulation and mobile viewports are not supported. `BROWSER_VIEWPORT` (`auto` or `WIDTHxHEIGHT`) and `BROWSER_COLOR_SCHEME` seed a bundle when it is first created without account-level settings; changing those variables later does not rotate an existing profile. Set `BROWSER_FINGERPRINT_EMULATION=false` for a global native-Chrome comparison. `BROWSER_FINGERPRINT_CHROME_MAJOR` may be set when a restricted host prevents reading the installed Chrome version.

`BROWSER_TASK_TIMEOUT_MS` controls the maximum runtime of one browser action. It defaults to `900000` (15 minutes), replacing the runtime's old 5-minute cutoff. It accepts `30000` through `900000`; set it lower only when intentionally testing timeout recovery.

TikTok Search uses one shared anonymous profile at `PROFILE_ROOT/search-tiktok-anonymous` for all search campaigns; it never restores the account's logged-in profile snapshot, and the shared profile lease serializes those campaigns. Search does not inject a synthetic `DNT: 1` header. Fingerprint emulation does not solve or bypass CAPTCHA; verification still requires the configured/manual challenge flow.

For deterministic product/workflow tests, set `TIKTOK_SEARCH_MODE=fixture` outside production. The fixture provider supports `TIKTOK_SEARCH_FIXTURE_SCENARIO=success|empty|challenge`, exercises the same adapter/task result contract, and makes no request to TikTok. Production rejects fixture mode at worker startup. Live mode remains the only mode that uses TikTok's real Search UI, and a CAPTCHA/anti-bot challenge is surfaced as `REQUIRES_ACTION` for manual handling.

Reviewed Facebook group join/text-post campaigns are enabled separately from the generic connector. See [facebook.md](facebook.md). Test on authorized groups before use; questions, CAPTCHA, account restrictions and ambiguous outcomes require manual action.

`PUBLISH_POST` requests require ADMIN approval and remain held as `DRAFT`. This repository does not send them to an external platform by default. Enabling a real connector requires explicit authorization for the target Page/account, a platform-issued token supplied through a secret provider, and a staging verification before production dispatch.

### Interactive verification handling

When a platform presents a verification screen, the browser worker records the
account as `CHALLENGED` and leaves the task in `REQUIRES_ACTION` rather than
recording a false success. Use the account's interactive browser session to
complete the verification manually, then confirm the account is `READY` before
resuming work. A completed challenge is not solved programmatically and should
not cause the system to replay an uncertain posting/message action.

Challenge detection examines visible widgets, checkpoint routes and high-signal
page titles/headings; it deliberately does not treat incidental feed text about
robots or CAPTCHA as proof that an account was challenged. Workers check after
adapter execution as well as before authenticated actions. A short interstitial
may be recognized from body text, but normal longer feeds are ignored.

`TIKTOK_SEARCH_MODE=fixture` can be used to exercise success, empty and
challenge handling without contacting the live platform. This is intentionally
restricted to non-production environments.

### Network diagnostics in the remote browser

Open **Network** (toolbar, F12, or right-click → Network) before reproducing an issue.
This is a bounded, read-only Network panel, not the native Chrome DevTools window.
It observes the active manual tab using a separate authenticated-session-owned CDP
connection. It does not expose a debugging port, accept arbitrary CDP commands,
intercept requests, disable cache, change proxies or modify browser launch options.

The panel keeps the last 150 request hops, including redirects and failures, in memory.
Filter by URL, Fetch/XHR or errors; select a request to view headers, captured payload
and text response. Header capture is limited to 100 fields/16 KB per direction and
is not a raw wire dump. Request payload and displayed text bodies are capped at 65,536
characters; response bodies over 512 KB and binary media are not fetched. Chrome may
evict bodies across navigation or when its 4 MB diagnostic buffer fills. WebSocket
frames and traffic from separate worker/out-of-process iframe targets are not included.
Headers and payload can contain credentials: redact before sharing screenshots.

Closing the panel, changing tabs, ending the session, or 45 seconds without a panel
heartbeat stops collection and clears the buffer. No captures are stored in the database
or object storage. Events use the existing authenticated WebSocket/Redis relay.
Capture only runs in manual remote sessions, never campaign automation. Deploy web and
browser-worker together and open a fresh session; no database migration is needed.
Set `REMOTE_NETWORK_BROWSER_TEST=1` to include the localhost Chrome capture/UI fixtures
in the worker tests (no social accounts or live sites are used).

### Local images and videos in the remote browser

In a manual remote session, click the site's photo/video/file button, then choose files
in Socio's local file dialog. JPG/PNG/WebP up to 10 MB each and MP4 up to 25 MB each
are supported, at most 10 files and 100 MB total per selection (one for single-file inputs).
The site's input must accept the selected file type; its own codec/duration limits still apply.
This does not add video support to image-only campaigns. Files are stored in the workspace
media library via the existing authenticated HTTP upload; only media IDs travel
over the remote WebSocket/Redis relay. The owning worker checks session lifetime,
workspace ownership, media signatures/checksum and the exact pending file chooser.
It attaches files with in-memory buffers, so no client filesystem path or Ubuntu
desktop file picker is needed. It never presses the site's Post/Send button;
sites that auto-upload on file selection will still do so.

Changing tabs, navigation, closing the page/session or waiting five minutes
invalidates the chooser. Click the site's photo button again to retry. Folder
selection is not supported. API and workers must share object storage (the
default Docker Compose file already mounts `browser-objects` in both); distributed
workers should use the shared S3 configuration. An external reverse proxy must
allow the existing `/api/media` multipart uploads (e.g. Nginx
`client_max_body_size 30m;` to accommodate existing media limits).

Deploy matching api, web and browser-worker builds, then open a new manual session.
No database migration, Chromium installation or launch/sandbox changes are
required for this feature. For the local Chrome fixture smoke test, set
`REMOTE_UPLOAD_BROWSER_TEST=1` and run the worker's
`src/remote-session/remote-file-chooser.test.ts` with `tsx --test`.
