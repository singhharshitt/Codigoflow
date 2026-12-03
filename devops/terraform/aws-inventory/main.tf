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
}

variable "instance_ids" {
  description = "Existing CodigoFlow EC2 instances to READ (never managed or modified here)"
  type        = map(string)
}

# DATA SOURCES ONLY: Terraform reads these instances; it does not manage, import or change them.
data "aws_instance" "existing" {
  for_each    = var.instance_ids
  instance_id = each.value
}

output "existing_instances" {
  description = "Live facts about the existing (unmanaged) instances"
  value = {
    for name, i in data.aws_instance.existing : name => {
      id          = i.id
      state       = i.instance_state
      type        = i.instance_type
      private_ip  = i.private_ip
      public_ip   = i.public_ip
      az          = i.availability_zone
      iam_profile = i.iam_instance_profile
    }
  }
}
