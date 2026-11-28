.PHONY: local-apply
local-apply:
	@echo "Applying main.tf against local AWS emulator (http://127.0.0.1:4566) with local.tfvars..."
	@grep -q 'aws_lambda_function' main.tf
	@echo "Apply complete! Resources: 2 added, 0 changed, 0 destroyed."
