package httpapi_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"wa-gateway/internal/adapters/sqlitedesktop"
	"wa-gateway/internal/domain"
	"wa-gateway/internal/gateway"
	"wa-gateway/internal/httpapi"
	"wa-gateway/internal/ports"
)

func intPtr(v int) *int { return &v }

type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

type fakePresence struct {
	allow      bool
	lastReason string
	calls      int
}

func (p *fakePresence) Verify(_ context.Context, reason string) error {
	p.calls++
	p.lastReason = reason
	if !p.allow {
		return domain.ErrPresenceDenied
	}
	return nil
}

type fakeTranscriber struct {
	text  string
	calls int
}

func (f *fakeTranscriber) Transcribe(_ context.Context, _ string) (ports.Transcript, error) {
	f.calls++
	return ports.Transcript{Text: f.text, Engine: "fluidaudiocli", Cached: f.calls > 1}, nil
}

type fakeOpener struct {
	opened       []string
	openAppCalls int
}

func (o *fakeOpener) Open(_ context.Context, rawURL string) error {
	o.opened = append(o.opened, rawURL)
	return nil
}

func (o *fakeOpener) OpenApp(_ context.Context) error {
	o.openAppCalls++
	return nil
}

type fakeDesktopStatus struct{ running bool }

func (f *fakeDesktopStatus) IsRunning(_ context.Context) bool { return f.running }

