package main

import "testing"

func TestEnsureLoopback(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:47829", "[::1]:47829", "localhost:47829"} {
		if err := ensureLoopback(ok); err != nil {
			t.Errorf("ensureLoopback(%q) unexpected error: %v", ok, err)
		}
	}
	for _, bad := range []string{"0.0.0.0:47829", ":47829", "192.168.1.10:47829", "example.com:47829", "invalid"} {
		if err := ensureLoopback(bad); err == nil {
			t.Errorf("ensureLoopback(%q) expected error, got nil", bad)
		}
	}
}

func TestEnsureFakePresenceSafe(t *testing.T) {
	if err := ensureFakePresenceSafe("/tmp/wa-gateway-fixture"); err != nil {
		t.Fatalf("synthetic path rejected: %v", err)
	}
	for _, realPath := range []string{
		"/Users/example/Library/Group Containers/group.net.whatsapp.WhatsApp.shared",
		"/tmp/group.net.whatsapp.WhatsApp.copy",
	} {
		if err := ensureFakePresenceSafe(realPath); err == nil {
			t.Fatalf("expected fake-presence guard to reject %q", realPath)
		}
	}
}
