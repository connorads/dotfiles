```sh
# Linux, WSL and macOS - latest release, no sudo. Run it again to upgrade; end with `sh -s X.Y.Z` to pin a version
curl -fsSL https://platform.claude.com/install/ant.sh | sh

# macOS with Homebrew
brew install anthropics/tap/ant

# Or from source (Go 1.26.11+)
go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest
```
