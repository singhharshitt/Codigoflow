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

variable "vpc_id" {
  description = "Existing VPC to place the PROPOSED security group in"
  type        = string
}

variable "allowed_cidr" {
  description = "Private range allowed to reach the demo app port (never 0.0.0.0/0)"
  type        = string
  default     = "172.31.0.0/16"
  validation {
    condition     = var.allowed_cidr != "0.0.0.0/0"
    error_message = "Opening the demo port to the whole internet is not allowed."
  }
}

# PROPOSED RESOURCE (plan-only lab). No SSH rule: access is through Session Manager.
resource "aws_security_group" "demo" {
  name        = "codigoflow-demo-sg"
  description = "CodigoFlow demo - app port from the VPC only"
  vpc_id      = var.vpc_id

  ingress {
    description = "Demo app (private VPC range only)"
    from_port   = 8080
    to_port     = 8080
    protocol    = "tcp"
    cidr_blocks = [var.allowed_cidr]
  }

  egress {
    description = "Outbound HTTPS (updates, SSM)"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

output "proposed_security_group" {
  value = { name = aws_security_group.demo.name, vpc = var.vpc_id, ingress = "tcp/8080 from ${var.allowed_cidr}" }
}