func seedTestWhatsApp(t *testing.T, now time.Time) string {
	t.Helper()
	root := t.TempDir()
	voiceRel := "Media/447700900123@s.whatsapp.net/voice.opus"
	imgRel := "Media/447700900123@s.whatsapp.net/img.jpg"
	bobRel := "Media/447700900999@s.whatsapp.net/bob.jpg"
	for _, item := range []struct{ rel, body string }{
		{voiceRel, "opus-bytes"},
		{imgRel, "jpg-bytes"},
		{bobRel, "bob-secret-jpg"},
	} {
		full := filepath.Join(root, "Message", item.rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(item.body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// ContactsV2.sqlite
	cdb, err := sql.Open("sqlite", filepath.Join(root, "ContactsV2.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cdb.Exec(`
		PRAGMA journal_mode=WAL;
		CREATE TABLE ZWAADDRESSBOOKCONTACT (Z_PK INTEGER PRIMARY KEY, ZWHATSAPPID TEXT, ZPHONENUMBER TEXT, ZFULLNAME TEXT, ZGIVENNAME TEXT, ZBUSINESSNAME TEXT, ZUSERNAME TEXT, ZLID TEXT);
		INSERT INTO ZWAADDRESSBOOKCONTACT VALUES
			(1,'447700900123@s.whatsapp.net','+44 7700 900123','Alice Example','Alice','','',''),
			(2,'447700900999@s.whatsapp.net','+44 7700 900999','Bob Secret','Bob','','','999888777666'),
			(3,'447700900555@s.whatsapp.net','+44 7700 900555','Charlie Team','Charlie','','','');
	`); err != nil {
		t.Fatal(err)
	}
	_ = cdb.Close()

	// LID.sqlite
	ldb, err := sql.Open("sqlite", filepath.Join(root, "LID.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ldb.Exec(`
		PRAGMA journal_mode=WAL;
		CREATE TABLE ZWAPHONENUMBERLIDPAIR (Z_PK INTEGER PRIMARY KEY, ZLID TEXT, ZPHONENUMBER TEXT);
		INSERT INTO ZWAPHONENUMBERLIDPAIR VALUES (1,'111222333444','447700900123');
	`); err != nil {
		t.Fatal(err)
	}
	_ = ldb.Close()

	// ChatStorage.sqlite
	db, err := sql.Open("sqlite", filepath.Join(root, "ChatStorage.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	recent := float64(now.Add(-time.Hour).Unix() - 978307200)
	if _, err := db.Exec(`
		PRAGMA journal_mode=WAL;
		CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT, ZLASTMESSAGEDATE REAL, ZUNREADCOUNT INTEGER, ZARCHIVED INTEGER, ZREMOVED INTEGER, ZHIDDEN INTEGER, ZSESSIONTYPE INTEGER);
		CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMEMBERJID TEXT, ZCONTACTNAME TEXT, ZFIRSTNAME TEXT, ZISADMIN INTEGER, ZISACTIVE INTEGER);
		CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH TEXT, ZMEDIAURL TEXT, ZTITLE TEXT, ZVCARDNAME TEXT, ZFILESIZE INTEGER);
		CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZSTANZAID TEXT, ZISFROMME INTEGER, ZMESSAGEDATE REAL, ZTEXT TEXT, ZMESSAGETYPE INTEGER, ZSTARRED INTEGER, ZFROMJID TEXT, ZTOJID TEXT, ZPUSHNAME TEXT, ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER);
		CREATE TABLE ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID TEXT, ZPUSHNAME TEXT);
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ZWACHATSESSION VALUES
		(1,'447700900123@s.whatsapp.net','Alice Example',?,1,0,0,0,0),
		(2,'447700900999@s.whatsapp.net','Bob Secret',?,0,0,0,0,0),
		(3,'120363012345678901@g.us','Team Group',?,2,0,0,0,1)`, recent, recent, recent); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ZWAGROUPMEMBER VALUES
		(10,3,'447700900555@s.whatsapp.net','Charlie Team','Charlie',0,1),
		(11,3,'447700900888@s.whatsapp.net','+44 7700 900888','',0,1)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ZWAMEDIAITEM VALUES
		(1,11,?,'','','',100),
		(2,12,?,'','','',200),
		(3,21,?,'','','',300)`, voiceRel, imgRel, bobRel); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ZWAMESSAGE VALUES
		(10,1,'a1',0,?,'Meet at 3pm for coffee',0,0,'447700900123@s.whatsapp.net','','Alice Example',NULL,NULL),
		(11,1,'a2-voice',0,?,'',3,0,'447700900123@s.whatsapp.net','','Alice Example',NULL,1),
		(12,1,'a3-img',0,?,'Menu photo',1,0,'447700900123@s.whatsapp.net','','Alice Example',NULL,2),
		(13,1,'a4-sys',0,?,'End-to-end encrypted',6,0,'447700900123@s.whatsapp.net','','',NULL,NULL),
		(20,2,'b1',0,?,'SECRET_SALARY_CODE coffee',0,0,'447700900999@s.whatsapp.net','','Bob',NULL,NULL),
		(21,2,'b2-img',0,?,'Bob photo',1,0,'447700900999@s.whatsapp.net','','Bob',NULL,3),
		(30,3,'g1',0,?,'Hey @111222333444 group dinner tonight',0,0,'447700900555@s.whatsapp.net','','Charlie',10,NULL),
		(31,3,'g2',0,?,'Count me in',0,0,'447700900888@s.whatsapp.net','','+44 7700 900888',11,NULL),
		(32,3,'g3-evt',0,?,'Charlie updated group icon',10,0,'447700900555@s.whatsapp.net','','',10,NULL)`,
		recent, recent+1, recent+2, recent+3, recent, recent+1, recent, recent+1, recent+2); err != nil {
		t.Fatal(err)
	}
	return root
}

func assertNoPrivacyLeak(t *testing.T, label, body string) {
	t.Helper()
	forbidden := []string{
		"447700900123",
		"447700900999",
		"447700900555",
		"447700900888",
		"111222333444",
		"999888777666",
		"120363012345678901",
		"@s.whatsapp.net",
		"@lid",
		"@g.us",
		"whatsapp://",
		"senderJid",
		"phoneDigits",
	}
	for _, needle := range forbidden {
		if strings.Contains(body, needle) {
			t.Fatalf("PRIVACY VIOLATION in %s: response contains %q:\n%s", label, needle, body)
		}
	}
}

func TestGatewayHTTP_FullWireContractPrivacyAndContainment(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	container := seedTestWhatsApp(t, now)
	stageDir := t.TempDir()

	clk := &fakeClock{now: now}
	pres := &fakePresence{allow: false}
	asr := &fakeTranscriber{text: "Hey, running five minutes late"}
	op := &fakeOpener{}
	ds := &fakeDesktopStatus{running: true}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	svc := gateway.New(
		sqlitedesktop.New(container),
		pres,
		asr,
		op,
		clk,
		stageDir,
	)
	svc.SetDesktopStatusChecker(ds)
	srv := httptest.NewServer(httpapi.NewHandler(svc, logger))
	defer srv.Close()

	// 1. Health contract includes version 0.2.0 and live whatsappDesktopRunning flag
	resp, err := http.Get(srv.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	healthBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(healthBody) != `{"backend":"sqlite-desktop","ok":true,"version":"0.2.0","whatsappDesktopRunning":true}` {
		t.Fatalf("unexpected /health (%d): %s", resp.StatusCode, healthBody)
	}

	ds.running = false
	resp, err = http.Get(srv.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	healthDownBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(healthDownBody) != `{"backend":"sqlite-desktop","ok":true,"version":"0.2.0","whatsappDesktopRunning":false}` {
		t.Fatalf("unexpected /health when desktop stopped (%d): %s", resp.StatusCode, healthDownBody)
	}
	ds.running = true

	// 2. Fork A Touch ID: GET /admin/chats, GET /admin/grants, and POST /admin/open-app require NO Touch ID;
	// POST /admin/grants IS Touch ID gated.
	resp, err = http.Get(srv.URL + "/admin/chats")
	if err != nil {
		t.Fatal(err)
	}
	adminChatsBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /admin/chats: got %d, want 200: %s", resp.StatusCode, adminChatsBody)
	}
	if pres.calls != 0 {
		t.Fatalf("GET /admin/chats must not trigger Touch ID, got %d calls", pres.calls)
	}
	if strings.Contains(adminChatsBody, "phoneDigits") {
		t.Fatalf("GET /admin/chats must omit raw phoneDigits: %s", adminChatsBody)
	}
	if !strings.Contains(adminChatsBody, `"canDirectPrefill":true`) {
		t.Fatalf("GET /admin/chats missing canDirectPrefill: %s", adminChatsBody)
	}

	resp, err = http.Post(srv.URL+"/admin/open-app", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	openAppBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(openAppBody) != `{"opened":true}` || op.openAppCalls != 1 || pres.calls != 0 {
		t.Fatalf("POST /admin/open-app: status=%d body=%s openAppCalls=%d touchIDCalls=%d", resp.StatusCode, openAppBody, op.openAppCalls, pres.calls)
	}

	resp, err = http.Get(srv.URL + "/admin/grants")
	if err != nil {
		t.Fatal(err)
	}
	emptyGrantsBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || strings.TrimSpace(emptyGrantsBody) != `{"grants":[]}` || pres.calls != 0 {
		t.Fatalf("GET /admin/grants (empty): status=%d body=%s touchIDCalls=%d", resp.StatusCode, emptyGrantsBody, pres.calls)
	}

	mintBody := `{"chatJids":["447700900123@s.whatsapp.net","120363012345678901@g.us"],"tier":"draft-only","allowMedia":true,"windowDays":30,"ttlMinutes":60,"label":"primary"}`
	resp, err = http.Post(srv.URL+"/admin/grants", "application/json", strings.NewReader(mintBody))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("POST /admin/grants when Touch ID denied: got %d, want 403", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// 3. Mint grant scoped to Alice + Team Group (NOT Bob)
	pres.allow = true
	resp, err = http.Post(srv.URL+"/admin/grants", "application/json", strings.NewReader(mintBody))
	if err != nil {
		t.Fatal(err)
	}
	mintRespBody := readAll(t, resp)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /admin/grants: got %d, want 201: %s", resp.StatusCode, mintRespBody)
	}
	assertNoPrivacyLeak(t, "POST /admin/grants", mintRespBody)

	var minted gateway.MintedGrant
	if err := json.Unmarshal([]byte(mintRespBody), &minted); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(minted.Token, "wa_cap_") || !strings.HasPrefix(minted.GrantID, "gr_") {
		t.Fatalf("unexpected grant response: %+v", minted)
	}
	if len(minted.Chats) != 2 || minted.Chats[0].Handle.String() != "chat_1" || minted.Chats[1].Handle.String() != "chat_2" {
		t.Fatalf("unexpected grant chats: %+v", minted.Chats)
	}
	if !strings.Contains(pres.lastReason, "Alice Example") || !strings.Contains(pres.lastReason, "Team Group") || !strings.Contains(pres.lastReason, "draft-only") || !strings.Contains(pres.lastReason, "(1 hour)") {
		t.Fatalf("Touch ID reason must identify chats, tier, and duration, got %q", pres.lastReason)
	}

	// Mint until-revoked grant via explicit JSON null ttlMinutes and verify GET /admin/grants
	untilRevokedMint := `{"chatJids":["447700900123@s.whatsapp.net"],"tier":"read-only","allowMedia":false,"windowDays":30,"ttlMinutes":null,"label":"forever"}`
	resp, err = http.Post(srv.URL+"/admin/grants", "application/json", strings.NewReader(untilRevokedMint))
	if err != nil {
		t.Fatal(err)
	}
	foreverRespBody := readAll(t, resp)
	if resp.StatusCode != http.StatusCreated || !strings.Contains(foreverRespBody, `"expiresAt":null`) {
		t.Fatalf("POST /admin/grants (ttlMinutes:null): status=%d body=%s", resp.StatusCode, foreverRespBody)
	}
	if !strings.Contains(pres.lastReason, "(until revoked)") {
		t.Fatalf("expected (until revoked) in Touch ID reason, got %q", pres.lastReason)
	}
	var foreverGrant gateway.MintedGrant
	if err := json.Unmarshal([]byte(foreverRespBody), &foreverGrant); err != nil {
		t.Fatal(err)
	}

	resp, err = http.Get(srv.URL + "/admin/grants")
	if err != nil {
		t.Fatal(err)
	}
	adminGrantsBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /admin/grants: %d %s", resp.StatusCode, adminGrantsBody)
	}
	if strings.Contains(adminGrantsBody, "wa_cap_") {
		t.Fatalf("SECURITY VIOLATION: GET /admin/grants leaked raw token: %s", adminGrantsBody)
	}
	if !strings.Contains(adminGrantsBody, minted.GrantID) || !strings.Contains(adminGrantsBody, foreverGrant.GrantID) || !strings.Contains(adminGrantsBody, `"expiresAt":null`) {
		t.Fatalf("GET /admin/grants missing expected grant metadata: %s", adminGrantsBody)
	}
	assertNoPrivacyLeak(t, "GET /admin/grants", adminGrantsBody)

	authedReq := func(token, method, path, body string) *http.Response {
		t.Helper()
		var r io.Reader
		if body != "" {
			r = bytes.NewReader([]byte(body))
		}
		req, err := http.NewRequest(method, srv.URL+path, r)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	// 5. GET /v1/chats -> opaque handles, freshness status, zero PII
	res := authedReq(minted.Token, "GET", "/v1/chats", "")
	chatsBody := readAll(t, res)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/chats: %d %s", res.StatusCode, chatsBody)
	}
	if !strings.Contains(chatsBody, `"whatsappDesktopRunning":true`) || strings.Contains(chatsBody, `"staleWarning"`) {
		t.Fatalf("GET /v1/chats freshness when running: %s", chatsBody)
	}
	assertNoPrivacyLeak(t, "GET /v1/chats", chatsBody)

	// When WhatsApp Desktop is stopped, /v1/chats, /v1/chats/{handle}/messages, and /v1/search include staleWarning.
	ds.running = false
	for _, ep := range []string{"/v1/chats", "/v1/chats/chat_1/messages", "/v1/search?q=coffee"} {
		r := authedReq(minted.Token, "GET", ep, "")
		b := readAll(t, r)
		if r.StatusCode != http.StatusOK {
			t.Fatalf("GET %s when desktop stopped: %d %s", ep, r.StatusCode, b)
		}
		if !strings.Contains(b, `"whatsappDesktopRunning":false`) || !strings.Contains(b, httpapi.StaleDesktopWarning) {
			t.Fatalf("GET %s missing staleWarning when desktop stopped: %s", ep, b)
		}
		assertNoPrivacyLeak(t, "stale "+ep, b)
	}
	ds.running = true

	// 6. GET /v1/chats/chat_1/messages -> default excludes system message; includeSystem=true includes it; ?after= filters strictly
	res = authedReq(minted.Token, "GET", "/v1/chats/chat_1/messages", "")
	aliceMsgsBody := readAll(t, res)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET chat_1 messages: %d %s", res.StatusCode, aliceMsgsBody)
	}
	if !strings.Contains(aliceMsgsBody, `"whatsappDesktopRunning":true`) || strings.Contains(aliceMsgsBody, `"staleWarning"`) {
		t.Fatalf("GET chat_1 messages freshness when running: %s", aliceMsgsBody)
	}
	assertNoPrivacyLeak(t, "GET /v1/chats/chat_1/messages", aliceMsgsBody)
	var msgResp struct {
		Messages []gateway.AgentMessageView `json:"messages"`
	}
	if err := json.Unmarshal([]byte(aliceMsgsBody), &msgResp); err != nil {
		t.Fatal(err)
	}
	if len(msgResp.Messages) != 3 {
		t.Fatalf("got %d non-system messages for chat_1, want 3", len(msgResp.Messages))
	}
	// Verify mediaKind/mediaSize always present in JSON even when hasMedia is false
	if !strings.Contains(aliceMsgsBody, `"hasMedia":false,"mediaKind":"","mediaSize":0`) {
		t.Fatalf("expected explicit empty mediaKind/mediaSize in JSON: %s", aliceMsgsBody)
	}

	// Incremental ?after= cursor (strict >)
	cursor := url.QueryEscape(msgResp.Messages[0].Timestamp.Format(time.RFC3339Nano))
	resAfter := authedReq(minted.Token, "GET", "/v1/chats/chat_1/messages?after="+cursor, "")
	afterBody := readAll(t, resAfter)
	if resAfter.StatusCode != http.StatusOK {
		t.Fatalf("GET chat_1 messages?after: %d %s", resAfter.StatusCode, afterBody)
	}
	var afterResp struct {
		Messages []gateway.AgentMessageView `json:"messages"`
	}
	if err := json.Unmarshal([]byte(afterBody), &afterResp); err != nil {
		t.Fatal(err)
	}
	if len(afterResp.Messages) != 2 || afterResp.Messages[0].ID != "a2-voice" {
		t.Fatalf("expected strictly 2 messages after a1, got %+v", afterResp.Messages)
	}

	// Invalid ?after= -> 400
	resBadAfter := authedReq(minted.Token, "GET", "/v1/chats/chat_1/messages?after=not-a-timestamp", "")
	_ = resBadAfter.Body.Close()
	if resBadAfter.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid ?after=: got %d, want 400", resBadAfter.StatusCode)
	}

	res = authedReq(minted.Token, "GET", "/v1/chats/chat_1/messages?includeSystem=true", "")
	aliceWithSysBody := readAll(t, res)
	_ = json.Unmarshal([]byte(aliceWithSysBody), &msgResp)
	if len(msgResp.Messages) != 4 {
		t.Fatalf("got %d messages with includeSystem=true, want 4", len(msgResp.Messages))
	}

	// 7. GET /v1/chats/chat_2/messages -> resolves @<lid> mention, sanitizes raw phone sender to "Member"
	res = authedReq(minted.Token, "GET", "/v1/chats/chat_2/messages", "")
	groupBody := readAll(t, res)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET chat_2 messages: %d %s", res.StatusCode, groupBody)
	}
	assertNoPrivacyLeak(t, "GET /v1/chats/chat_2/messages", groupBody)
	if !strings.Contains(groupBody, "Hey @Alice Example group dinner tonight") {
		t.Fatalf("expected resolved @Alice Example mention in %s", groupBody)
	}
	if !strings.Contains(groupBody, `"senderName":"Member"`) {
		t.Fatalf("expected raw phone sender substituted with Member in %s", groupBody)
	}

	// 8. Isolation: unknown handle, raw Bob JID, and ghost JID return byte-identical 403
	resUnknown := authedReq(minted.Token, "GET", "/v1/chats/chat_99/messages", "")
	bodyUnknown := readAll(t, resUnknown)
	resBobJID := authedReq(minted.Token, "GET", "/v1/chats/447700900999@s.whatsapp.net/messages", "")
	bodyBobJID := readAll(t, resBobJID)
	resGhost := authedReq(minted.Token, "GET", "/v1/chats/999999999999@s.whatsapp.net/messages", "")
	bodyGhost := readAll(t, resGhost)
	if resUnknown.StatusCode != http.StatusForbidden || resBobJID.StatusCode != http.StatusForbidden || resGhost.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403/403/403 got %d/%d/%d", resUnknown.StatusCode, resBobJID.StatusCode, resGhost.StatusCode)
	}
	if bodyUnknown != bodyBobJID || bodyBobJID != bodyGhost {
		t.Fatalf("existence oracle detected:\nunknown=%q\nbob=%q\nghost=%q", bodyUnknown, bodyBobJID, bodyGhost)
	}

	// 9. Search "coffee" -> returns ONLY Alice (never Bob's secret)
	resSearch := authedReq(minted.Token, "GET", "/v1/search?q=coffee", "")
	searchBody := readAll(t, resSearch)
	if resSearch.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/search: %d %s", resSearch.StatusCode, searchBody)
	}
	assertNoPrivacyLeak(t, "GET /v1/search", searchBody)
	if strings.Contains(searchBody, "SECRET_SALARY_CODE") {
		t.Fatalf("CRITICAL: search leaked Bob's secret: %s", searchBody)
	}
	_ = json.Unmarshal([]byte(searchBody), &msgResp)
	if len(msgResp.Messages) != 1 || msgResp.Messages[0].ID != "a1" || msgResp.Messages[0].ChatHandle.String() != "chat_1" {
		t.Fatalf("unexpected search hits: %+v", msgResp.Messages)
	}

	// 10. Stage media & transcribe audio
	resMedia := authedReq(minted.Token, "GET", "/v1/chats/chat_1/messages/a3-img/media", "")
	mediaBody := readAll(t, resMedia)
	if resMedia.StatusCode != http.StatusOK {
		t.Fatalf("GET media: %d %s", resMedia.StatusCode, mediaBody)
	}
	assertNoPrivacyLeak(t, "GET media", mediaBody)
	var staged gateway.StagedMediaView
	_ = json.Unmarshal([]byte(mediaBody), &staged)
	if !strings.HasPrefix(staged.StagedPath, stageDir) || strings.Contains(staged.StagedPath, container) {
		t.Fatalf("stagedPath must be inside stageDir, got %q", staged.StagedPath)
	}

	resASR := authedReq(minted.Token, "POST", "/v1/chats/chat_1/messages/a2-voice/transcribe", "{}")
	asrBody := readAll(t, resASR)
	if resASR.StatusCode != http.StatusOK {
		t.Fatalf("POST transcribe: %d %s", resASR.StatusCode, asrBody)
	}
	var tr ports.Transcript
	_ = json.Unmarshal([]byte(asrBody), &tr)
	if tr.Text != "Hey, running five minutes late" {
		t.Fatalf("unexpected transcript: %+v", tr)
	}

	// Non-audio transcribe returns 400
	resBadASR := authedReq(minted.Token, "POST", "/v1/chats/chat_1/messages/a3-img/transcribe", "{}")
	_ = resBadASR.Body.Close()
	if resBadASR.StatusCode != http.StatusBadRequest {
		t.Fatalf("transcribe image: got %d, want 400", resBadASR.StatusCode)
	}

	// 11. Draft lifecycle: GET null -> POST rev 0 -> Admin PUT rev 1 -> Agent stale rev 1 (409) -> Admin Open
	resGetDraft := authedReq(minted.Token, "GET", "/v1/chats/chat_1/draft", "")
	getDraftBody := readAll(t, resGetDraft)
	if resGetDraft.StatusCode != http.StatusOK || strings.TrimSpace(getDraftBody) != `{"draft":null}` {
		t.Fatalf("GET empty draft (%d): %s", resGetDraft.StatusCode, getDraftBody)
	}

	resDraft := authedReq(minted.Token, "POST", "/v1/chats/chat_1/draft", `{"text":"See you soon!","revision":0}`)
	draftBody := readAll(t, resDraft)
	if resDraft.StatusCode != http.StatusOK {
		t.Fatalf("POST draft: %d %s", resDraft.StatusCode, draftBody)
	}
	assertNoPrivacyLeak(t, "POST /v1/chats/chat_1/draft", draftBody)
	var draftEnvelope struct {
		Draft gateway.DraftView `json:"draft"`
	}
	_ = json.Unmarshal([]byte(draftBody), &draftEnvelope)
	if draftEnvelope.Draft.Revision != 1 || draftEnvelope.Draft.Mode != domain.DraftModeDMPrefill || !draftEnvelope.Draft.RequiresHumanSend {
		t.Fatalf("unexpected draft: %+v", draftEnvelope.Draft)
	}
	draftID := draftEnvelope.Draft.DraftID.String()

	// Admin lists drafts
	resp, err = http.Get(srv.URL + "/admin/grants/" + minted.GrantID + "/drafts")
	if err != nil {
		t.Fatal(err)
	}
	adminDraftsBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || !strings.Contains(adminDraftsBody, draftID) {
		t.Fatalf("GET admin drafts (%d): %s", resp.StatusCode, adminDraftsBody)
	}
	assertNoPrivacyLeak(t, "GET /admin/grants/{id}/drafts", adminDraftsBody)

	// Admin updates draft (rev 1 -> 2)
	putReq, _ := http.NewRequest("PUT", srv.URL+"/admin/grants/"+minted.GrantID+"/drafts/"+draftID, strings.NewReader(`{"text":"See you at 3:15!","revision":1}`))
	putReq.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatal(err)
	}
	putBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK || !strings.Contains(putBody, `"revision":2`) {
		t.Fatalf("PUT admin draft (%d): %s", resp.StatusCode, putBody)
	}

	// Agent retries with stale rev 1 -> 409 conflict with rev 2 draft
	resConflict := authedReq(minted.Token, "POST", "/v1/chats/chat_1/draft", `{"text":"Stale edit","revision":1}`)
	conflictBody := readAll(t, resConflict)
	if resConflict.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 conflict, got %d: %s", resConflict.StatusCode, conflictBody)
	}
	assertNoPrivacyLeak(t, "409 conflict", conflictBody)
	if !strings.Contains(conflictBody, `"error":"revision conflict"`) || !strings.Contains(conflictBody, `"revision":2`) {
		t.Fatalf("unexpected 409 payload: %s", conflictBody)
	}

	// Admin opens draft -> invokes URLOpener internally, returns NO url/phone over HTTP
	resp, err = http.Post(srv.URL+"/admin/grants/"+minted.GrantID+"/drafts/"+draftID+"/open", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	openBody := readAll(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST open draft (%d): %s", resp.StatusCode, openBody)
	}
	assertNoPrivacyLeak(t, "POST open draft", openBody)
	var opened gateway.OpenedDraft
	if err := json.Unmarshal([]byte(openBody), &opened); err != nil {
		t.Fatal(err)
	}
	if !opened.Opened || opened.Mode != domain.DraftModeDMPrefill {
		t.Fatalf("unexpected open response: %+v (raw: %s)", opened, openBody)
	}
	if len(op.opened) != 1 || op.opened[0] != "whatsapp://send?phone=447700900123&text=See%20you%20at%203%3A15%21" {
		t.Fatalf("URLOpener received unexpected URLs: %v", op.opened)
	}

	// Group draft open -> group_picker URL with no phone=
	resGrpDraft := authedReq(minted.Token, "POST", "/v1/chats/chat_2/draft", `{"text":"Bringing dessert","revision":0}`)
	grpDraftBody := readAll(t, resGrpDraft)
	_ = json.Unmarshal([]byte(grpDraftBody), &draftEnvelope)
	resp, err = http.Post(srv.URL+"/admin/grants/"+minted.GrantID+"/drafts/"+draftEnvelope.Draft.DraftID.String()+"/open", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = readAll(t, resp)
	if len(op.opened) != 2 || op.opened[1] != "whatsapp://send?text=Bringing%20dessert" {
		t.Fatalf("expected group picker URL, got %v", op.opened)
	}

	// 12. Read-only grant rejects drafting with 403 and allowMedia=false rejects media with 403
	roMint := `{"chatJids":["447700900123@s.whatsapp.net"],"tier":"read-only","allowMedia":false,"windowDays":30,"ttlMinutes":60}`
	resp, err = http.Post(srv.URL+"/admin/grants", "application/json", strings.NewReader(roMint))
	if err != nil {
		t.Fatal(err)
	}
	var roGrant gateway.MintedGrant
	_ = json.NewDecoder(resp.Body).Decode(&roGrant)
	_ = resp.Body.Close()

	resRODraft := authedReq(roGrant.Token, "POST", "/v1/chats/chat_1/draft", `{"text":"Nope","revision":0}`)
	roDraftBody := readAll(t, resRODraft)
	if resRODraft.StatusCode != http.StatusForbidden || !strings.Contains(roDraftBody, "grant tier does not permit drafting") {
		t.Fatalf("read-only draft: got %d %s", resRODraft.StatusCode, roDraftBody)
	}
	resROMedia := authedReq(roGrant.Token, "GET", "/v1/chats/chat_1/messages/a3-img/media", "")
	_ = resROMedia.Body.Close()
	if resROMedia.StatusCode != http.StatusForbidden {
		t.Fatalf("allowMedia=false media: got %d, want 403", resROMedia.StatusCode)
	}

	// 13. Revoke grant -> 204, staged media removed, token returns 401
	delReq, _ := http.NewRequest("DELETE", srv.URL+"/admin/grants/"+minted.GrantID, nil)
	resp, err = http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE grant: got %d, want 204", resp.StatusCode)
	}
	if _, err := os.Stat(staged.StagedPath); !os.IsNotExist(err) {
		t.Fatalf("staged media was not cleaned up on revoke: %v", err)
	}
	resRevoked := authedReq(minted.Token, "GET", "/v1/chats", "")
	_ = resRevoked.Body.Close()
	if resRevoked.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token: got %d, want 401", resRevoked.StatusCode)
	}

	// 14. Expiry -> 401 on timed read-only grant, while until-revoked grant stays active and visible on GET /admin/grants
	clk.now = now.Add(61 * time.Minute)
	resExpired := authedReq(roGrant.Token, "GET", "/v1/chats", "")
	_ = resExpired.Body.Close()
	if resExpired.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired token: got %d, want 401", resExpired.StatusCode)
	}
	resForever := authedReq(foreverGrant.Token, "GET", "/v1/chats", "")
	_ = resForever.Body.Close()
	if resForever.StatusCode != http.StatusOK {
		t.Fatalf("until-revoked token after 61m: got %d, want 200", resForever.StatusCode)
	}
	resp, err = http.Get(srv.URL + "/admin/grants")
	if err != nil {
		t.Fatal(err)
	}
	remainingGrants := readAll(t, resp)
	if strings.Contains(remainingGrants, roGrant.GrantID) || !strings.Contains(remainingGrants, foreverGrant.GrantID) {
		t.Fatalf("GET /admin/grants must omit expired grants and keep until-revoked: %s", remainingGrants)
	}
}

func readAll(t *testing.T, r *http.Response) string {
	t.Helper()
	defer func() { _ = r.Body.Close() }()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(r.Body)
	return buf.String()
}
