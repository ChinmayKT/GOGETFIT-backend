# Timezones — architecture and API contract

## The rule

- **User-specific calendar days use the member's own validated IANA timezone.** This covers Intake 3/day, Daily Update 3/day + 5 coins, Weekly Update, streaks, plan access and expiry, and "today" in plan views.
- **India-business operations stay on IST (`Asia/Kolkata`).** This covers analytics (DAU/WAU/MAU, ambassador, share, dashboard), payouts, coach capacity months, coupons, banners, the OTP daily cap, and everything in the Admin Portal.
- **Coach-started plans:** Day 1 is **tomorrow in IST**; last day = Day 1 + weeks×7 − 1 (inclusive). Unchanged. Access opens at once.
- **Stored plan days stay IST-midnight Dates** (`2026-12-26` is stored as `2026-12-25T18:30:00.000Z`). Decode with `storageDayOf`, write with `startOfStorageDay`. Never decode them with a user zone.
- **Instants stay UTC.**

## Helpers (`src/utils/user-timezone.js`)

| Helper | Use |
|---|---|
| `DEFAULT_USER_TIMEZONE` | `Asia/Kolkata`. Applies to accounts with no reported zone. |
| `isValidTimezone(v)` / `normalizeTimezone(v)` | IANA names only (`Area/Location`, `UTC`, `Etc/UTC`). Offsets like `+05:30` or `GMT+5` are rejected. |
| `userTimezoneOf(user, now)` | Zone governing the member now (a due pending change wins). No query. |
| `userToday(now, tz)` | Member's `YYYY-MM-DD`. |
| `userLocalDateTime(now, tz)` | `{ timezone, day, time: 'HH:mm', minutes }`. |
| `startOfUserDay(day, tz)` / `nextUserMidnight(now, tz)` | Local-midnight instants (DST-correct). |
| `storageDayOf(date)` / `startOfStorageDay(day)` | Plan-day storage codec (always IST). |
| `dayNotBefore(today, latestUsedDay)` | Day-key floor for day-keyed writes (see policy). |
| `businessDayOf(now)` (`business-date.js`) | India business day. Unchanged. |

## Request / response

- **Request header `X-Timezone: <IANA>`.** The app sends it on every request, including `POST /api/auth/verify-otp`.
  - Validated, never trusted for identity or authorization.
  - Can only change the authenticated user's own document.
  - Invalid or missing values are ignored. The request is never refused over this header.
- **Response headers on every authenticated request:**
  - `X-User-Timezone`: the governing zone.
  - `X-User-Today`: the member's `YYYY-MM-DD`.
  - Exposed to browsers via CORS.
- **`req.timezone` / `req.userToday`** are set by `requireAuth` (`applyRequestTimezone`).
- **Public user** (`toPublicUser`) carries `timezone`.
- **Admin user** (`toAdminUser`: `/api/admin/users`, `/api/admin/users/:id`, admin login, coach detail `user`) carries `timezone` (governing zone) and `timezoneSource` (`'device'` or null). Admin enrolled-client rows / detail carry the same two fields on `client`.
- **Fallback order:** the header (once accepted by the policy) → stored `users.timezone` → `Asia/Kolkata`.

## Timezone-change policy (`src/services/user-timezone.service.js`)

1. Invalid, missing or offset values are ignored.
2. **The first valid zone for an account applies immediately** (`timezoneSource: 'device'`).
3. **A later, different zone is stored as `timezonePending { timezone, effectiveAt }`.** `effectiveAt` = the member's next local midnight in the zone governing them now.
   - It is promoted lazily: by `userTimezoneOf` at read time, and persisted on the next request.
   - Reporting the governing zone again cancels the pending change. Only the newest pending zone is kept.
   - So at most one change per local day, and never mid-day.
4. **Day-key floor:** a day-keyed write (Intake, Daily Update, Weekly Update, reward) lands on `dayNotBefore(userToday(now, tz), latestUsedDay)`.
   - `latestUsedDay` is the newest day key that member already wrote in that collection.
   - Travelling or switching west never reopens an already-used day; the member stays on it until their own calendar catches up.
   - Travelling east starts the new local day early (no extra day is gained: the old day simply ends).
5. **Records store the governing zone** (`foodlogs.timezone`, `dailyupdates.timezone`, …) for audit.

