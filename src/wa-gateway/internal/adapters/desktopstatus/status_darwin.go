//go:build darwin

package desktopstatus

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const DefaultWhatsAppBinaryPath = "/Applications/WhatsApp.app/Contents/MacOS/WhatsApp"

// MacOSChecker reports whether macOS WhatsApp Desktop is running by finding exact
// "WhatsApp" process names with pgrep and confirming the executable path with ps.
type MacOSChecker struct {
	pgrepBinary  string
	psBinary     string
	expectedPath string
}

func NewMacOS() *MacOSChecker {
	return &MacOSChecker{
		pgrepBinary:  "/usr/bin/pgrep",
		psBinary:     "/bin/ps",
		expectedPath: DefaultWhatsAppBinaryPath,
	}
}

func NewWithBinaries(pgrepBinary, psBinary, expectedPath string) *MacOSChecker {
	return &MacOSChecker{
		pgrepBinary:  pgrepBinary,
		psBinary:     psBinary,
		expectedPath: expectedPath,
	}
}

func (c *MacOSChecker) IsRunning(ctx context.Context) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	out, err := exec.CommandContext(runCtx, c.pgrepBinary, "-x", "WhatsApp").Output()
	if err != nil {
		return false
	}

	var pids []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		pid := strings.TrimSpace(line)
		if pid == "" {
			continue
		}
		if n, err := strconv.Atoi(pid); err == nil && n > 0 {
			pids = append(pids, strconv.Itoa(n))
		}
	}
	if len(pids) == 0 {
		return false
	}

	psOut, _ := exec.CommandContext(runCtx, c.psBinary, "-o", "comm=", "-p", strings.Join(pids, ",")).Output()
	for _, line := range strings.Split(string(psOut), "\n") {
		if strings.TrimSpace(line) == c.expectedPath {
			return true
		}
	}
	return false
}
