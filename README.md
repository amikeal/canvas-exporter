# canvas-exporter

Scheduled Canvas LMS course exports (`.imscc`, plus an optional gradebook CSV) delivered to a
**Google Shared Drive per instructor**, running on **Google Cloud Run**. Companion to
[canvas-reader](https://github.com/amikeal/canvas-reader), which turns an `.imscc` into an
offline, read-only website. The two projects are independent.

During a Canvas outage an instructor opens **Shared drives → "Canvas Backups – Name (netid)"**,
downloads the latest export for a course, and opens it with canvas-reader.

> **Picking this project up?** Read [ARCHITECTURE.md](ARCHITECTURE.md) first: the design
> decisions and their reasons, rejected alternatives, and the ordered list of what still needs
> verifying.

> Status: prototype. Unit-tested against simulated Canvas, Google and GCP responses, and the
> container image starts and serves locally. Not yet deployed or run against a real Canvas
> instance, Google Workspace or GCP project, and the Terraform has not been validated
> (see [Verification status](#verification-status)).

## How it works

```
Cloud Scheduler (weekly) ──OIDC──▶ POST /schedule ──▶ queue "start": {start, course} × N
                                                         │  (rate-limited: STARTS_PER_MINUTE)
Cloud Tasks ──OIDC──▶ POST /task                         ▼
   start    ── POST /courses/:id/content_exports (common_cartridge, skip_notifications)
   poll     ── GET export; re-enqueue with backoff (scheduleTime) until exported/failed/timeout
   transfer ── teachers → login_id@domain → ensure Shared Drive + reader access
               stream .imscc  Canvas ─▶ Drive (resumable upload, 16 MiB chunks)
               copy server-side to co-teachers; keep newest N per course
   grades   ── (GRADES_ENABLED) read gradebook → CSV next to the export, for teachers
               who can see the whole roster; keep newest N CSVs per course
```

Drive layout: `Canvas Backups – Ada Lovelace (alovelace)` / `Fall 2026` /
`ETH 101 – Digital Ethics (12345)` / `2026-11-08 export 4711.imscc`
(and, with `GRADES_ENABLED`, `2026-11-08 grades 4711.csv` next to it)

- One Cloud Run service with two routes. Waiting is done with Cloud Tasks `scheduleTime`,
  never by holding a request open.
- The export is streamed, never fully held in memory, and never converted in the cloud.
- **Idempotent by construction:**
  - Tasks have deterministic names, so a duplicate enqueue is dropped.
  - Files are tagged with the Canvas export id and kind, so an interrupted transfer reuses
    what was stored instead of downloading again.
  - A Firestore lease stops a retried task racing an attempt that is still uploading.
- Outcomes go to Firestore `runs/{courseId}_{runId}`:
  - `status` is `started`, `exported`, `stored`, `failed`, `timeout` or `no-recipients`.
  - `grades` is `stored`, `withheld` or `failed`.
  - Also recorded: bytes, SHA-256 and recipients.
- Cloud Tasks has no dead-letter queue, so the last failed attempt is written to the run
  record and logged as `job failed permanently`, which drives an alert.

### Why GCP rather than Azure

Uploading to Drive is the bulk of the traffic.

- From Azure it is billed as internet egress.
- [GCP network pricing](https://cloud.google.com/vpc/network-pricing) lists data transfer
  "to specific Google products such as … Google Drive" at **no charge**, **but that table is
  scoped to Compute Engine VMs, GKE nodes and App Engine flexible VMs**.
- [Cloud Run pricing](https://cloud.google.com/run/pricing) bills outbound internet transfer
  at network rates and does not mention Google products.
- Treat free egress from Cloud Run as **unconfirmed** until the
  [billing pilot](#billing-pilot-egress-to-drive) shows it.
- If Cloud Run turns out to be billed, the same image runs on GKE Autopilot or a Compute
  Engine worker, which that table does cover.

### Gradebook CSV (optional)

Canvas's own "Export gradebook" endpoint (`/courses/:id/gradebook_csv`) is a web route that
does not accept API tokens, so it cannot be used from a service without holding a browser
session. Instead the CSV is rebuilt from documented, read-only endpoints in the layout of
Canvas's export. The endpoints are assignment groups, sections, student enrollments and
`students/submissions`.

- **Columns:**
  - Student, ID, SIS User ID (when Canvas returns it), SIS Login ID, Section.
  - One column per published, graded assignment, in gradebook order.
  - A "Points Possible" row.
  - Current/Final Score (posted and unposted) and, with a grading scheme, the letter grades.
- **Cell values:**
  - `EX` = excused.
  - `N/A` = no submission record, i.e. not assigned to that student (*inferred from Canvas
    creating a submission row for every assigned student*).
  - Empty = not graded.
  - GPA-scale assignments show the grade.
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
| Canvas credential | Dedicated service user in a custom account role. Developer key with **enforced scopes** and an OAuth refresh token (static token for testing only). Stored in Secret Manager. |
| Canvas token exposure | Sent only to the configured HTTPS Canvas origin. Pagination links to other origins are refused. Download redirects are followed by hand: no token off-origin, none at all when the URL carries a `verifier`, never over plain HTTP. |
| Google credential | **Default:** refresh token of a **dedicated robot Workspace user** (`drive` scope), stored in Secret Manager. **No domain-wide delegation**, so a leaked credential reaches only the robot's own drives. **Optional:** `GOOGLE_AUTH_MODE=service-account` uses the runtime service account's short-lived tokens and stores no Google secret at all (see [Keyless Drive auth](#keyless-drive-auth)). |
| Reaching the service | Cloud Run ingress is **internal**. Only Cloud Scheduler and Cloud Tasks in the same project can call it, through its default `run.app` URL. Only the invoker service account holds `run.invoker`, presenting an OIDC token for the service's custom audience. Nothing is reachable from the internet. Job bodies are still shape-checked before use (64 KiB limit). |
| GCP identities | **Runtime SA:** enqueue on its two queues, read/write on its own Firestore database (IAM condition), read its own secrets, and act as the invoker SA only to attach its token to tasks. **Invoker SA:** `run.invoker` on this service only. No keys exist for either. |
| Secrets | Created empty by Terraform. Values are added out of band, so they never appear in state, plans or the image. Cloud Run injects them as env vars. |
| Who can read backups | Only active `TeacherEnrollment`s, mapped `login_id` → `login_id@GOOGLE_DOMAIN`. IDs outside `[a-z0-9._-]` or addresses in other domains are rejected, not rewritten. Instructors are **readers**: they can't delete, edit or re-share. Drives are restricted to domain users and drive members. |
| Answer keys | `.imscc` exports always contain quiz answers (QTI). Access is limited to the course's teachers; put the robot in an OU that cannot share externally. |
| Student records (`GRADES_ENABLED`) | Off by default. Turning it on puts graded education records (FERPA) in every instructor drive: review against your records-retention schedule and data inventory first. Only teachers whose enrollment is not section-limited receive the CSV (unknown is treated as limited); section-limited teachers get the export only. The service user needs "view all grades" across the account; all gradebook calls are GETs and the developer key gains read-only scopes. Logs and run records hold counts, never names or scores. |
| Image | Distroless Node 22, non-root (uid 65532), no shell. Built without npm install scripts. Pin base images and the deployed image by digest. |
| Integrity | MD5 checked against Drive's; SHA-256 recorded; size checked against Canvas; payload must end in a ZIP end-of-central-directory record or it is discarded. |
| Retention | Older files are moved to the drive's trash (recoverable for 30 days), and only files this tool created are ever touched. |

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
   refresh token. Keep the client id, client secret and refresh token for step 5.

### 2. Google Workspace

1. Create a robot user, e.g. `canvas-backups@example.edu`, in its own OU:
   - allowed to **create shared drives**;
   - external sharing **off**.
2. In the GCP project, configure an **Internal** OAuth consent screen and create an OAuth
   client (Web application).
3. Sign in **as the robot** and authorize scope `https://www.googleapis.com/auth/drive` once
   (e.g. OAuth 2.0 Playground with "Use your own OAuth credentials"). Keep the refresh token
   for step 5.

Skip steps 2–3 if the [keyless test](#keyless-drive-auth) passes and you deploy with
`google_auth_mode = "service-account"`.

### 3. Build the image

Cloud Build produces the `linux/amd64` image Cloud Run needs:

```bash
gcloud builds submit --config deploy/cloudbuild.yaml \
  --substitutions _IMAGE=us-east4-docker.pkg.dev/PROJECT/REPO/canvas-exporter:$(git rev-parse --short HEAD)
```

Note the resulting digest and deploy by digest (`…/canvas-exporter@sha256:…`). For
releases, also pin the two `FROM` images in `deploy/Containerfile` by digest.

### 4. Infrastructure

```bash
cd terraform
cp terraform.tfvars.example terraform.tfvars   # edit; no secrets in here
terraform init                                 # configure your state backend in versions.tf first
terraform plan
terraform apply
```

The identity running Terraform needs `iam.serviceAccounts.actAs` on the invoker service
account (to create the Scheduler job with its token), plus the usual admin roles for the
resources above.

Queue names cannot be reused for about 7 days after deletion, so avoid destroying and
re-creating them casually.

### 5. Secrets

Add a version to each secret listed in the `secrets_to_fill` output, **from a file**, not
as a command-line argument (avoids shell history and process listings):

```bash
gcloud secrets versions add canvas-exporter-canvas-refresh-token --data-file=./canvas-refresh-token.txt
```

Delete the local files afterwards. Cloud Run reads `latest` when an instance starts. After
rotating a secret, deploy a new revision (`terraform apply`, or
`gcloud run services update canvas-exporter --region REGION --update-labels rotated=$(date +%s)`).

### 6. First run

```bash
gcloud scheduler jobs run canvas-exporter-harvest --location REGION
```

Then watch the following:
- **Cloud Run logs:** filter `jsonPayload.message="export stored"`.
- **Queue depth:** `gcloud tasks queues describe canvas-exporter-work --location REGION`.
- **Firestore:** the `runs` collection in the `canvas-exporter` database.

Start with a single small term in `canvas_term_ids`.

## Billing pilot: egress to Drive

Before enabling every term, measure:

1. Make sure the Cloud Billing **detailed (resource-level) export to BigQuery** is on.
2. Run one term, or a handful of large courses, through the deployed service. Total the
   bytes moved from the `runs` collection (`bytes` × number of recipients is an upper bound;
   co-teacher copies are server-side and move no data).
3. A day later, query the export for network SKUs billed to the Cloud Run service:
   ```sql
   SELECT sku.description, SUM(usage.amount_in_pricing_units) AS units, SUM(cost) AS cost
   FROM `BILLING_PROJECT.BILLING_DATASET.gcp_billing_export_resource_v1_XXXXXX`
   WHERE project.id = 'PROJECT' AND service.description = 'Cloud Run'
     AND usage_start_time >= TIMESTAMP('YYYY-MM-DD')
   GROUP BY 1 ORDER BY cost DESC
   ```
   *Exact SKU wording varies; look for internet data transfer / egress lines.*
4. If those lines account for the uploaded volume, Cloud Run egress to Drive is billed.
   In that case, run the same image on GKE Autopilot or a Compute Engine worker, or ask your
   Google account team.

## Keyless Drive auth

`google_auth_mode = "service-account"` removes the last stored Google credential, **if** a
service account can do what the robot user does. Test it in your Workspace before switching:

1. Can the runtime service account create a Shared Drive (`drives.create`), and is it its
   organizer? Some Workspace policies only let users create shared drives.
2. With `restrictions.domainUsersOnly = true` set, can the service account (not a domain
   user) still upload to and manage that drive?
3. Can it add a domain user as `reader`?
4. Does the Cloud Run metadata server issue a token with the `drive` scope for it?
   (*Expected, not verified.*)

To test, run the local runner with `GOOGLE_AUTH_MODE=service-account`, `--drive`, and
Application Default Credentials that impersonate the runtime SA
(`gcloud auth application-default login --impersonate-service-account=…`). Its Shared
Drives are owned by the organization, not by the service account.

If any step fails, keep `refresh-token`. Domain-wide delegation would also work but lets
the credential act as any user; this design avoids it on purpose.

## Operations

| Task | How |
|---|---|
| Pause | `gcloud scheduler jobs pause canvas-exporter-harvest`; to stop in-flight work too, `gcloud tasks queues pause canvas-exporter-start` (and `-work`) |
| Find failures | Firestore `runs` where `status == "failed"` or `grades == "failed"`; logs `jsonPayload.message="job failed permanently"` (alerted) |
| Re-run a course | Local runner with `--drive` and the production settings (finds the existing drive by name), or wait for the next weekly run |
| Re-run everything | `gcloud scheduler jobs run canvas-exporter-harvest`; already-stored exports are not re-downloaded |
| Very large courses | A transfer must finish within Cloud Tasks' 30-minute HTTP deadline. The handler gives up a minute before it, so a transfer that never fits ends `failed` with "abandoned before the request timeout" in `detail`. If that happens, move the transfer step to a Cloud Run job |

## Settings

Set by Terraform; listed for the local runner and troubleshooting.

| Setting | Default | Meaning |
|---|---|---|
| `CANVAS_BASE_URL` | – | Canvas origin (HTTPS) |
| `CANVAS_ACCOUNT_ID` | `1` | Root account |
| `CANVAS_TERM_IDS` | – | Comma-separated term ids (`117` or `sis_term_id:2026FA`) |
| `CANVAS_CLIENT_ID` / `CANVAS_CLIENT_SECRET` / `CANVAS_REFRESH_TOKEN` | – | Canvas OAuth (secrets); or `CANVAS_TOKEN` |
| `GOOGLE_DOMAIN` | – | Workspace domain for recipient addresses |
| `GOOGLE_AUTH_MODE` | `refresh-token` | or `service-account` (keyless) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REFRESH_TOKEN` | – | Robot user OAuth (secrets; refresh-token mode only) |
| `RETENTION_COUNT` | `4` | Files of each kind kept per course |
| `STARTS_PER_MINUTE` | `10` | Scheduler stagger (also the start queue's rate limit) |
| `POLL_INITIAL_DELAY_SEC` / `POLL_MAX_DELAY_SEC` | `120` / `1800` | Poll backoff |
| `EXPORT_TIMEOUT_SEC` | `21600` | Give up on an export after this |
| `DRIVE_NAME_PREFIX` | `Canvas Backups` | Shared Drive name prefix |
| `NOTIFY_INSTRUCTORS` | `false` | Email instructors when first added to their drive |
| `GRADES_ENABLED` | `false` | Also store a gradebook CSV next to each export |
| `GCP_PROJECT` / `GCP_LOCATION` | – | Project and region of the queues |
| `TASKS_START_QUEUE` / `TASKS_WORK_QUEUE` | – | Queue names |
| `SERVICE_URL` | – | This service's `run.app` origin (task target) |
| `TASKS_INVOKER_SA` / `TASKS_AUDIENCE` | – | OIDC identity and audience for tasks |
| `TASK_MAX_ATTEMPTS` | `8` | Must equal the queues' `max_attempts` |
| `TASK_DISPATCH_DEADLINE_SEC` | `1800` | Cloud Tasks HTTP maximum |
| `LEASE_SEC` | `2100` | Transfer/grades lease; longer than the request timeout |
| `FIRESTORE_DATABASE` | `(default)` | Terraform sets `canvas-exporter` |

The weekly schedule is the Cloud Scheduler job's `schedule` (Terraform `schedule`, 5-field
cron, default Sundays 06:00 UTC).

## Development

Everything runs in an Apple `container` image with the repo bind-mounted:

```bash
scripts/ctr npm ci
scripts/ctr npm test
scripts/ctr npm run typecheck
```

Export one real course to a local folder (no Google or GCP needed). Secrets are forwarded by
name from your shell, never written on the command line:

```bash
export CANVAS_BASE_URL=https://canvas.example.edu GOOGLE_DOMAIN=example.edu
read -rs CANVAS_TOKEN && export CANVAS_TOKEN
CTR_ENV="CANVAS_BASE_URL CANVAS_TOKEN GOOGLE_DOMAIN" scripts/ctr npm run local -- --course 12345 --out out/backups
```

Use `--drive` (with the `GOOGLE_*` variables) instead of `--out` to exercise the Drive side.
Add `GRADES_ENABLED=true` (and to `CTR_ENV`) to also write the gradebook CSV. The local
runner uses in-memory queue and state, so it touches neither Cloud Tasks nor Firestore.

**Building the image locally:** the Apple `container` builder's network can't resolve DNS on
some hosts, so `RUN npm ci` may fail there. Cloud Build is unaffected.

**Dependency notes** (`npm audit`, November 2026):
- Moderate advisories in `glob`/`minimatch`, reached through `rimraf` inside Google's
  `gaxios`/`google-gax`. They can't be fixed without overriding a parent's pin, and that path
  is not used at runtime.
- Dev-only advisories in `vitest`; the fix is a major upgrade.

## Verification status

- **Unit tests (104) cover:**
  - Canvas paging, throttling (403 "Rate Limit Exceeded" and 429), token handling on
    redirects, and OAuth refresh.
  - Drive resumable chunking and MD5 checks, drive restrictions and permissions.
  - The pipeline stages, idempotent retries, retention, identity mapping and config
    validation.
  - The gradebook CSV layout and formula escaping, per-kind retention, and withholding from
    section-limited teachers.
  - Cloud Tasks requests (naming, OIDC, routing, ALREADY_EXISTS) and the HTTP handlers
    (Scheduler run ids, final-attempt failure recording, the job time limit, malformed bodies).
  - Lease semantics, against an in-memory store and a fake Firestore client.
- **Checked by hand:**
  - The server starts, routes requests, drains on SIGTERM and exits on bad config.
  - The runtime image (distroless, uid 65532) starts and serves; its build-stage commands
    were run separately (see Development).
- **Not yet verified:**
  - `terraform validate` / `plan`, and a real deployment: ingress plus Cloud Tasks and
    Scheduler with a custom audience, and the Firestore IAM condition.
  - Firestore transactions against the real service (only a serial fake was used).
  - Against real Canvas: whether API-triggered exports include New Quizzes, and which role
    permissions are minimal.
  - The gradebook CSV against Canvas's own export of the same course.
  - Against real Google Drive.
  - Egress pricing: run the [billing pilot](#billing-pilot-egress-to-drive).
  - Keyless Drive auth: run the [keyless test](#keyless-drive-auth).
- **Load:** bulk exports run as background jobs on Instructure's side. Agree the schedule and
  volume with Instructure before enabling all terms.