Legitimate travel: the new zone takes over from the next local midnight. Nothing is locked permanently.

## Storage

`users.timezone` (String | null), `timezoneSource` ('device' | null), `timezonePending` ({ timezone, effectiveAt } | absent), `timezoneUpdatedAt`.

- Additive only. Null means `Asia/Kolkata`; no backfill is required.
- `scripts/backfill-user-timezone.mjs` is optional and idempotent. It is dry-run by default.
  - It never invents a zone. It reports users by `timezone` / `timezoneSource` and counts unusable values.
  - `--apply --yes` only resets invalid values: an invalid `timezone` becomes null (source null), an invalid `timezonePending` is removed.
  - It refuses to run without an explicit target: `--uri=<mongodb-uri>` or `--use-env-uri`, plus optional `--db=<name>`. The URI is never printed.
- **Rollback:** the fields are additive. Ignore them, or `$unset` `timezone`, `timezoneSource`, `timezonePending` and `timezoneUpdatedAt`; every member then falls back to `Asia/Kolkata`.

## Date-only API fields

- **Date-only values go out as `YYYY-MM-DD`.**
- **Existing instant-shaped fields stay** (compatibility). New day-key fields are added beside them (e.g. `startDay`/`endDay` next to `startDate`/`endDate`). Clients prefer the day key.
- **Event timestamps stay ISO-8601 UTC with `Z`.**

Day keys added so far (`startDay`/`endDay` = `storageDayOf(startDate/endDate)`, `null` when the instant is null):

| Endpoint | Object | New fields |
|---|---|---|
| `GET /api/users/me/enrollments` | each `enrollments[]` | `startDay`, `endDay` |
| `GET /api/admin/enrolled-clients`, `GET /api/admin/enrolled-clients/:id` | each row / the detail | `startDay`, `endDay` |
| `GET /api/admin/group-purchases`, `GET /api/admin/group-purchases/:id` | each group purchase | `startDay`, `endDay` |
| Questionnaire responses (`/me/questionnaires`, `/me/enrollments/:id/questionnaire`, coach / admin questionnaire views) | `enrollment` | `startDay`, `endDay` |
| Body Metrics responses (member / coach views) | `enrollment` | `startDay`, `endDay` |

`enrollDate` gets no day key: it is the purchase instant (cart checkout), not a plan day.

## Server-authoritative "today" endpoints

- `PUT/GET /api/users/me/daily-updates/today`: the literal `today` resolves to the member's day on the server.
- `POST /api/users/me/weekly-updates` may omit `reportDate` (or send `today`). `GET /me/weekly-updates/today` and `PUT/DELETE /me/weekly-updates/today/media/:slot` work the same way.
- An explicit date is still accepted for compatibility. It must equal the server's day for the member, else 409 as today (`DAILY_UPDATE_DAY_CLOSED` / `WEEKLY_UPDATE_DAY_CLOSED`, with `today` in the details).
- Intake (`PUT /me/food-log`) already resolves the day on the server. `day` is only a stale-screen check.

## Announcements

- Default (existing): `[startsAt, endsAt)` is one absolute window for everyone.
- **New schedule mode `localTime`:** the admin sets a local wall-clock window (e.g. `17:00`–`18:00`) plus a date range. It shows when the **member's** local time is inside the window on a date inside the range.
- Stored fields: `scheduleMode: 'absolute' | 'localTime'` and `localWindow { startDay, endDay, startTime, endTime }` (days `YYYY-MM-DD`, times `HH:mm`). Overnight windows (end before start) are refused.
- For `localTime`, the stored `startsAt` / `endsAt` are only an outer UTC envelope: start day + start time read as UTC, minus 14 h; end day + end time read as UTC, plus 12 h. That covers every zone from UTC+14 to UTC-12. Admin status (scheduled / live / ended) is computed from that envelope, so a `localTime` announcement can read "live" in the admin while it is not yet showing for a given member.
- Member-facing responses carry `endsAt` = the end of **today's** local window for that member, so the app hides the card when the window closes.
- `oncePerDay` frequency counts the member's own day for `localTime` announcements; `absolute` announcements keep the announcement's own `timezone` (IST by default).
- Priority, frequency, the max-3 limit, acknowledgement and dismissal rules are unchanged.
- There is no push or email infrastructure. This governs in-app display only.
