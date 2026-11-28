variable "aws_endpoint" {
  type = string
}

variable "error_reporting_dsn" {
  type = string
}

resource "aws_s3_bucket" "receipts" {
  bucket = "acme-receipts-local"
}

resource "aws_lambda_function" "receipt_mailer" {
  function_name = "receipt-mailer"
  runtime       = "python3.12"
  handler       = "handler.handler"
  filename      = "lambdas/receipt_mailer/handler.py"

  environment {
    variables = {
      RECEIPTS_BUCKET     = aws_s3_bucket.receipts.bucket
      ERROR_REPORTING_DSN = var.error_reporting_dsn
    }
  }
}
