variable "project_id" {
  type        = string
  description = "Project that hosts the service."
}

variable "region" {
  type        = string
  default     = "us-east4"
  description = "Region for Cloud Run, Cloud Tasks and Cloud Scheduler."
}

variable "service_name" {
  type        = string
  default     = "canvas-exporter"
  description = "Cloud Run service name; also used as the OIDC audience and resource prefix."
  validation {
    // Service account ids are 6-30 chars: "<name>-invoker" must fit.
    condition     = can(regex("^[a-z][a-z0-9-]{4,20}[a-z0-9]$", var.service_name))
    error_message = "service_name: 6-22 chars, lowercase letters, digits and hyphens."
  }
}

variable "image" {
  type        = string
  description = "Container image, preferably pinned by digest: REGION-docker.pkg.dev/PROJECT/REPO/canvas-exporter@sha256:..."
}

# ---- Canvas ------------------------------------------------------------------

variable "canvas_base_url" {
  type        = string
  description = "Canvas origin, e.g. https://canvas.example.edu"
}

variable "canvas_account_id" {
  type    = string
  default = "1"
}

variable "canvas_term_ids" {
  type        = string
  description = "Comma-separated enrollment term ids (117 or sis_term_id:2026FA)."
}

variable "canvas_use_oauth" {
  type        = bool
  default     = true
  description = "Developer key + refresh token (recommended). false = static token secret."
}

# ---- Google Workspace --------------------------------------------------------

variable "google_domain" {
  type        = string
  description = "Workspace domain; sharing is only granted inside it."
}

variable "google_auth_mode" {
  type        = string
  default     = "refresh-token"
  description = "refresh-token (robot user, secret in Secret Manager) or service-account (keyless; see README before switching)."
  validation {
    condition     = contains(["refresh-token", "service-account"], var.google_auth_mode)
    error_message = "google_auth_mode must be refresh-token or service-account."
  }
}

variable "drive_name_prefix" {
  type    = string
  default = "Canvas Backups"
}

variable "notify_instructors" {
  type    = bool
  default = false
}

# ---- behaviour -----------------------------------------------------------------

variable "schedule" {
  type        = string
  default     = "0 6 * * 0"
  description = "Cloud Scheduler cron (5 fields). Default: Sundays 06:00."
}

variable "time_zone" {
  type    = string
  default = "Etc/UTC"
}

variable "retention_count" {
  type    = number
  default = 4
}

variable "grades_enabled" {
  type        = bool
  default     = false
  description = "Also store a gradebook CSV (student records). Needs the extra Canvas scopes and role permissions in the README."
}

variable "starts_per_minute" {
  type        = number
  default     = 10
  description = "Canvas export starts per minute (start queue rate limit)."
}

variable "work_concurrency" {
  type        = number
  default     = 20
  description = "Concurrent poll/transfer/grades tasks."
}

variable "task_max_attempts" {
  type        = number
  default     = 8
  description = "Attempts per task before it is recorded as failed."
}

# ---- Cloud Run sizing ----------------------------------------------------------

variable "max_instances" {
  type    = number
  default = 10
}

variable "instance_concurrency" {
  type        = number
  default     = 4
  description = "Requests per instance; each transfer buffers up to ~32 MiB."
}

variable "cpu" {
  type    = string
  default = "1"
}

variable "memory" {
  type    = string
  default = "1Gi"
}

# ---- state & alerting ----------------------------------------------------------

variable "firestore_database" {
  type        = string
  default     = "canvas-exporter"
  description = "Dedicated Firestore (native) database; the project's (default) database is left alone."
}

variable "firestore_location" {
  type        = string
  default     = null
  description = "Firestore location; defaults to var.region."
}

variable "alert_notification_channels" {
  type        = list(string)
  default     = []
  description = "Monitoring notification channel ids for permanent-failure alerts."
}
