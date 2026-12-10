# GOGETFIT backend logging

Every log entry the backend writes goes to **one combined file per day**:

```text
C:\GOGETFIT\Logs\
    gogetfit-2026-12-09.log        <- today (being written)
    gogetfit-2026-12-08.log.gz     <- earlier days, compressed
    gogetfit-2026-12-07.log.gz
```

There are no separate files or folders for API, error, database, auth or payment
logs. Each line is one complete JSON object (JSON Lines), so every entry can be
read and searched on its own.

## What is logged

| `type` | When | Level |
|---|---|---|
| `APP_STARTING`, `APP_STARTED`, `APP_START_FAILED` | Process start (port, environment, logging settings, startup time) | INFO / FATAL |
| `APP_SHUTDOWN_STARTED`, `APP_SHUTDOWN_COMPLETED` | Ctrl+C / stop signal; the log is flushed before exit | INFO |
| `UNCAUGHT_EXCEPTION`, `UNHANDLED_REJECTION`, `APP_EXIT_AFTER_FATAL` | Unexpected process-level failure: logged with the stack, the log is flushed, then the process exits with code 1 so the process manager restarts it cleanly | FATAL |
| `API_REQUEST` | Each API call: method, endpoint, query, sanitised payload, client (platform, app version, user agent, IP), and the verified member | INFO |
| `AUTH_SUCCESS`, `AUTH_FAILED`, `AUTH_UNAUTHORIZED`, `AUTH_FORBIDDEN` | Token checks and role refusals (never the token itself) | INFO / WARN |
| `CONTROLLER_STARTED`, `CONTROLLER_COMPLETED`, `CONTROLLER_FAILED` | The route handler that ran, how long it took, how it ended | INFO / WARN / ERROR |
| `MIDDLEWARE_PASSED`, `MIDDLEWARE_REJECTED` | Each middleware step (rate limits, role checks, upload parsers) | DEBUG |
| `<EVENT>_STARTED`, `<EVENT>_COMPLETED`, `<EVENT>_FAILED` | Business operations and services, for example `LOGIN`, `OTP_REQUEST`, `LOGOUT`, `PLAN_PURCHASE`, `CART_QUOTE`, `PLAN_START`, `PLAN_STOP`, `ADMIN_ENROLLMENT_CREATE`, `FOOD_LOG_SUBMIT`, `DAILY_UPDATE_SUBMIT`, `WEEKLY_UPDATE_SUBMIT`, `BODY_METRICS_SAVE`, `QUESTIONNAIRE_SAVE`, `REWARD_DAILY_UPDATE`, `AMBASSADOR_PAYOUT`, `COACH_CREATE`, `COUPON_CREATE`, `FEED_PUBLISH` (the full list is in each service file's "Execution logging" block) | INFO / WARN / ERROR |
| `EXTERNAL_CALL_STARTED`, `EXTERNAL_CALL_COMPLETED`, `EXTERNAL_CALL_FAILED` | Third-party calls: OTP delivery provider, YouTube oEmbed. Any answer other than success is a WARN | INFO / WARN |
| `DB_WRITE` | Each successful MongoDB write: model, operation, record id, matched/modified/deleted counts, duration | INFO |
| `DB_ERROR` | Each failed MongoDB operation: model, collection, operation, record id, error code, kind (`duplicate_key`, `timeout`, `pool_exhausted`, `network`, `validation`) and stack | ERROR |
| `DB_SLOW_OPERATION` | A single MongoDB operation slower than `LOG_SLOW_DB_MS` | WARN |
| `DB_CONNECTED`, `DB_DISCONNECTED`, `DB_RECONNECTED`, `DB_CONNECTION_ERROR`, `DB_CONNECTION_FAILED`, `DB_POOL_CHECKOUT_FAILED`, `DB_POOL_CLEARED`, `DB_HEARTBEAT_FAILED` | Connection and connection-pool events | INFO / WARN / ERROR |
| `FILE_STORED`, `FILE_REMOVED`, `FILE_STORE_FAILED`, `STATIC_FILE` | Uploaded file storage (folder, name, size), and failed static file requests | INFO / ERROR / DEBUG |
| `JOB_STARTED`, `JOB_COMPLETED`, `JOB_FAILED` | Background work: `STARTUP_INDEX_SYNC`, `LOG_RETENTION_SWEEP`, `MARK_REPLACED_SESSIONS`, `SESSION_LAST_USED_UPDATE`, `FEED_DRAFT_CLEANUP`. Each has its own `jobId` and keeps the `originRequestId` of the request that started it. Logged with records processed, start and end time, duration and status | INFO / ERROR |
| `API_ERROR` / `API_CLIENT_ERROR` | A handled error. 5xx: the original error with its full stack, cause chain and DB context. 4xx: code and message. Both include the sanitised payload, the member and the duration | ERROR / WARN |
| `API_RESPONSE` | Exactly one per request: status, duration, response size, outcome (`success`, `client_error`, `server_error`, `aborted`), the actual response body, and DB operation count and time for the request | INFO / WARN / ERROR |
| `API_SLOW`, `API_VERY_SLOW` | The whole request took longer than `LOG_SLOW_API_MS` (2 s) or `LOG_VERY_SLOW_API_MS` (5 s). The second adds the query, payload size, DB time and process memory | WARN |
| `APP_LOG` | The application's existing `logger.info/warn/error` messages | any |

Every entry from one API call shares the same `requestId`, and that ID is also
returned to the app in the `X-Request-Id` response header. Background jobs
carry a `jobId` and their `originRequestId`. The member (`user.id`, `user.name`,
`user.phone`, `user.roles`) always comes from the server: the account that
`requireAuth` loaded for a verified token, or the account an OTP login just
verified. Nothing a client sends in a body, query or header can set it.

### Example: a plan purchase (one request, in file order)

```json
{"timestamp":"…","level":"INFO","type":"API_REQUEST","requestId":"req_4f0c…","user":{"id":"6b0f…","name":"Rahul Sharma","phone":"919876543210","roles":["user"]},"request":{"method":"POST","endpoint":"/api/users/me/cart/6b1a…/purchase","query":{},"payload":{"paymentReference":"pay_log_0001","paymentMethod":"upi"},…},"client":{"platform":"mobile-app",…},"authenticated":true}
{"level":"INFO","type":"AUTH_SUCCESS",…}
{"level":"INFO","type":"CONTROLLER_STARTED","handler":"postCartPurchase","route":"/api/users/me/cart/:cartItemId/purchase",…}
{"level":"INFO","type":"PLAN_PURCHASE_STARTED","operation":"cart.purchaseCartItem","ids":{"cartItemId":"6b1a…","paymentReference":"pay_log_0001",…},…}
{"level":"INFO","type":"DB_WRITE","db":{"model":"GoGetFitCoins",…}}
{"level":"INFO","type":"DB_WRITE","db":{"model":"EnrolledClient","operation":"insert","recordId":"6b1b…"},"durationMs":12.4,…}
{"level":"INFO","type":"PLAN_PURCHASE_COMPLETED","durationMs":180.2,"outcome":{"enrolledClientId":"6b1b…","finalAmount":4999,…},…}
{"level":"INFO","type":"CONTROLLER_COMPLETED","statusCode":201,…}
{"level":"INFO","type":"API_RESPONSE","message":"POST /api/users/me/cart/6b1a…/purchase 201 214.7ms","response":{"statusCode":201,"durationMs":214.7,"bytes":612,"outcome":"success","body":{"success":true,…}},"db":{"ops":14,"writes":5,"ms":96},…}
```

If something fails partway through, the last `_COMPLETED` entry before the
`_FAILED` / `DB_ERROR` / `API_ERROR` shows how far the request got.

## What is never logged

All values pass through one sanitiser (`src/logging/sanitize.js`) before they are written:

- **Secrets are replaced by `[REDACTED]`**, under any key at any depth: passwords, OTPs (including `devOtp`), access, refresh and session tokens, `Authorization`, cookies, API keys and secrets, card number, CVV, expiry, PINs, bank account number, IFSC, signatures and connection strings.
- **Headers:** only an allow-list is kept (user agent, content type and length, app version and platform, forwarded-for).
- **Health and fitness data is logged as shape only** (keys and value types, no values):
  - all request and response bodies of body metrics, weekly updates, daily updates, questionnaires, food logs, graph stats and the streak calendar;
  - the response of `/api/users/me`, the profile update and login responses, and admin user detail;
  - any `fitnessProfile`, medical or health conditions, injuries, medications, allergies, measurements or questionnaire `answers` object anywhere.
- **Uploads, files and binary bodies:** only their content type and size, never their bytes. Multipart bodies are never read.
- **Large values are limited and marked:** strings over 2,000 characters, arrays over 50 items, and bodies over `LOG_MAX_BODY_BYTES` (16 KB) are cut and marked `_truncated`. Circular structures are cut too.
- **Database logs:** never documents or filter values, only model names, record ids, key names and counts.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `LOG_DIR` | Windows production: `C:\GOGETFIT\Logs`. Other environments: `C:\GOGETFIT\Logs\<env>` on Windows, `~/gogetfit-logs/<env>` elsewhere | Folder for the daily files. **Set it per environment** (production and staging in different folders) and keep it outside the deployment folder |
| `LOG_LEVEL` | `info` | Most detailed level written: `fatal`, `error`, `warn`, `info` or `debug`. `debug` adds middleware steps and static file requests |
| `LOG_TO_FILE` | `true` (`false` inside `node --test`) | Write the daily file |
| `LOG_CONSOLE` / `LOG_CONSOLE_LEVEL` | `true` / `info` | One short line per entry on stdout/stderr, for the terminal or the process manager |
| `LOG_FILE_UTC` | `false` | Date the daily file by UTC instead of the server's local time (keep the server on IST) |
| `LOG_RETENTION_DAYS` | `90` | Days kept. One file holds every category, so this is the longest any category needs (important business events: 90 days) |
| `LOG_COMPRESS_AFTER_DAYS` | `1` | Earlier days are gzipped once they are this old |
| `LOG_MAX_TOTAL_MB` | `20480` | Hard cap on the whole folder. The oldest archives are deleted first; today's file is never deleted |
| `LOG_SWEEP_INTERVAL_MINUTES` | `60` | How often compression, retention and the size cap run (also once at startup) |
| `LOG_MAX_FILE_SIZE` | off | Optional size split within a day (for example `500m`). The day then continues in `gogetfit-YYYY-MM-DD.log.1`, `.2` and so on |
| `LOG_MAX_BUFFER_BYTES` | `16777216` | Unwritten log data held in memory before new entries are dropped (counted in `droppedBeforeThis`) |
| `LOG_MAX_BODY_BYTES` | `16384` | Largest request or response body logged before it is truncated |
| `LOG_MAX_STRING_LENGTH` | `2000` | Longest single string logged (stack traces get 12,000 characters) |
| `LOG_RESPONSE_BODIES` | `true` | Log response bodies |
| `LOG_SLOW_API_MS` / `LOG_VERY_SLOW_API_MS` | `2000` / `5000` | Whole-request duration for `API_SLOW` / `API_VERY_SLOW` |
| `LOG_SLOW_DB_MS` | `1000` | Single MongoDB operation duration for `DB_SLOW_OPERATION` |
| `LOG_DB_WRITES` | `true` | Log `DB_WRITE` for successful writes |

## Reliability

- Logging never throws into application code. If the folder is missing it is
  created. If it cannot be written (permissions, disk full), the API keeps
  working, the problem is reported on stderr at most once a minute, and the file
  is retried every minute.
- Entries are written through one buffered stream per process, so concurrent
  requests produce complete, separate lines.
- On shutdown and after a fatal error, queued entries are flushed to disk before
  the process exits.

## Production deployment (Windows Server 2019)

1. Run `npm install` (adds `winston` and `winston-daily-rotate-file`).
2. Create the folder and allow only the service account and administrators:
   ```powershell
   New-Item -ItemType Directory -Force C:\GOGETFIT\Logs | Out-Null
   icacls C:\GOGETFIT\Logs /inheritance:r /grant:r "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "<service-account>:(OI)(CI)M"
   ```
   Use a separate folder for staging, for example `C:\GOGETFIT\Logs-staging`.
3. In the production `.env`, set `NODE_ENV=production`,
   `LOG_DIR=C:\GOGETFIT\Logs` and `LOG_LEVEL=info`. Never point `LOG_DIR` into the
   backend folder or the public `uploads` folder.
4. Run a single Node process per `LOG_DIR`. Two processes appending to the same
   file on Windows can interleave lines; give each instance its own `LOG_DIR` if
   you ever run more than one.
5. Run it under a process manager that restarts it after an exit
   (NSSM, pm2 or a Windows service). A fatal error deliberately exits with code 1.
6. After the first start, check today's file contains `APP_STARTING`,
   `DB_CONNECTED`, `JOB_COMPLETED` (`STARTUP_INDEX_SYNC`) and `APP_STARTED`.

## Searching the logs with PowerShell

```powershell
$log = "C:\GOGETFIT\Logs\gogetfit-$(Get-Date -Format yyyy-MM-dd).log"

# Every entry for a member (phones are stored with the country code, e.g. 91XXXXXXXXXX)
Select-String -Path $log -Pattern '"phone":"919876543210"'

# Everything from one request
Select-String -Path $log -Pattern 'req_4f0c2a9b1d3e5f6a7b8c'

# Errors only, as objects
Get-Content $log | ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.level -in 'ERROR','FATAL' } |
  Select-Object timestamp, type, requestId, @{n='phone';e={$_.user.phone}}, @{n='error';e={$_.error.message}}

# Slow requests today
Get-Content $log | ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.type -in 'API_SLOW','API_VERY_SLOW' } | Select-Object timestamp, message, requestId

# An earlier, compressed day
function Read-GzLog($path) {
  $in = [IO.File]::OpenRead($path)
  $gz = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
  $reader = New-Object IO.StreamReader($gz)
  while (-not $reader.EndOfStream) { $reader.ReadLine() }
  $reader.Close()
}
Read-GzLog C:\GOGETFIT\Logs\gogetfit-2026-12-08.log.gz | Select-String '"phone":"919876543210"'
```

## Troubleshooting with a member's phone number

"My plan renewal failed":

1. Find the member's requests that day:
   ```powershell
   Get-Content $log | ForEach-Object { $_ | ConvertFrom-Json } |
     Where-Object { $_.user.phone -eq '919876543210' -and $_.type -eq 'API_RESPONSE' } |
     Select-Object timestamp, requestId, @{n='call';e={$_.message}}, @{n='outcome';e={$_.response.outcome}}
   ```
2. Pick the failing call (for example the `.../purchase` request with outcome
   `server_error`) and copy its `requestId`.
3. Follow the steps below to read the whole request.

## Troubleshooting with a request ID

The app receives the request ID in the `X-Request-Id` response header, and every
entry of that request has it:

```powershell
Get-Content $log | ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.requestId -eq 'req_4f0c2a9b1d3e5f6a7b8c' -or $_.originRequestId -eq 'req_4f0c2a9b1d3e5f6a7b8c' } |
  Select-Object timestamp, level, type, operation, durationMs, @{n='error';e={$_.error.message}}
```

Read the entries in order:

- `API_REQUEST`: what was sent.
- The `_STARTED` and `_COMPLETED` steps: how far it got.
- The first `_FAILED`, `DB_ERROR` or `API_ERROR`: what broke. Its `error.stack`
  names the file and function, and its `db` field names the collection,
  operation and error kind.
- `API_RESPONSE`: what the app was told.
