// canvas-exporter on Google Cloud:
//   Cloud Scheduler --OIDC--> Cloud Run (internal ingress) <--OIDC-- Cloud Tasks (start, work)
//   Cloud Run --runtime SA--> Cloud Tasks (enqueue), Firestore (state), Secret Manager (via env)
//
// Secrets are created empty; add versions out of band (README "Secrets") so values
// never land in Terraform state or plans.

data "google_project" "this" {
  project_id = var.project_id
}

locals {
  // Deterministic run.app URL (a default URL, so internal ingress admits Scheduler/Tasks).
  service_url = "https://${var.service_name}-${data.google_project.this.number}.${var.region}.run.app"
  audience    = var.service_name

  canvas_secrets = var.canvas_use_oauth ? {
    "canvas-client-id"     = "CANVAS_CLIENT_ID"
    "canvas-client-secret" = "CANVAS_CLIENT_SECRET"
    "canvas-refresh-token" = "CANVAS_REFRESH_TOKEN"
  } : { "canvas-token" = "CANVAS_TOKEN" }
  google_secrets = var.google_auth_mode == "refresh-token" ? {
    "google-client-id"     = "GOOGLE_CLIENT_ID"
    "google-client-secret" = "GOOGLE_CLIENT_SECRET"
    "google-refresh-token" = "GOOGLE_REFRESH_TOKEN"
  } : {}
  secrets = merge(local.canvas_secrets, local.google_secrets) // secret id => env var

  env = {
    CANVAS_BASE_URL            = var.canvas_base_url
    CANVAS_ACCOUNT_ID          = var.canvas_account_id
    CANVAS_TERM_IDS            = var.canvas_term_ids
    GOOGLE_DOMAIN              = var.google_domain
    GOOGLE_AUTH_MODE           = var.google_auth_mode
    DRIVE_NAME_PREFIX          = var.drive_name_prefix
    NOTIFY_INSTRUCTORS         = tostring(var.notify_instructors)
    RETENTION_COUNT            = tostring(var.retention_count)
    STARTS_PER_MINUTE          = tostring(var.starts_per_minute)
    GRADES_ENABLED             = tostring(var.grades_enabled)
    GCP_PROJECT                = var.project_id
    GCP_LOCATION               = var.region
    TASKS_START_QUEUE          = google_cloud_tasks_queue.start.name
    TASKS_WORK_QUEUE           = google_cloud_tasks_queue.work.name
    SERVICE_URL                = local.service_url
    TASKS_INVOKER_SA           = google_service_account.invoker.email
    TASKS_AUDIENCE             = local.audience
    TASK_MAX_ATTEMPTS          = tostring(var.task_max_attempts) // must equal the queues' max_attempts
    TASK_DISPATCH_DEADLINE_SEC = "1800"                          // Cloud Tasks HTTP maximum
    LEASE_SEC                  = "2100"                          // > request timeout
    FIRESTORE_DATABASE         = google_firestore_database.state.name
  }
}

resource "google_project_service" "apis" {
  for_each = toset([
    "run", "cloudtasks", "cloudscheduler", "firestore", "secretmanager",
    "iamcredentials", "drive", "logging", "monitoring",
  ])
  service            = "${each.value}.googleapis.com"
  disable_on_destroy = false
}

# ---- identities ----------------------------------------------------------------

resource "google_service_account" "runtime" {
  account_id   = "${var.service_name}-run"
  display_name = "canvas-exporter runtime"
}

// Only this identity may invoke the service; Cloud Tasks and Cloud Scheduler present its OIDC token.
resource "google_service_account" "invoker" {
  account_id   = "${var.service_name}-invoker"
  display_name = "canvas-exporter invoker (Cloud Tasks / Scheduler)"
}

// The runtime attaches the invoker's OIDC token to the tasks it creates.
resource "google_service_account_iam_member" "runtime_acts_as_invoker" {
  service_account_id = google_service_account.invoker.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.runtime.email}"
}

# ---- state -----------------------------------------------------------------------

resource "google_firestore_database" "state" {
  name                    = var.firestore_database
  location_id             = coalesce(var.firestore_location, var.region)
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"
  deletion_policy         = "ABANDON"
  depends_on              = [google_project_service.apis]
}

