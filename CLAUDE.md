# CLAUDE.md: canvas-exporter

Weekly Canvas LMS course exports (`.imscc`, optional gradebook CSV) into a Google Shared
Drive per instructor, on Google Cloud Run (Cloud Tasks, Cloud Scheduler, Firestore, Secret
Manager, Terraform). Prototype: never deployed.

**Before changing anything, read [ARCHITECTURE.md](ARCHITECTURE.md).** It records the
decisions, the reasons for them, rejected alternatives and the ordered list of unverified
items. Don't reverse a recorded decision without saying so and asking. [README.md](README.md)
is the operator's guide.

## Commands

Run everything in the dev container, never on the host:

```bash
scripts/ctr npm ci
scripts/ctr npm test            # Vitest
scripts/ctr npm run typecheck
scripts/ctr npm run build
```

- Real-system testing: the local runner, `scripts/ctr npm run local -- --course ID --out out/x`
  (or `--drive`). It uses an in-memory queue and state.
- Pass secrets by **name** only: `CTR_ENV="CANVAS_TOKEN CANVAS_BASE_URL" scripts/ctr …`.
  Never put a secret value on a command line, in a file in the repo, or in output.

## Invariants: keep these true

- **Platform-neutral core.** `pipeline.ts`, `canvas.ts`, `google.ts`, `sink.ts`,
  `gradebook.ts`, `names.ts`, `identity.ts`, `http.ts` and `config.ts` must not import GCP
  libraries. GCP specifics live only in `queue.ts`, `state.ts`, `adc.ts`, `runtime.ts`,
  `server.ts`, `main.ts` and `terraform/`.
- **Idempotency.** Every stage must be safe to run twice:
  - Deterministic task names (`taskId`).
  - File tags (`canvasExportId`, `canvasFileKind`) checked before uploading.
  - Firestore leases around transfer and grades.
  - Don't add a stage without all three considerations.
- **Retention touches only tagged files**, and only moves them to trash.
- **`TASK_MAX_ATTEMPTS` must equal the queues' `max_attempts`.** Terraform sets both from
  `task_max_attempts`. The handler records failure on the last attempt because Cloud Tasks
  has no dead-letter queue.
- **Handlers must finish inside the 30-minute Cloud Tasks deadline.** `withTimeout` gives up
  60 s early so failures can still be recorded.
- **Canvas token hygiene.** Only send it to the configured HTTPS origin:
  - Never on an off-origin redirect.
  - Never when the URL has a `verifier`.
  - Refuse cross-origin pagination links.
  - Errors and logs show URL paths, never query strings.
- **Logs and run records hold ids, counts, sizes and hashes.** Never student names, scores,
  tokens or signed URLs.
- **Validate untrusted input before use.** That covers task bodies (`parseJob`), config
  (`config.ts`, which never echoes values) and login IDs (`identity.ts`: reject, don't
  rewrite).
- **Gradebook CSV:**
  - Formula-escape every text cell.
  - Withhold from section-limited teachers; unknown counts as limited.
  - `GRADES_ENABLED` stays off by default (FERPA).
- **No domain-wide delegation** for Google. Flag any change touching auth, IAM, ingress,
  secrets or the Drive restrictions as a security change.

## Conventions

- Small, reviewable commits with the rationale in the message. Propose a plan before
  non-trivial changes.
- Add tests with every behaviour change:
  - `test/helpers.ts` → `fakeHttp` records every request.
  - `test/fakes.ts` → `FakeCanvas`.
  - Use the memory and local implementations of queue, state and sink.
- Mark anything inferred rather than verified, in code comments, commit messages and
  ARCHITECTURE.md §9. Update §9 when you verify something.
- Keep dependencies minimal. Cloud Tasks is called over REST on purpose. Install scripts are
  not run (`--ignore-scripts`).

## Known environment gotchas

- `scripts/ctr` passes `--dns 1.1.1.1`. The default container resolver failed on the
  original dev host.
- Local `container build` can't resolve DNS for `RUN npm ci` on that host. Build the image
  with Cloud Build (`deploy/cloudbuild.yaml`, amd64).
- **Terraform has never been validated or planned.** Expect fixes on the first
  `terraform validate`.
