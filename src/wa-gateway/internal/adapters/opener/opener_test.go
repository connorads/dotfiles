package opener_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"wa-gateway/internal/adapters/opener"
	"wa-gateway/internal/domain"
)

func TestValidateWhatsAppURL(t *testing.T) {
	valid := []string{
		"whatsapp://send?phone=447700900123&text=Hello%20world",
		"whatsapp://send?text=Group%20draft",
	}
	for _, u := range valid {
		if err := opener.ValidateWhatsAppURL(u); err != nil {
			t.Errorf("ValidateWhatsAppURL(%q) unexpected error: %v", u, err)
		}
	}

	invalid := []string{
		"",
		"whatsapp://send?",
		"whatsapp://call?phone=447700900123",
		"https://example.com",
		"file:///etc/passwd",
		"whatsapp://send?text=has space",
		"whatsapp://send?text=line\nbreak",
		"whatsapp://send?text=null\x00byte",
	}
	for _, u := range invalid {
		if err := opener.ValidateWhatsAppURL(u); !errors.Is(err, domain.ErrInvalidDraftURL) {
			t.Errorf("ValidateWhatsAppURL(%q) = %v, want ErrInvalidDraftURL", u, err)
		}
	}
}

func TestMacOSOpener_InvokesBinaryWithValidatedURL(t *testing.T) {
	dir := t.TempDir()
	outFile := filepath.Join(dir, "captured-url.txt")
	fakeOpen := filepath.Join(dir, "fake-open.sh")
	script := "#!/bin/sh\nprintf '%s' \"$1\" > \"" + outFile + "\"\n"
	if err := os.WriteFile(fakeOpen, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	op := opener.NewWithBinary(fakeOpen)
	target := "whatsapp://send?phone=447700900123&text=Hi%20Alice"
	if err := op.Open(context.Background(), target); err != nil {
		t.Fatalf("Open() failed: %v", err)
	}
	got, err := os.ReadFile(outFile)
	if err != nil {
		t.Fatalf("read captured url: %v", err)
	}
	if string(got) != target {
		t.Fatalf("captured URL = %q, want %q", string(got), target)
	}

	if err := op.Open(context.Background(), "https://evil.example"); !errors.Is(err, domain.ErrInvalidDraftURL) {
		t.Fatalf("expected ErrInvalidDraftURL for https URL, got %v", err)
	}
}

func TestMacOSOpener_OpenAppInvokesFixedArgs(t *testing.T) {
	dir := t.TempDir()
	outFile := filepath.Join(dir, "captured-args.txt")
	fakeOpen := filepath.Join(dir, "fake-open.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + outFile + "\"\n"
	if err := os.WriteFile(fakeOpen, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	op := opener.NewWithBinary(fakeOpen)
	if err := op.OpenApp(context.Background()); err != nil {
		t.Fatalf("OpenApp() failed: %v", err)
	}
	got, err := os.ReadFile(outFile)
	if err != nil {
		t.Fatalf("read captured args: %v", err)
	}
	if string(got) != "-a\nWhatsApp\n" {
		t.Fatalf("captured args = %q, want %q", string(got), "-a\nWhatsApp\n")
	}
}
