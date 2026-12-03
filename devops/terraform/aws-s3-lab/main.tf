terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

variable "aws_region" {
  type    = string
  default = "ap-south-1"
}

# Credentials come from the control node's instance role - no keys in any file.
provider "aws" {
  region = var.aws_region
  default_tags {
    tags = { Project = "CodigoFlow", ManagedBy = "Terraform", Purpose = "demo-plan" }
  }
}

resource "random_id" "suffix" {
  byte_length = 4
}

# PROPOSED RESOURCES: a private, encrypted, versioned bucket.
resource "aws_s3_bucket" "demo" {
  bucket = "codigoflow-demo-${random_id.suffix.hex}"
}

resource "aws_s3_bucket_public_access_block" "demo" {
  bucket                  = aws_s3_bucket.demo.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "demo" {
  bucket = aws_s3_bucket.demo.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "demo" {
  bucket = aws_s3_bucket.demo.id
  versioning_configuration {
    status = "Enabled"
  }
}

output "proposed_bucket" {
  value = { name = aws_s3_bucket.demo.bucket, public_access = "blocked", encryption = "AES256" }
}