// Read/write on this database only.
resource "google_project_iam_member" "runtime_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.runtime.email}"
  condition {
    title      = "canvas-exporter database only"
    expression = "resource.name == \"projects/${var.project_id}/databases/${google_firestore_database.state.name}\""
  }
}

# ---- secrets (values added out of band) ----------------------------------------

resource "google_secret_manager_secret" "s" {
  for_each  = local.secrets
  secret_id = "${var.service_name}-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_iam_member" "runtime_reads" {
  for_each  = local.secrets
  secret_id = google_secret_manager_secret.s[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ---- queues ----------------------------------------------------------------------

resource "google_cloud_tasks_queue" "start" {
  name     = "${var.service_name}-start"
  location = var.region
  rate_limits {
    max_dispatches_per_second = var.starts_per_minute / 60
    max_concurrent_dispatches = 10
  }
  retry_config {
    max_attempts  = var.task_max_attempts
    min_backoff   = "60s"
    max_backoff   = "1800s"
    max_doublings = 5
  }
  depends_on = [google_project_service.apis]
}

resource "google_cloud_tasks_queue" "work" {
  name     = "${var.service_name}-work"
  location = var.region
  rate_limits {
    max_dispatches_per_second = 5
    max_concurrent_dispatches = var.work_concurrency
  }
  retry_config {
    max_attempts  = var.task_max_attempts
    min_backoff   = "60s"
    max_backoff   = "1800s"
    max_doublings = 5
  }
  depends_on = [google_project_service.apis]
}

resource "google_cloud_tasks_queue_iam_member" "runtime_enqueues" {
  for_each = { start = google_cloud_tasks_queue.start.name, work = google_cloud_tasks_queue.work.name }
  name     = each.value
  location = var.region
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${google_service_account.runtime.email}"
}

# ---- service ---------------------------------------------------------------------

resource "google_cloud_run_v2_service" "this" {
  name                = var.service_name
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  custom_audiences    = [local.audience]
  deletion_protection = true

  template {
    service_account                  = google_service_account.runtime.email
    timeout                          = "1800s"
    max_instance_request_concurrency = var.instance_concurrency
    scaling {
      max_instance_count = var.max_instances
    }
    containers {
      image = var.image
      resources {
        limits   = { cpu = var.cpu, memory = var.memory }
        cpu_idle = true
      }
      dynamic "env" {
        for_each = local.env
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secrets
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.s[env.key].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  // A revision whose identity cannot read its secrets never becomes ready.
  depends_on = [google_secret_manager_secret_iam_member.runtime_reads, google_project_iam_member.runtime_firestore]
}

resource "google_cloud_run_v2_service_iam_member" "invoker" {
  name     = google_cloud_run_v2_service.this.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.invoker.email}"
}

# ---- schedule --------------------------------------------------------------------

resource "google_cloud_scheduler_job" "harvest" {
  name             = "${var.service_name}-harvest"
  region           = var.region
  schedule         = var.schedule
  time_zone        = var.time_zone
  attempt_deadline = "1800s"
  retry_config {
    retry_count          = 3
    min_backoff_duration = "60s"
  }
  http_target {
    http_method = "POST"
    uri         = "${local.service_url}/schedule"
    oidc_token {
      service_account_email = google_service_account.invoker.email
      audience              = local.audience
    }
  }
  depends_on = [google_project_service.apis]
}

# ---- alerting ----------------------------------------------------------------------

resource "google_logging_metric" "failures" {
  name   = "${var.service_name}-failures"
  filter = <<-EOT
    resource.type="cloud_run_revision"
    resource.labels.service_name="${var.service_name}"
    jsonPayload.message=("job failed permanently" OR "scheduling failed" OR "could not record failure" OR "startup failed")
  EOT
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }
}

resource "google_monitoring_alert_policy" "failures" {
  display_name          = "${var.service_name}: permanent failures"
  combiner              = "OR"
  notification_channels = var.alert_notification_channels
  conditions {
    display_name = "permanent job failures"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.failures.name}\" AND resource.type=\"cloud_run_revision\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period   = "300s"
        per_series_aligner = "ALIGN_SUM"
      }
    }
  }
  documentation {
    content = "canvas-exporter recorded a permanent failure. Query the Firestore `runs` collection (status or grades = failed) and Cloud Run logs for the course id."
  }
}
