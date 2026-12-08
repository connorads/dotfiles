//go:build darwin

package desktopstatus_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"wa-gateway/internal/adapters/desktopstatus"
)

func writeFakeScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestMacOSChecker_ExactPathAndZeroFalsePositives(t *testing.T) {
	dir := t.TempDir()

	// 1. Exact binary path match -> true
	pgrepMatch := writeFakeScript(t, dir, "pgrep-match.sh", `
if [ "$1" != "-x" ] || [ "$2" != "WhatsApp" ]; then exit 2; fi
printf '12345\n'
`)
	psMatch := writeFakeScript(t, dir, "ps-match.sh", `
if [ "$1" != "-o" ] || [ "$2" != "comm=" ] || [ "$3" != "-p" ] || [ "$4" != "12345" ]; then exit 2; fi
printf '/Applications/WhatsApp.app/Contents/MacOS/WhatsApp\n'
`)
	chk := desktopstatus.NewWithBinaries(pgrepMatch, psMatch, desktopstatus.DefaultWhatsAppBinaryPath)
	if !chk.IsRunning(context.Background()) {
		t.Fatalf("expected IsRunning=true for exact WhatsApp Desktop path")
	}

	// 2. Decoy process named WhatsApp outside /Applications/WhatsApp.app -> false
	psDecoy := writeFakeScript(t, dir, "ps-decoy.sh", `
printf '/tmp/evil/WhatsApp\n'
`)
	chkDecoy := desktopstatus.NewWithBinaries(pgrepMatch, psDecoy, desktopstatus.DefaultWhatsAppBinaryPath)
	if chkDecoy.IsRunning(context.Background()) {
		t.Fatalf("expected IsRunning=false for decoy WhatsApp binary path")
	}

	// 3. pgrep finds no process (exit 1) -> false
	pgrepNone := writeFakeScript(t, dir, "pgrep-none.sh", `exit 1`)
	chkNone := desktopstatus.NewWithBinaries(pgrepNone, psMatch, desktopstatus.DefaultWhatsAppBinaryPath)
	if chkNone.IsRunning(context.Background()) {
		t.Fatalf("expected IsRunning=false when pgrep exits non-zero")
	}

	// 4. Multiple PIDs where one is a decoy and one is real WhatsApp Desktop -> true
	pgrepMulti := writeFakeScript(t, dir, "pgrep-multi.sh", `printf '111\n222\n'`)
	psMulti := writeFakeScript(t, dir, "ps-multi.sh", `
if [ "$4" != "111,222" ]; then exit 2; fi
printf '/tmp/decoy/WhatsApp\n/Applications/WhatsApp.app/Contents/MacOS/WhatsApp\n'
`)
	chkMulti := desktopstatus.NewWithBinaries(pgrepMulti, psMulti, desktopstatus.DefaultWhatsAppBinaryPath)
	if !chkMulti.IsRunning(context.Background()) {
		t.Fatalf("expected IsRunning=true when one of multiple PIDs matches real WhatsApp path")
	}
}
