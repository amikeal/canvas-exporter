terraform {
  required_version = ">= 1.6"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0, < 8.0"
    }
  }
  # Use your organization's remote state backend, e.g.:
  # backend "gcs" { bucket = "..." prefix = "canvas-exporter" }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
