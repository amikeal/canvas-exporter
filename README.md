# canvas-exporter

Scheduled Canvas LMS course exports (`.imscc`) delivered to a **Google Shared Drive per
instructor**, running as Azure Functions. Companion to
[canvas-reader](https://github.com/amikeal/canvas-reader), which turns an `.imscc` into an
offline, read-only website. The two projects are independent.

During a Canvas outage an instructor opens **Shared drives → "Canvas Backups – Name (netid)"**,
downloads the latest export for a course, and opens it with canvas-reader.

> Status: prototype. Unit-tested against simulated Canvas/Google responses; not yet run
> against a real Canvas instance or Google Workspace, and the Bicep template has not been
> compiled (see [Verification status](#verification-status)).

## How it works

```
timer (weekly) ── scheduler ──▶ queue "harvest": {start, course} × N   (staggered)
                                   │
            harvest (queue trigger)│
   start    ── POST /courses/:id/content_exports (common_cartridge, skip_notifications)
   poll     ── GET export; re-enqueue with backoff (visibility delay) until exported/failed/timeout
   transfer ── teachers → login_id@domain → ensure Shared Drive + reader access
               stream .imscc  Canvas ─▶ Drive (resumable upload, 16 MiB chunks)
               copy server-side to co-teachers; keep newest N per course
   grades   ── (GRADES_ENABLED) read gradebook → CSV next to the export, for teachers
               who can see the whole roster; keep newest N CSVs per course
```

Drive layout: `Canvas Backups – Ada Lovelace (alovelace)` / `Fall 2026` /
`ETH 101 – Digital Ethics (12345)` / `2026-11-08 export 4711.imscc`
(and, with `GRADES_ENABLED`, `2026-11-08 grades 4711.csv` next to it)

- No conversion runs in the cloud; the export is streamed, never fully held in memory.
- Waiting is done with queue visibility delays, not long-running functions.
- Re-runs are idempotent: files are tagged with `canvasExportId`; an interrupted transfer
  reuses what was already stored instead of downloading again.
- Run outcomes (`started/exported/stored/failed/timeout/no-recipients`, bytes, SHA-256,
  recipients; `grades` = `stored/withheld`) go to the `runs` table; failing jobs land in the
  `harvest-poison` queue.

### Gradebook CSV (optional)

Canvas's own "Export gradebook" endpoint (`/courses/:id/gradebook_csv`) is a web route that
does not accept API tokens, so it cannot be used from a service without holding a browser
session. Instead the CSV is rebuilt from documented, read-only endpoints (assignment
groups, sections, student enrollments, `students/submissions`) in the layout of Canvas's
export:

- Student, ID, SIS User ID (when Canvas returns it), SIS Login ID, Section; one column per
  published, graded assignment in gradebook order; a "Points Possible" row; Current/Final
  Score (posted and unposted) and, with a grading scheme, the letter grades.
- `EX` = excused; `N/A` = no submission record, i.e. not assigned to that student
  (*inferred from Canvas creating a submission row for every assigned student*); empty =
  not graded; GPA-scale assignments show the grade.
- Active students only, whole-course totals (no grading-period split).
- **Not included:** assignment-group subtotals (not exposed by the API; not recomputed),
  custom gradebook columns, final-grade overrides.
- Every text cell a spreadsheet would evaluate (`=`, `+`, `-`, `@`, leading tab/CR) is
  prefixed with `'`. Stored as `text/csv` (UTF-8 with BOM), never converted to a Sheet.
- The CSV is read when the export finishes, so it can be a few minutes newer than the
  `.imscc`.

## Security model

| Concern | Control |
|---|---|
| Canvas credential | Dedicated service user in a custom account role; developer key with **enforced scopes** and OAuth refresh token (static token supported for testing only). Stored in Key Vault. |
| Canvas token exposure | Sent only to the configured HTTPS Canvas origin. Pagination links to other origins are refused. Download redirects are followed by hand: no token off-origin, none at all when the URL carries a `verifier`, never over plain HTTP. |
| Google credential | Refresh token of a **dedicated robot Workspace user** (`drive` scope). **No domain-wide delegation**: a leaked credential reaches only the robot's own drives. |
| Who can read backups | Only active `TeacherEnrollment`s, mapped `login_id` → `login_id@GOOGLE_DOMAIN`. IDs outside `[a-z0-9._-]` or addresses in other domains are rejected, not rewritten. Instructors are **readers**: they can't delete, edit or re-share. Drives are restricted to domain users and drive members. |
| Answer keys | `.imscc` exports always contain quiz answers (QTI). Access is limited to the course's teachers; put the robot in an OU that cannot share externally. |
| Student records (`GRADES_ENABLED`) | Off by default. Turning it on puts graded education records (FERPA) in every instructor drive: review against your records-retention schedule and data inventory first. Only teachers whose enrollment is not section-limited receive the CSV (unknown is treated as limited); section-limited teachers get the export only. The service user needs "view all grades" across the account; all gradebook calls are GETs and the developer key gains read-only scopes. Logs and the run table record counts, never names or scores. |
| Azure secrets | Key Vault (RBAC, purge protection) via Key Vault references; secrets are never in Bicep/deployment history. Storage has shared-key access disabled; the app uses its managed identity. FTP/SCM basic auth disabled. |
| Integrity | MD5 checked against Drive's; SHA-256 recorded; size checked against Canvas; payload must end in a ZIP end-of-central-directory record or it is discarded. |
| Retention | Older exports are moved to the drive's trash (recoverable for 30 days), and only files this tool created are ever touched. |

## Setup

### 1. Canvas

1. Create a service user (e.g. `svc-canvas-export`) and a custom **account role** with the
   minimum needed to list courses, export course content, list enrollments, and **view login
   IDs**. *Verify on a test instance which permission gates `content_exports` (likely
   "Course Content – view" plus "add/edit/delete").*
2. Create a **developer key** (API key) with **Enforce scopes** on, limited to:
   ```
   url:GET|/api/v1/accounts/:account_id/courses
   url:GET|/api/v1/courses/:id
   url:POST|/api/v1/courses/:course_id/content_exports
   url:GET|/api/v1/courses/:course_id/content_exports/:id
   url:GET|/api/v1/courses/:course_id/enrollments
   ```
   With `GRADES_ENABLED`, also:
   ```
   url:GET|/api/v1/courses/:course_id/assignment_groups
   url:GET|/api/v1/courses/:course_id/sections
   url:GET|/api/v1/courses/:course_id/students/submissions
   ```
   and the role additionally needs **Grades – view all grades** (and **SIS Data – read** for
   the SIS ID column).
3. Complete the OAuth2 authorization-code flow once **as the service user** to obtain a
   refresh token. Store `canvas-client-id`, `canvas-client-secret`, `canvas-refresh-token`
   in Key Vault (step 4).

### 2. Google Workspace

1. Create a robot user, e.g. `canvas-backups@example.edu`, in its own OU:
   - allowed to **create shared drives**;
   - external sharing **off**.
2. In a Google Cloud project owned by the institution, configure an **Internal** OAuth
   consent screen and create an OAuth client (Web application).
3. Sign in **as the robot** and authorize scope `https://www.googleapis.com/auth/drive`
   once (e.g. OAuth 2.0 Playground with "Use your own OAuth credentials"). Keep the
   refresh token for Key Vault.

### 3. Azure

```bash
az group create -n rg-canvas-exporter -l eastus2
cp infra/main.example.bicepparam infra/main.bicepparam   # edit values
az deployment group create -g rg-canvas-exporter -f infra/main.bicep -p infra/main.bicepparam
```

### 4. Secrets

Grant yourself *Key Vault Secrets Officer* on the vault, then load each secret **from a file
or prompt**, not as a command-line argument (avoids shell history and process listings):

```bash
az keyvault secret set --vault-name <vault> -n google-refresh-token -f ./google-refresh-token.txt
```

Names: `canvas-client-id`, `canvas-client-secret`, `canvas-refresh-token` (or `canvas-token`
when `canvasUseOAuth=false`), `google-client-id`, `google-client-secret`,
`google-refresh-token`. Delete the local files afterwards.

### 5. Deploy the code

```bash
scripts/ctr npm ci && scripts/ctr npm run build
func azure functionapp publish <functionAppName>      # or: az functionapp deployment …
```

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `CANVAS_BASE_URL` | – | Canvas origin (HTTPS) |
| `CANVAS_ACCOUNT_ID` | `1` | Root account |
| `CANVAS_TERM_IDS` | – | Comma-separated term ids (`117` or `sis_term_id:2026FA`) |
| `GOOGLE_DOMAIN` | – | Workspace domain for recipient addresses |
| `HARVEST_SCHEDULE` | `0 0 6 * * 0` | NCRONTAB, UTC |
| `RETENTION_COUNT` | `4` | Exports kept per course |
| `STARTS_PER_MINUTE` | `10` | Scheduler stagger |
| `POLL_INITIAL_DELAY_SEC` / `POLL_MAX_DELAY_SEC` | `120` / `1800` | Poll backoff |
| `EXPORT_TIMEOUT_SEC` | `21600` | Give up on an export after this |
| `DRIVE_NAME_PREFIX` | `Canvas Backups` | Shared Drive name prefix |
| `NOTIFY_INSTRUCTORS` | `false` | Email instructors when first added to their drive |
| `GRADES_ENABLED` | `false` | Also store a gradebook CSV next to each export (see above) |

## Development

Everything runs in an Apple `container` image with the repo bind-mounted:

```bash
scripts/ctr npm ci
scripts/ctr npm test
scripts/ctr npm run typecheck
```

Export one real course to a local folder (no Google needed). Secrets are forwarded by
name from your shell, never written on the command line:

```bash
export CANVAS_BASE_URL=https://canvas.example.edu GOOGLE_DOMAIN=example.edu
read -rs CANVAS_TOKEN && export CANVAS_TOKEN
CTR_ENV="CANVAS_BASE_URL CANVAS_TOKEN GOOGLE_DOMAIN" scripts/ctr npm run local -- --course 12345 --out out/backups
```

Use `--drive` (with the `GOOGLE_*` variables) instead of `--out` to exercise the Drive side.
Add `GRADES_ENABLED=true` (and to `CTR_ENV`) to also write the gradebook CSV.

## Verification status

- Unit tests cover:
  - Canvas paging, throttling (403 "Rate Limit Exceeded" and 429), token handling on redirects, and OAuth refresh.
  - Drive resumable chunking and MD5 checks, drive restrictions and permissions.
  - The pipeline stages, idempotent retries, retention, identity mapping and config validation.
  - The gradebook CSV layout and formula escaping, per-kind retention, and withholding from section-limited teachers.
- **Not yet verified:**
  - Against real Canvas: whether API-triggered exports include New Quizzes, and which role permissions are minimal.
  - The gradebook CSV against Canvas's own export of the same course (column order, `N/A` cells, totals).
  - Against real Google Drive.
  - The Bicep template, which has not been compiled. Run `az bicep build -f infra/main.bicep`.
- **Load:** bulk exports run as background jobs on Instructure's side. Agree the schedule and volume with Instructure before enabling all terms.
