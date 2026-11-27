## CLI ownership

Mise owns CLI installation and version resolution. Search and retrieve use the installed package's guidance corpus. Keep `DISABLE_TELEMETRY=1` on each invocation. Do not use package runners or the CLI's install, update or remove commands.

Retrieved guides point to related guides through an `npx` package-runner command for `modern-web-guidance@latest`. Pass those guide IDs to `DISABLE_TELEMETRY=1 modern-web-guidance retrieve` instead; never run the package-runner form.
