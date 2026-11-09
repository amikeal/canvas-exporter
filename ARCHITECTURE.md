# canvas-exporter: architecture, decisions and handoff

This document records **why** the system is shaped the way it is: what was decided, by whom,
what was considered and rejected, and what is still unverified. It is written for the team (or
coding agent) that picks the project up for testing, completion and deployment.

`README.md` is the operator's guide: setup, settings, runbook. This file is the design record.
Where they overlap, the README carries the procedure and this file the reasoning.

Status at handoff (November 2026): working prototype, **never deployed**, never run against
real Canvas, Google Workspace or GCP. See [§9](#9-verification-status-and-open-questions).

---

## 1. Purpose and context

**Problem.** When Canvas LMS is unavailable, faculty lose access to their course materials.
The institution wants every instructor to always have a recent, self-contained copy of each
of their courses that works without Canvas.

**Two independent projects solve this:**

| Project | Role | Where |
|---|---|---|
| [canvas-reader](https://github.com/amikeal/canvas-reader) | Turns a Canvas course export (`.imscc`) into a static, read-only, Canvas-looking website, entirely in the browser. | Single-file web app; deployed on Netlify (canvas-reader.netlify.app). |
| **canvas-exporter** (this repo) | Weekly, unattended: asks Canvas to export every course in the selected terms, then stores each `.imscc` in a Google Shared Drive belonging to each of the course's teachers. | Google Cloud Run. |

During an outage an instructor opens *Shared drives → "Canvas Backups – Name (netid)"*,
downloads the latest export of a course, and opens it in canvas-reader.

**Decision (project owner): the two projects stay completely independent.** They are separate
repositories with no shared code, so either can be maintained, replaced or handed off on its
own. canvas-exporter does no conversion; canvas-reader needs no server.

---

## 2. Requirements and constraints

Decided by the project owner unless marked *(implementation)*:

1. **Source:** the Canvas **Content Exports API**, `export_type=common_cartridge`. One
   `.imscc` per course per run.
2. **Output:** **`.imscc` only.** No conversion to HTML in the cloud; the instructor converts it
   locally with canvas-reader when needed.
3. **Destination:** a **Google Shared Drive per instructor**. A `CANVAS_BACKUPS` folder in each
   instructor's My Drive was considered and rejected ([§7](#7-alternatives-considered-and-rejected)).
4. **Recipients:** **teachers only**, meaning active `TeacherEnrollment`s. TAs and designers do
   not receive backups.
5. **Identity mapping:** Canvas `login_id` + the Workspace domain → Google address
   (`login_id@GOOGLE_DOMAIN`). *Whether login_id equals the Google username at the
   institution is unconfirmed.*
6. **Serverless**, scheduled, unattended.
7. **Optional gradebook CSV** next to each export, added later at the owner's request. **Off by
   default** *(implementation, accepted by owner)*.
8. **Cloud platform: Google Cloud.** The first build used Azure; the owner moved it to GCP
   ([§6.1](#61-azure--gcp)).
9. **Owner's standing engineering constraints** (from their global instructions; keep
   following them):
   - Security-conscious defaults: no hardcoded secrets, nothing secret in logs, fixtures or
     commits; scrutinize trust boundaries.
   - Builds, tests and dev servers run **in a container**, not on the host. Apple `container`
     CLI preferred; see `scripts/ctr`.
   - Small, reviewable commits; propose a plan before non-trivial changes.
   - Mark inferences as inferences; ask when a decision is load-bearing.

---

## 3. System overview

```
Cloud Scheduler (weekly, OIDC) ──▶ POST /schedule
                                     │ list published courses in CANVAS_TERM_IDS
                                     ▼
                         Cloud Tasks queue "<svc>-start"  (rate-limited: STARTS_PER_MINUTE)
                                     │
Cloud Tasks (OIDC) ──▶ POST /task ───┤
   start    POST /api/v1/courses/:id/content_exports  (common_cartridge, skip_notifications)
   poll     GET export; re-enqueue with exponential backoff until exported / failed / timeout
   transfer teachers → login_id@domain → ensure Shared Drive + reader permission
            stream Canvas download ─▶ Drive resumable upload (16 MiB chunks), once;
            server-side copy to co-teachers; prune to RETENTION_COUNT
   grades   (GRADES_ENABLED) gradebook via read-only APIs → CSV → same folders
                                     │
                         Cloud Tasks queue "<svc>-work"   (concurrency-capped)

State: Firestore database "canvas-exporter":  drives/{canvasUserId}
                                              runs/{courseId}_{runId}
                                              leases/{courseId}-{exportId}-{kind}
Secrets: Secret Manager → Cloud Run env vars
```

### 3.1 Code map

| Path | Responsibility | Platform-specific? |
|---|---|---|
| `src/pipeline.ts` | Job types, `scheduleRun`, `handleJob` (start/poll/transfer/grades), `parseJob`, leases, ZIP trailer check | No; everything injected |
| `src/canvas.ts` | Canvas REST client: courses, exports, teachers (with section-limit flag), gradebook data, guarded downloads | No |
| `src/google.ts` | Drive v3 client (Shared Drives, permissions, resumable upload) + refresh-token auth | No |
| `src/gradebook.ts` | Gradebook CSV builder (Canvas layout, formula escaping) | No |
| `src/sink.ts` | `BackupSink`: `DriveSink` (production) and `LocalSink` (local runner) | No |
| `src/names.ts`, `src/identity.ts` | Drive/folder/file naming; login_id → email validation | No |
| `src/http.ts` | fetch with retries, Retry-After, Canvas throttling signal | No |
| `src/config.ts` | Env parsing/validation; never echoes values | No |
| `src/queue.ts` | `JobQueue`: `CloudTasksQueue` (REST), `MemoryQueue` | Cloud Tasks |
| `src/state.ts` | `StateStore`: `FirestoreState`, `MemoryState` | Firestore |
| `src/adc.ts` | Application Default Credentials token sources | GCP |
| `src/runtime.ts`, `src/server.ts`, `src/main.ts` | Cloud Run wiring, HTTP routes, startup | Cloud Run |
| `src/local.ts` | One-course runner (in-memory queue/state; `--out` or `--drive`) | No |
| `deploy/` | Production Containerfile (distroless) and Cloud Build config | — |
| `terraform/` | All GCP resources | GCP |

**Design rule:** the pipeline and clients stay platform-neutral. Only `queue.ts`, `state.ts`,
`adc.ts`, `runtime.ts`, `server.ts`, `main.ts` and `terraform/` know about GCP. This made the
Azure → GCP port about 200 lines plus infrastructure, and keeps a move to GKE or a VM cheap.

---

## 4. Key design decisions

### 4.1 Storage layout and ownership

- One Shared Drive per instructor: `"<DRIVE_NAME_PREFIX> – <Name> (<email local part>)"`.
  The local part keeps names unique when two instructors share a display name.
- Inside: `<Term>/<CODE – Course name (courseId)>/<YYYY-MM-DD> export <exportId>.imscc`,
  plus `<YYYY-MM-DD> grades <exportId>.csv` when grades are enabled.
- Drives are created by the service identity (robot user by default), which is the organizer.
  Instructors are added as **reader**, so they can't delete, edit or re-share. Drive
  restrictions are `domainUsersOnly` and `driveMembersOnly`.
- Drive creation uses a deterministic `requestId` derived from the Canvas user id (409 →
  look up by name), so it is idempotent. The drive map is kept in Firestore `drives/`; reader
  membership is re-checked every run so manual removals self-heal.
- Every file this tool writes carries Drive `appProperties`:
  `canvasCourseId`, `canvasExportId`, `canvasFileKind` (`export` | `grades`). Untagged legacy
  files count as `export`. **Retention and duplicate checks only ever consider tagged files**,
  so instructors' or admins' own files in those folders are never touched. Each kind keeps its
  own `RETENTION_COUNT`. Pruned files go to the drive's trash (30-day recovery), never hard
  delete.

### 4.2 Job pipeline and waiting

- Four stages, each a small HTTP-triggered job. Waiting (Canvas builds exports in the
  background, minutes to hours) is done by enqueuing the next `poll` with a future
  `scheduleTime`, with exponential backoff (120 s → 1800 s), never by holding a request open.
  Exports still unfinished after `EXPORT_TIMEOUT_SEC` (6 h) are recorded as `timeout`.
- Starts are staggered (`STARTS_PER_MINUTE`) and the start queue is rate-limited, to spread
  load on Instructure's export workers. **Agree volume with Instructure before enabling all
  terms.**
- Grades run as a **separate job after transfer succeeds**, so a gradebook failure is retried
  on its own and never re-downloads the export.
- The download is streamed straight into the Drive resumable upload and is never fully held in
  memory. For co-taught courses it is uploaded once and copied server-side to the other
  teachers' drives.

### 4.3 Idempotency: three layers

1. **Task names.** `taskId(job)` is a hash-prefixed deterministic name per job (stage, run,
   course, export, poll attempt). Cloud Tasks rejects a duplicate name with `409
   ALREADY_EXISTS`, which is treated as success. The `/schedule` run id derives from
   `X-CloudScheduler-ScheduleTime`, so a re-delivered Scheduler call produces the same names.
   *Caveat: Cloud Tasks only remembers names for about an hour after a task runs.*
2. **File tags.** Before downloading, transfer looks for an already-stored file with the same
   export id and kind in any recipient folder. It reuses that file and only copies to the
   missing recipients.
3. **Leases.** Transfer and grades hold a Firestore lease `{courseId}-{exportId}-{kind}`
   (transactional read-check-write, TTL `LEASE_SEC` = 35 min). This closes the race in
   [§4.4](#44-failure-handling-and-time-limits): a retried task while the first attempt is
   still uploading.

### 4.4 Failure handling and time limits

- Cloud Tasks retries any non-2xx response with backoff (60 s → 30 min), up to
  `task_max_attempts` (8). **Cloud Tasks has no dead-letter queue.** On the last attempt
  (`X-CloudTasks-TaskRetryCount + 1 >= TASK_MAX_ATTEMPTS`) the handler writes `failed` to the
  run record and returns 200. A log-based metric on
  `jsonPayload.message="job failed permanently"` drives an alert. `TASK_MAX_ATTEMPTS` and the
  queues' `max_attempts` **must stay equal**; Terraform sets both from one variable.
- **Cloud Tasks HTTP dispatch deadline is at most 30 minutes**, and the Cloud Run timeout is
  set to match. If a request is cut off, the handler's catch block never runs, so a
  final-attempt task would vanish. The handler therefore stops waiting at
  `deadline − 60 s` and treats the job as failed. The abandoned work may continue in the
  background and keeps its lease until it finishes.
- **Known limit:** a transfer that cannot finish in about 29 minutes (a very large export or
  slow Drive throughput) will always fail. The remedy, not implemented, is to move the
  transfer step to a **Cloud Run job**, which can run for hours.
- Malformed task bodies are logged and acknowledged (200); retrying can't fix them.
- Configuration is validated at startup. A bad setting exits the process, so the revision
  never becomes ready and the deploy fails visibly instead of jobs failing later.

### 4.5 Integrity

- Upload MD5 is compared with Drive's `md5Checksum` (mismatch → trash + error). SHA-256 is
  recorded in the run record.
- The size is checked against Canvas's reported size.
- The payload must end in a ZIP end-of-central-directory record, which catches an HTML login
  page served instead of the export. On failure the stored file is discarded.
  - Canvas writes ZIP64 extras without a ZIP64 EOCD record (learned in canvas-reader). The
    plain EOCD record is still present, so this check works.
- The grades CSV is checked for byte length after upload.

### 4.6 Gradebook CSV

**Finding (verified in `instructure/canvas-lms` source): Canvas's "Export gradebook" cannot be
called from a service.**
- `POST /courses/:id/gradebook_csv` is declared at `config/routes.rb:253`, before the
  `ApiRouteSet::V1` block, so it is a web route, not `/api/v1`.
- Web routes accept bearer tokens only if the controller overrides `token_auth_allowed?`
  (default `false` in `lib/authentication_methods.rb`), and `GradebookCsvsController` doesn't.
- Using it would mean holding a logged-in browser session (password/SSO/MFA plus CSRF token)
  for the service user. Rejected.

**Chosen:** rebuild the CSV from documented, read-only endpoints:
- `assignment_groups?include[]=assignments`
- `sections`
- `enrollments?type[]=StudentEnrollment&state[]=active` (whole-course grades)
- `students/submissions?student_ids[]=all&enrollment_state=active`

The layout follows Canvas's `lib/gradebook_exporter.rb`:
- Published assignments only, excluding the `not_graded` and `wiki_page` submission types,
  in assignment-group then assignment position order.
- Cell values:
  - `EX` = excused.
  - `N/A` = no submission row, i.e. not assigned (*inferred from Canvas creating submission
    rows for every assigned student*).
  - GPA-scale assignments show the letter grade.
- A "Points Possible" row, then current/final scores (posted and unposted) and letter grades
  when a grading scheme exists.

**Omitted on purpose:** assignment-group subtotals (not in the API; re-implementing Canvas's
grade calculator was rejected), custom columns, final-grade overrides, grading-period splits.

**Spreadsheet formula injection:** every text cell starting with `=`, `+`, `-`, `@` (after
whitespace) or a tab/CR gets a leading `'`. Canvas itself only escapes student names starting
with `=`. The file is stored as `text/csv` with a BOM and never converted to a Sheet.

**Access, decided:** only teachers whose enrollments are **not** limited to their own sections
get the CSV; unknown counts as limited. Section-limited teachers still get the export. Per-
section CSVs for them were deferred.

### 4.7 Authentication and secrets

| Credential | Mechanism | Notes |
|---|---|---|
| Canvas | Developer key with **enforced scopes** + OAuth refresh token for a dedicated service user (`CanvasOAuth`); static token supported for testing | Refresh tokens because enforced-scope access tokens expire in about an hour. Scopes listed in the README. |
| Google Drive (default) | Refresh token of a **dedicated robot Workspace user**, `drive` scope | **No domain-wide delegation**, so a leaked credential reaches only the robot's drives. |
| Google Drive (optional) | `GOOGLE_AUTH_MODE=service-account`: the Cloud Run service account's own short-lived tokens; no Google secret at all | **Unverified**: can a service account create and manage Shared Drives restricted to domain users? Test procedure in the README. |
| GCP APIs (Tasks, Firestore) | Runtime service account through the metadata server | No keys anywhere. |

**Canvas token hygiene:**
- Sent only to the configured HTTPS origin.
- Pagination `Link` headers to other origins are refused.
- Download redirects are followed by hand: the token is attached only on the Canvas origin,
  **never** when the URL carries a one-time `verifier`, and never over plain HTTP.
- Error messages and logs carry URL paths only, never query strings (signed URLs).

Secrets are created empty by Terraform and filled out of band (`gcloud secrets versions add
--data-file`), so values never enter state, plans, images or shell history.

### 4.8 Network exposure and GCP IAM

- Cloud Run ingress is **internal**. Google's ingress docs confirm Cloud Scheduler and Cloud
  Tasks in the same project can still reach the default `run.app` URL.
- The service uses a **custom OIDC audience** (`service_name`) rather than its URL.
- **Invoker SA:** `run.invoker` on this service only. Cloud Scheduler and Cloud Tasks present
  its token.
- **Runtime SA:**
  - `cloudtasks.enqueuer` on the two queues.
  - `datastore.user` conditioned to the `canvas-exporter` database.
  - `secretAccessor` on its own secrets.
  - `serviceAccountUser` on the invoker SA (needed to attach the OIDC token to tasks).
- Task bodies are still shape-checked (`parseJob`) before any field reaches a Canvas URL or
  Drive path. Bodies over 64 KiB are refused.
- The task target URL is the deterministic `https://<svc>-<projectNumber>.<region>.run.app`,
  computed in Terraform to avoid a self-reference cycle.

### 4.9 Data sensitivity

- **Quiz answer keys:** `.imscc` exports always contain them (QTI). They go only to the
  course's teachers.
- **Student records:** with `GRADES_ENABLED` the drives hold FERPA-covered education records.
  Turning it on is a records-management decision: review the retention schedule and data
  inventory first. The Canvas role also needs "Grades – view all grades" account-wide.
- **Logs** hold ids, counts, sizes and hashes only, never student names, scores or
  credentials. Keep it that way.

### 4.10 Build and supply chain

- Production image (`deploy/Containerfile`):
  - Multi-stage build with `npm ci --ignore-scripts` (no dependency needs an install script).
  - Runtime is distroless `nodejs22-debian12:nonroot` (uid 65532, no shell).
  - **Pin both base images and the deployed image by digest** for releases.
- Cloud Build builds the `linux/amd64` image Cloud Run needs. Local Apple-silicon builds are
  arm64.
- Dependencies are deliberately few: `@google-cloud/firestore` (transactions) and
  `google-auth-library` (ADC). Cloud Tasks is one REST call through the shared retry layer,
  so there is no client library for it.
- Known `npm audit` items at handoff:
  - Moderate advisories in `glob`/`minimatch`, reached via `rimraf` inside Google's
    `gaxios`/`google-gax`. They can't be fixed without overriding a parent's pin, and that
    code path is not used at runtime.
  - Dev-only advisories in `vitest` (fixed in a major upgrade).
  - Re-check these at handoff.

---

## 5. Data model

**Job** (`src/pipeline.ts`; validated by `parseJob`):

```ts
{ stage: 'start';    runId; course }
{ stage: 'poll';     runId; course; exportId; startedAt; attempt }
{ stage: 'transfer'; runId; course; exportId }
{ stage: 'grades';   runId; course; exportId; exportedAt }
// course = { id, name, code, term? }   runId = YYYYMMDDTHHMMSSZ
```

**Firestore** (database `canvas-exporter`):
- `drives/{canvasUserId}`: `{ driveId, email, name }`.
- `runs/{courseId}_{runId}`, merged per stage:
  - `status`: `started | exported | stored | failed | timeout | no-recipients`.
  - `grades`: `stored | withheld | failed`.
  - Also `exportId`, `detail`, `gradesDetail`, `bytes`, `sha256`, `recipients`, `updatedAt`.
- `leases/{courseId}-{exportId}-{kind}`: `{ holder, expires }`.

**Drive appProperties:** `canvasCourseId`, `canvasExportId`, `canvasFileKind`.

---

## 6. History of major changes

### 6.1 Azure → GCP

**First build (commits `e54555e`…`2164efa`):**
- Azure Functions (Flex Consumption, Node), a Storage queue that re-enqueued itself with
  visibility delays, Table Storage and Key Vault references.
- Bicep, with shared-key access disabled and managed identity.
- Durable Functions was rejected as unnecessary for a linear four-stage flow.

**Why it moved (decided by project owner):**
- **Egress cost.** Uploading every export to Drive is the bulk of the traffic. On Azure it's
  billed internet egress (about $0.08–0.09/GB after a small free tier). At this university's
  number of courses and instructors that is "a very real determination". The worked example
  used 3,000 courses × 200 MB weekly ≈ 2.6 TB/month; measure real export sizes before relying
  on any estimate.
- **Governance parity.** The institution's GCP environment is well-governed, equivalent to
  Azure, and hosts more critical applications than Azure does.
- **The accepted cost:** the team expected to maintain this, the Canvas administration team,
  knows Azure better. Mitigations:
  - Platform-neutral application code.
  - A small GCP footprint: one service, two queues, one Scheduler job, one database, a few
    secrets.
  - A Terraform module and runbook.

**Analysis that informed it:**
- Network latency to Google APIs was judged irrelevant. Export generation dominates, and
  Canvas itself sits on AWS, so neither cloud is closer.
- Keyless Google auth turned out **not** to depend on GCP: Workload Identity Federation from an
  Azure managed identity would also work. The deciding factor was cost.
- **Egress caveat, important:** GCP's network pricing page lists data transfer "to specific
  Google products such as … Google Drive" as **no charge**, but that table is scoped to
  **Compute Engine VMs, GKE nodes and App Engine flexible**. Cloud Run's pricing page bills
  outbound internet transfer at network rates and doesn't mention Google products. Free
  egress from Cloud Run is therefore **unconfirmed**. A billing pilot is in the README. If it
  is billed, move the same image to GKE Autopilot or a Compute Engine worker.
  - Re-check both pages when acting on this: [network pricing](https://cloud.google.com/vpc/network-pricing),
    [Cloud Run pricing](https://cloud.google.com/run/pricing).

**Port (commits `f59e195`…`9dbe4cc`):**
- Azure code and the Bicep template were **removed, not kept alongside**. Supporting two
  deployment targets for one team was rejected; git history preserves the Azure version.
- Terraform chosen over gcloud scripts. *If the institution has standard Terraform modules or
  a CI pipeline for GCP, adapt `terraform/` to it.*
- Azure → GCP mapping:

| Azure | GCP |
|---|---|
| Timer trigger | Cloud Scheduler + OIDC |
| Storage queue, visibility delay | Cloud Tasks `scheduleTime`; two queues |
| `harvest-poison` queue | Final-attempt recording + log alert (no DLQ in Cloud Tasks) |
| Table Storage | Firestore (+ leases) |
| Key Vault references | Secret Manager env vars |
| Managed identity | Cloud Run service account |

### 6.2 Gradebook CSV

Added at the owner's request (commits `5d7ab94`, `b8ef6b2`, `2164efa`). See [§4.6](#46-gradebook-csv).

### 6.3 Commit index

```
e54555e Scaffold canvas-exporter with config validation and HTTP retry layer
d21b597 Add Canvas client: courses, content exports, teachers, download
089f402 Add Google Drive client for robot-owned Shared Drives
e129da2 Add export pipeline, storage sinks and local runner
902bf24 Wire Azure Functions, add Bicep infrastructure and setup guide      (Azure; superseded)
5d7ab94 Add gradebook data to the Canvas client and a CSV builder
b8ef6b2 Store a gradebook CSV next to each export (GRADES_ENABLED, off by default)
2164efa Document the gradebook CSV and add the gradesEnabled Bicep parameter
f59e195 Add Cloud Tasks queue and Firestore state store
2835822 Run on Cloud Run: HTTP entry points and GCP runtime; remove Azure
99ea745 Hold a lease while storing an export or grades CSV
10616e7 Add optional keyless Drive auth (GOOGLE_AUTH_MODE=service-account)
47b8d43 Add production image and Terraform for Cloud Run
34dbe6f Give up on a job before Cloud Run's request timeout
9dbe4cc Rewrite README for Cloud Run
```

Commit messages carry detailed rationale; `git log` is worth reading.

---

## 7. Alternatives considered and rejected

| Alternative | Why not |
|---|---|
| `CANVAS_BACKUPS` folder in each instructor's **My Drive** | Writing into users' My Drives needs domain-wide delegation (a credential that can act as anyone) or each instructor's own OAuth consent. Files would also be owned by, and deletable by, the instructor. Shared Drives organized by a robot with instructors as readers avoid both. |
| **Domain-wide delegation** for the robot or a service account | Too broad: a leaked key could impersonate any user. Revisit only if the keyless test fails *and* the refresh token is unacceptable. |
| Converting to HTML in the cloud | Owner decision: `.imscc` only. Keeps the service simple and the projects independent. |
| Canvas `/courses/:id/gradebook_csv` | Web route that rejects API tokens ([§4.6](#46-gradebook-csv)). |
| Account report `grade_export_csv` | Term-wide final grades only; no per-assignment columns. |
| Course Reports API | Only offers `course_pace_docx`. |
| Recomputing assignment-group subtotals | Re-implementing Canvas's grade calculator is error-prone; omitted and documented instead. |
| Durable Functions (Azure era) | Unnecessary for four linear stages; a self-scheduling queue is simpler. |
| Keeping Azure and GCP both | Two deployment targets for one team. |
| Cloud Tasks / Firestore via raw REST for both | Firestore transactions are fiddly over REST; Cloud Tasks is one call. Client library for Firestore, REST for Tasks. |
| Cloud Run with public ingress + app-level token checks | Internal ingress + IAM is enforced by the platform before the code runs. |

---

## 8. Development environment notes

- Everything runs in `canvas-exporter-dev` (Node 24, Debian) through `scripts/ctr`, with the
  repo bind-mounted. Pass secrets by **name** with `CTR_ENV="VAR1 VAR2"`; values never appear
  on the command line. The container needs `--dns 1.1.1.1` on the original dev host (built
  into `ctr`).
- The local runner (`npm run local -- --course ID --out DIR | --drive`) exercises the real
  Canvas and Drive code with an in-memory queue and state. It is the fastest way to test
  against real systems.
- npm (11.x) has install-script gating on. `esbuild`'s and `protobufjs`'s postinstall scripts
  were left unapproved; nothing needs them.
- On the original dev host:
  - The Apple `container` **builder** can't resolve DNS, so `RUN npm ci` fails in local
    image builds. Cloud Build is unaffected. The image's build-stage commands were verified in
    the dev container, and the runtime stage on the real distroless base.
  - No Terraform binary was available. **`terraform validate`/`plan` has never run.**
- Tests: `scripts/ctr npm test` (Vitest, 104 tests). Fakes: `test/helpers.ts` (`fakeHttp`
  records every request) and `test/fakes.ts` (`FakeCanvas`).

---

## 9. Verification status and open questions

### Verified

- Unit tests across the Canvas client, Drive client, pipeline, CSV, Cloud Tasks requests,
  HTTP handlers, config and leases (in-memory and a serial fake Firestore).
- The server starts, routes, drains on SIGTERM and exits on bad config.
- The runtime image starts and serves as uid 65532.
- The gradebook-endpoint findings, by reading canvas-lms source.
- The Cloud Run internal-ingress behaviour, by reading Google's docs.

### Unverified: do these first (roughly in order)

1. **Terraform** `validate` and `plan`. Most likely to need fixes:
   - The Firestore IAM condition (`resource.name == projects/P/databases/D`).
   - `custom_audiences`.
   - The provider version range `>= 6.0, < 8.0`.
2. **First deployment and smoke run** on one small term:
   - Cloud Tasks and Scheduler reaching an internal-ingress service with a custom audience.
   - Firestore transactions under real concurrency.
3. **Canvas permissions:** the minimal custom-role permissions for `content_exports`, viewing
   login IDs, and (with grades) viewing all grades. Test on a non-production Canvas instance.
4. **New Quizzes:** do API-triggered `common_cartridge` exports include New Quizzes content?
   canvas-reader handles New Quizzes found in UI exports.
5. **Identity mapping:** does `login_id` equal the Google username for every instructor? How
   many are skipped (`teacher skipped` logs)?
6. **Drive at scale:** Shared Drive creation per instructor (Workspace limits and policies),
   upload throughput, and whether any export exceeds the ~29-minute transfer window.
7. **Billing pilot:** is Cloud Run → Drive egress billed? This decides Cloud Run versus GKE or a
   VM.
8. **Keyless Drive auth test:** if it passes, switch `google_auth_mode` and delete the robot's
   refresh token.
9. **Gradebook CSV fidelity:** compare against Canvas's own export of the same course
   (columns, `N/A` cells, totals).
10. **Instructure:** agree the weekly bulk-export schedule and volume.

### Open questions for the institution

- Records retention: how long should backups (and grades CSVs, if enabled) be kept? Today the
  limit is `RETENTION_COUNT` per course, with no age-based expiry and nothing cleaned up when
  an instructor leaves.
- Offboarding: when an instructor leaves, their drive and reader access persist. Should a
  process remove them?
- Should TAs or designers ever receive backups? Currently no, by decision.
- Which terms, and when: does the schedule need to follow term start and end dates rather than
  a fixed weekly cron?

### Deferred work and ideas

- Move the transfer step to Cloud Run jobs if exports exceed the task deadline.
- Per-section grades CSVs for section-limited teachers.
- A small admin report: per-term coverage and failures from the `runs` collection.
- Age-based retention and offboarding cleanup.

---

## 10. Related: canvas-reader

- Separate repo; no code shared. It parses `.imscc` (IMS CC 1.1 + Canvas extensions, QTI 1.2
  including New Quizzes) entirely client-side with a strict CSP.
- Live at https://canvas-reader.netlify.app, redeployed on 2026-11-09 to match its `main`
  (including the New Quizzes answer-leak fix). It updates by hand only. Its own
  [ARCHITECTURE.md](https://github.com/amikeal/canvas-reader/blob/main/ARCHITECTURE.md) is the
  design record for the reader.
