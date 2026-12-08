package httpapi_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"wa-gateway/internal/adapters/sqlitedesktop"
	"wa-gateway/internal/domain"
	"wa-gateway/internal/gateway"
	"wa-gateway/internal/httpapi"
)

func TestSecurityMiddlewareAndAuditRegressions(t *testing.T) {
	// 1. Sentence-final @<lid>. mention resolves cleanly without mangling domains.
	names := map[string]string{"111222333444": "Alice Example"}
	got := domain.ResolveMentions("Please ask @111222333444. Also email foo@1234567.com.", names)
	want := "Please ask @Alice Example. Also email foo@1234567.com."
	if got != want {
		t.Fatalf("ResolveMentions sentence-final:\n  got:  %q\n  want: %q", got, want)
	}

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	container := seedTestWhatsApp(t, now)
	clk := &fakeClock{now: now}
	pres := &fakePresence{allow: false}
	svc := gateway.New(
		sqlitedesktop.New(container),
		pres,
		&fakeTranscriber{text: "ok"},
		&fakeOpener{},
		clk,
		t.TempDir(),
	)
	svc.SetPresenceCooldown(10 * time.Second)

	const adminTok = "wa_adm_test_secret_token"
	handler := httpapi.NewHandlerWithOptions(svc, httpapi.Options{AdminToken: adminTok})

	// 2. Cross-origin browser request (Origin header) -> 403
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47829/health", nil)
	req.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("Origin header: got %d, want 403", rec.Code)
	}

	// 3. DNS rebinding (non-loopback Host header) -> 403
	req = httptest.NewRequest(http.MethodGet, "http://evil.example:47829/health", nil)
	req.Host = "evil.example:47829"
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-loopback Host: got %d, want 403", rec.Code)
	}

	// 4. Missing admin token on /admin/* endpoints -> 401 WITHOUT triggering Touch ID
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/admin/chats", ""},
		{http.MethodGet, "/admin/grants", ""},
		{http.MethodPost, "/admin/open-app", ""},
		{http.MethodPost, "/admin/grants", `{"chatJids":["447700900123@s.whatsapp.net"],"tier":"read-only"}`},
	} {
		req = httptest.NewRequest(tc.method, "http://127.0.0.1:47829"+tc.path, strings.NewReader(tc.body))
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("missing admin token on %s %s: got %d, want 401", tc.method, tc.path, rec.Code)
		}
	}
	if pres.calls != 0 {
		t.Fatalf("expected 0 Touch ID calls when admin token missing, got %d", pres.calls)
	}

	// 5. With valid admin token, /admin/chats, /admin/grants, /admin/open-app succeed with 0 Touch ID calls (Fork A)
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/admin/chats"},
		{http.MethodGet, "/admin/grants"},
		{http.MethodPost, "/admin/open-app"},
	} {
		req = httptest.NewRequest(tc.method, "http://127.0.0.1:47829"+tc.path, nil)
		req.Header.Set(httpapi.AdminTokenHeader, adminTok)
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("authed %s %s: got %d, want 200 (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
	if pres.calls != 0 {
		t.Fatalf("Fork A admin read/open endpoints must not trigger Touch ID, got %d calls", pres.calls)
	}

	// 6. Touch ID cooldown blocks spam on POST /admin/grants for 10s after denial
	mintJSON := `{"chatJids":["447700900123@s.whatsapp.net"],"tier":"read-only"}`
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47829/admin/grants", strings.NewReader(mintJSON))
	req.Header.Set(httpapi.AdminTokenHeader, adminTok)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || pres.calls != 1 {
		t.Fatalf("first denied Touch ID: status=%d calls=%d", rec.Code, pres.calls)
	}

	pres.allow = true
	clk.now = now.Add(5 * time.Second)
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47829/admin/grants", strings.NewReader(mintJSON))
	req.Header.Set(httpapi.AdminTokenHeader, adminTok)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || pres.calls != 1 {
		t.Fatalf("during cooldown expected 403 without invoking Touch ID: status=%d calls=%d", rec.Code, pres.calls)
	}

	clk.now = now.Add(11 * time.Second)
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47829/admin/grants", strings.NewReader(mintJSON))
	req.Header.Set(httpapi.AdminTokenHeader, adminTok)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || pres.calls != 2 {
		t.Fatalf("after cooldown expected 201: status=%d calls=%d body=%s", rec.Code, pres.calls, rec.Body.String())
	}

	// 7. Read-only grant rejects GET /v1/chats/chat_1/draft with 403
	minted, err := svc.AdminMintGrant(context.Background(), gateway.MintGrantRequest{
		ChatJIDs:   []string{"447700900123@s.whatsapp.net"},
		Tier:       "read-only",
		AllowMedia: false,
		WindowDays: 30,
		TTLMinutes: intPtr(30),
	})
	if err != nil {
		t.Fatalf("AdminMintGrant: %v", err)
	}
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47829/v1/chats/chat_1/draft", nil)
	req.Header.Set("Authorization", "Bearer "+minted.Token)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "does not permit drafting") {
		t.Fatalf("read-only GET draft: status=%d body=%s", rec.Code, rec.Body.String())
	}
}
