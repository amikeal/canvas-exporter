output "service_url" {
  value = local.service_url
}

output "runtime_service_account" {
  value = google_service_account.runtime.email
}

output "invoker_service_account" {
  value = google_service_account.invoker.email
}

output "secrets_to_fill" {
  description = "Add a version to each (gcloud secrets versions add NAME --data-file=FILE)."
  value       = [for s in google_secret_manager_secret.s : s.secret_id]
}
