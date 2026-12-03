terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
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

variable "ami_id" {
  description = "Ubuntu 24.04 AMI (same image as the existing lab nodes)"
  type        = string
}

variable "subnet_id" {
  type = string
}

variable "instance_type" {
  type    = string
  default = "t3.micro"
  validation {
    condition     = contains(["t3.micro", "t3.small", "t2.micro"], var.instance_type)
    error_message = "Only small lab instance types are allowed."
  }
}

# PROPOSED RESOURCE: a NEW private demo instance. The existing control/managed nodes are untouched.
resource "aws_instance" "demo" {
  ami                         = var.ami_id
  instance_type               = var.instance_type
  subnet_id                   = var.subnet_id
  associate_public_ip_address = false

  metadata_options {
    http_tokens = "required" # IMDSv2 only
  }

  root_block_device {
    volume_size = 8
    volume_type = "gp3"
    encrypted   = true
  }

  tags = { Name = "codigoflow-demo-plan" }
}

output "proposed_instance" {
  value = { type = var.instance_type, ami = var.ami_id, subnet = var.subnet_id, public_ip = "none" }
}
