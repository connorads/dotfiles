package gateway_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"wa-gateway/internal/domain"
	"wa-gateway/internal/gateway"
	"wa-gateway/internal/ports"
)

func intPtr(v int) *int { return &v }

type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

type fakePresence struct {
	allow      bool
	calls      int
	lastReason string
}

func (p *fakePresence) Verify(_ context.Context, reason string) error {
	p.calls++
	p.lastReason = reason
	if !p.allow {
		return domain.ErrPresenceDenied
	}
	return nil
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

type fakeTranscriber struct{ text string }

func (f *fakeTranscriber) Transcribe(_ context.Context, _ string) (ports.Transcript, error) {
	return ports.Transcript{Text: f.text, Engine: "fluidaudiocli", Cached: false}, nil
}

type fakeArchive struct {
	chats   []domain.Chat
	aliases map[domain.ChatJID][]domain.ChatJID
	msgs    []domain.Message
	media   map[string]ports.MediaDescriptor
}

func (a *fakeArchive) ListAllChats(context.Context) ([]domain.Chat, error) { return a.chats, nil }

func (a *fakeArchive) ResolveAliases(_ context.Context, jids []domain.ChatJID) (map[domain.ChatJID][]domain.ChatJID, error) {
	out := map[domain.ChatJID][]domain.ChatJID{}
	for _, j := range jids {
		if al, ok := a.aliases[j]; ok {
			out[j] = al
		} else {
			out[j] = []domain.ChatJID{j}
		}
	}
	return out, nil
}

func (a *fakeArchive) ListScopedChats(_ context.Context, allowed []domain.AuthorizedChat) ([]domain.Chat, error) {
	set := map[domain.ChatJID]bool{}
	for _, p := range allowed {
		set[p.ChatJID()] = true
	}
	var out []domain.Chat
	for _, c := range a.chats {
		if set[c.JID] {
			out = append(out, c)
		}
	}
	return out, nil
}

func (a *fakeArchive) ReadScopedMessages(_ context.Context, proofs []domain.AuthorizedChat, _ ports.MessageQuery) ([]domain.Message, error) {
	set := map[domain.ChatJID]bool{}
	for _, p := range proofs {
		set[p.ChatJID()] = true
	}
	var out []domain.Message
	for _, m := range a.msgs {
		if set[m.ChatJID] {
			out = append(out, m)
		}
	}
	return out, nil
}

func (a *fakeArchive) SearchScopedMessages(_ context.Context, allowed []domain.AuthorizedChat, query string, _ ports.MessageQuery) ([]domain.Message, error) {
	set := map[domain.ChatJID]bool{}
	for _, p := range allowed {
		set[p.ChatJID()] = true
	}
	var out []domain.Message
	for _, m := range a.msgs {
		if set[m.ChatJID] && strings.Contains(strings.ToLower(m.Text), strings.ToLower(query)) {
			out = append(out, m)
		}
	}
	return out, nil
}

func (a *fakeArchive) ResolveScopedMedia(_ context.Context, proofs []domain.AuthorizedChat, messageID string) (ports.MediaDescriptor, error) {
	for _, p := range proofs {
		if !p.AllowMedia() {
			return ports.MediaDescriptor{}, domain.ErrMediaNotAllowed
		}
	}
	desc, ok := a.media[messageID]
	if !ok {
		return ports.MediaDescriptor{}, domain.ErrMediaNotFound
	}
	return desc, nil
}

func TestService_OpaqueHandlesDraftOptimisticConcurrencyAndOpen(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	aliceJID, _ := domain.ParseChatJID("447700900123@s.whatsapp.net")
	aliceLID, _ := domain.ParseChatJID("111222333444@lid")
	groupJID, _ := domain.ParseChatJID("120363012345678901@g.us")

	stageDir := t.TempDir()
	srcMedia := filepath.Join(t.TempDir(), "img.jpg")
	if err := os.WriteFile(srcMedia, []byte("img-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	arch := &fakeArchive{
		chats: []domain.Chat{
			{JID: aliceJID, Name: "Alice Example", Kind: domain.ChatKindDM, PhoneDigits: "447700900123", LastMessageAt: now, MessageCount: 2},
			{JID: groupJID, Name: "Launch Team", Kind: domain.ChatKindGroup, LastMessageAt: now.Add(-time.Minute), MessageCount: 5},
		},
		aliases: map[domain.ChatJID][]domain.ChatJID{
			aliceJID: {aliceJID, aliceLID},
		},
		msgs: []domain.Message{
			{ID: "m1", ChatJID: aliceJID, CanonicalSender: aliceJID.String(), SenderName: "Alice Example", Text: "Hello", MessageType: "text"},
			{ID: "m2", ChatJID: aliceLID, CanonicalSender: aliceJID.String(), SenderName: "+44 7700 900123", Text: "Follow-up", MessageType: "text"},
		},
		media: map[string]ports.MediaDescriptor{
			"m-img": {MessageID: "m-img", ChatJID: aliceJID, Kind: "image", SourcePath: srcMedia, SizeBytes: 9},
		},
	}

	clk := &fakeClock{now: now}
	pres := &fakePresence{allow: true}
	op := &fakeOpener{}
	svc := gateway.New(arch, pres, &fakeTranscriber{text: "ok"}, op, clk, stageDir)
	ctx := context.Background()

	// Mint grant for Alice + Group
	minted, err := svc.AdminMintGrant(ctx, gateway.MintGrantRequest{
		ChatJIDs:   []string{aliceJID.String(), groupJID.String()},
		Tier:       "draft-only",
		AllowMedia: true,
		WindowDays: 30,
		TTLMinutes: intPtr(60),
	})
	if err != nil {
		t.Fatalf("AdminMintGrant: %v", err)
	}
	if len(minted.Chats) != 2 || minted.Chats[0].Handle.String() != "chat_1" || minted.Chats[1].Handle.String() != "chat_2" {
		t.Fatalf("unexpected minted chats: %+v", minted.Chats)
	}
	if !minted.Chats[0].CanDirectPrefill || minted.Chats[1].CanDirectPrefill {
		t.Fatalf("unexpected canDirectPrefill flags: %+v", minted.Chats)
	}

	// Messages use deterministic salted sender_<8hex> and sanitize phone-only names to "Member"
	msgs, err := svc.AgentReadMessages(ctx, minted.Token, "chat_1", ports.MessageQuery{Limit: 10})
	if err != nil {
		t.Fatalf("AgentReadMessages: %v", err)
	}
	if len(msgs) != 2 {
		t.Fatalf("got %d msgs, want 2", len(msgs))
	}
	if msgs[0].SenderHandle != msgs[1].SenderHandle {
		t.Fatalf("canonical sender aliases must share SenderHandle: %q != %q", msgs[0].SenderHandle, msgs[1].SenderHandle)
	}
	if msgs[1].SenderName != "Member" {
		t.Fatalf("phone-only senderName must be Member, got %q", msgs[1].SenderName)
	}

	// Draft create (revision=0 -> 1)
	d1, err := svc.AgentUpsertDraft(ctx, minted.Token, "chat_1", "Draft v1", 0)
	if err != nil {
		t.Fatalf("AgentUpsertDraft(rev 0): %v", err)
	}
	if d1.Revision != 1 || d1.Mode != domain.DraftModeDMPrefill || !d1.RequiresHumanSend {
		t.Fatalf("unexpected draft v1: %+v", d1)
	}

	// Human edits draft via admin (revision=1 -> 2)
	d2, err := svc.AdminUpdateDraft(ctx, minted.GrantID, d1.DraftID.String(), "Human edited v2", 1)
	if err != nil {
		t.Fatalf("AdminUpdateDraft: %v", err)
	}
	if d2.Revision != 2 || d2.Text != "Human edited v2" {
		t.Fatalf("unexpected draft v2: %+v", d2)
	}

	// Agent retries with stale revision=1 -> RevisionConflictError carrying rev 2
	_, err = svc.AgentUpsertDraft(ctx, minted.Token, "chat_1", "Stale agent overwrite", 1)
	var conflict *gateway.RevisionConflictError
	if !errors.As(err, &conflict) || conflict.Current == nil || conflict.Current.Revision != 2 {
		t.Fatalf("expected RevisionConflictError with rev 2, got %v", err)
	}

	// Admin opens draft -> URLOpener receives resolved whatsapp:// URL, response omits URL
	opened, err := svc.AdminOpenDraft(ctx, minted.GrantID, d1.DraftID.String())
	if err != nil {
		t.Fatalf("AdminOpenDraft: %v", err)
	}
	if !opened.Opened || opened.Mode != domain.DraftModeDMPrefill {
		t.Fatalf("unexpected opened result: %+v", opened)
	}
	if len(op.opened) != 1 || op.opened[0] != "whatsapp://send?phone=447700900123&text=Human%20edited%20v2" {
		t.Fatalf("unexpected opened URLs: %v", op.opened)
	}

	// Stage media, then revoke grant -> staged file and drafts must be cleaned up
	staged, err := svc.AgentStageMedia(ctx, minted.Token, "chat_1", "m-img")
	if err != nil {
		t.Fatalf("AgentStageMedia: %v", err)
	}
	if _, err := os.Stat(staged.StagedPath); err != nil {
		t.Fatalf("staged media missing: %v", err)
	}

	if err := svc.AdminRevokeGrant(ctx, minted.GrantID); err != nil {
		t.Fatalf("AdminRevokeGrant: %v", err)
	}
	if _, err := os.Stat(staged.StagedPath); !os.IsNotExist(err) {
		t.Fatalf("staged media must be removed on revoke, err=%v", err)
	}
	if _, err := svc.AdminListDrafts(ctx, minted.GrantID); !errors.Is(err, gateway.ErrAdminGrantNotFound) {
		t.Fatalf("expected ErrAdminGrantNotFound after revoke, got %v", err)
	}
}

func TestService_ForkATouchIDDurationsAndAdminOpenApp(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	aliceJID, _ := domain.ParseChatJID("447700900123@s.whatsapp.net")
	groupJID, _ := domain.ParseChatJID("120363012345678901@g.us")

	arch := &fakeArchive{
		chats: []domain.Chat{
			{JID: aliceJID, Name: "Alice", Kind: domain.ChatKindDM, PhoneDigits: "447700900123", LastMessageAt: now},
			{JID: groupJID, Name: "Team Group", Kind: domain.ChatKindGroup, LastMessageAt: now},
		},
	}
	clk := &fakeClock{now: now}
	pres := &fakePresence{allow: false}
	op := &fakeOpener{}
	ds := &fakeDesktopStatus{running: true}

	svc := gateway.New(arch, pres, &fakeTranscriber{text: "ok"}, op, clk, t.TempDir())
	svc.SetDesktopStatusChecker(ds)
	ctx := context.Background()

	// Fork A: AdminListChats succeeds without invoking Touch ID even when presence would deny.
	chats, err := svc.AdminListChats(ctx)
	if err != nil {
		t.Fatalf("AdminListChats should not require Touch ID: %v", err)
	}
	if len(chats) != 2 || pres.calls != 0 {
		t.Fatalf("expected 2 chats and 0 Touch ID calls, got %d chats, %d calls", len(chats), pres.calls)
	}

	// AdminOpenApp and DesktopStatusChecker.
	if !svc.IsWhatsAppDesktopRunning(ctx) {
		t.Fatalf("expected IsWhatsAppDesktopRunning=true")
	}
	ds.running = false
	if svc.IsWhatsAppDesktopRunning(ctx) {
		t.Fatalf("expected IsWhatsAppDesktopRunning=false")
	}
	if err := svc.AdminOpenApp(ctx); err != nil || op.openAppCalls != 1 {
		t.Fatalf("AdminOpenApp: err=%v calls=%d", err, op.openAppCalls)
	}

	// Mint with negative TTL fails fast before Touch ID.
	if _, err := svc.AdminMintGrant(ctx, gateway.MintGrantRequest{
		ChatJIDs:   []string{aliceJID.String()},
		Tier:       "read-only",
		TTLMinutes: intPtr(-5),
	}); !errors.Is(err, domain.ErrInvalidTTL) {
		t.Fatalf("expected ErrInvalidTTL, got %v", err)
	}
	if pres.calls != 0 {
		t.Fatalf("invalid TTL must fail before Touch ID, got %d calls", pres.calls)
	}

	pres.allow = true

	// Omitted TTL -> default 7 days (10080 min).
	gDefault, err := svc.AdminMintGrant(ctx, gateway.MintGrantRequest{
		ChatJIDs: []string{aliceJID.String()},
		Tier:     "read-only",
	})
	if err != nil {
		t.Fatalf("mint default TTL: %v", err)
	}
	wantReason := "Grant WhatsApp read-only access (7 days) to: Alice (dm)"
	if pres.lastReason != wantReason {
		t.Fatalf("Touch ID reason:\n got: %q\nwant: %q", pres.lastReason, wantReason)
	}
	if gDefault.ExpiresAt == nil || !gDefault.ExpiresAt.Equal(now.Add(7*24*time.Hour)) {
		t.Fatalf("default ExpiresAt = %v, want %v", gDefault.ExpiresAt, now.Add(7*24*time.Hour))
	}

	// Explicit JSON null -> until revoked (expiresAt: null).
	var reqNull gateway.MintGrantRequest
	if err := json.Unmarshal([]byte(`{"chatJids":["120363012345678901@g.us"],"tier":"draft-only","ttlMinutes":null}`), &reqNull); err != nil {
		t.Fatalf("unmarshal null ttl: %v", err)
	}
	gNull, err := svc.AdminMintGrant(ctx, reqNull)
	if err != nil {
		t.Fatalf("mint null TTL: %v", err)
	}
	wantNullReason := "Grant WhatsApp draft-only access (until revoked) to: Team Group (group)"
	if pres.lastReason != wantNullReason {
		t.Fatalf("Touch ID reason:\n got: %q\nwant: %q", pres.lastReason, wantNullReason)
	}
	if gNull.ExpiresAt != nil {
		t.Fatalf("until-revoked ExpiresAt must be nil, got %v", gNull.ExpiresAt)
	}
	rawJSON, _ := json.Marshal(gNull)
	if !strings.Contains(string(rawJSON), `"expiresAt":null`) {
		t.Fatalf("expected JSON expiresAt:null, got %s", rawJSON)
	}

	// 24 hours (1440 min) and 30d cap (>43200 min).
	for _, tc := range []struct {
		ttl      int
		wantText string
		wantExp  time.Time
	}{
		{60, "(1 hour)", now.Add(time.Hour)},
		{1440, "(24 hours)", now.Add(24 * time.Hour)},
		{99999, "(30 days)", now.Add(30 * 24 * time.Hour)},
		{0, "(until revoked)", time.Time{}},
	} {
		g, err := svc.AdminMintGrant(ctx, gateway.MintGrantRequest{
			ChatJIDs:   []string{aliceJID.String()},
			Tier:       "read-only",
			TTLMinutes: intPtr(tc.ttl),
		})
		if err != nil {
			t.Fatalf("mint ttl=%d: %v", tc.ttl, err)
		}
		if !strings.Contains(pres.lastReason, tc.wantText) {
			t.Fatalf("ttl=%d reason %q missing %q", tc.ttl, pres.lastReason, tc.wantText)
		}
		if tc.wantExp.IsZero() {
			if g.ExpiresAt != nil {
				t.Fatalf("ttl=0 expected nil ExpiresAt, got %v", g.ExpiresAt)
			}
		} else if g.ExpiresAt == nil || !g.ExpiresAt.Equal(tc.wantExp) {
			t.Fatalf("ttl=%d ExpiresAt = %v, want %v", tc.ttl, g.ExpiresAt, tc.wantExp)
		}
	}
}

func TestService_GrantPersistenceAcrossRestart(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	aliceJID, _ := domain.ParseChatJID("447700900123@s.whatsapp.net")
	aliceLID, _ := domain.ParseChatJID("111222333444@lid")

	arch := &fakeArchive{
		chats: []domain.Chat{
			{JID: aliceJID, Name: "Alice Example", Kind: domain.ChatKindDM, PhoneDigits: "447700900123", LastMessageAt: now, MessageCount: 1},
		},
		aliases: map[domain.ChatJID][]domain.ChatJID{
			aliceJID: {aliceJID, aliceLID},
		},
		msgs: []domain.Message{
			{ID: "m1", ChatJID: aliceJID, CanonicalSender: aliceJID.String(), SenderName: "Alice Example", Text: "Hello", MessageType: "text"},
		},
	}

	grantsPath := filepath.Join(t.TempDir(), "grants.json")
	clk := &fakeClock{now: now}
	pres := &fakePresence{allow: true}
	op1 := &fakeOpener{}
	stageDir := t.TempDir()

	svc1 := gateway.New(arch, pres, &fakeTranscriber{text: "ok"}, op1, clk, stageDir)
	svc1.SetGrantsFile(grantsPath)
	if err := svc1.LoadGrants(); err != nil {
		t.Fatalf("initial LoadGrants on missing file: %v", err)
	}

	ctx := context.Background()
	// Mint 3 grants: short-lived (30m), long-lived (7d), until-revoked (0).
	gShort, err := svc1.AdminMintGrant(ctx, gateway.MintGrantRequest{
		ChatJIDs:   []string{aliceJID.String()},
		Tier:       "read-only",
		TTLMinutes: intPtr(30),
		Label:      "short",
	})
	if err != nil {
		t.Fatalf("mint short: %v", err)
	}
	gLong, err := svc1.AdminMintGrant(ctx, gateway.MintGrantRequest{
		ChatJIDs:   []string{aliceJID.String()},
		Tier:       "draft-only",
		AllowMedia: true,
		WindowDays: 30,
		TTLMinutes: intPtr(10080),
		Label:      "long",
	})
	if err != nil {
		t.Fatalf("mint long: %v", err)
	}
	gForever, err := svc1.AdminMintGrant(ctx, gateway.MintGrantRequest{
		ChatJIDs:   []string{aliceJID.String()},
		Tier:       "read-only",
		TTLMinutes: intPtr(0),
		Label:      "forever",
	})
	if err != nil {
		t.Fatalf("mint forever: %v", err)
	}

	// Capture sender handle before restart to prove senderSalt persisted identically.
	msgsBefore, err := svc1.AgentReadMessages(ctx, gLong.Token, "chat_1", ports.MessageQuery{Limit: 10})
	if err != nil || len(msgsBefore) != 1 {
		t.Fatalf("AgentReadMessages before restart: %v (len=%d)", err, len(msgsBefore))
	}

	// Verify file permissions (0600) and ZERO raw wa_cap_ tokens on disk.
	info, err := os.Stat(grantsPath)
	if err != nil {
		t.Fatalf("stat grants file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("grants file mode = %o, want 0600", info.Mode().Perm())
	}
	diskBytes, err := os.ReadFile(grantsPath)
	if err != nil {
		t.Fatalf("read grants file: %v", err)
	}
	for _, rawTok := range []string{"wa_cap_", gShort.Token, gLong.Token, gForever.Token} {
		if strings.Contains(string(diskBytes), rawTok) {
			t.Fatalf("SECURITY VIOLATION: grants.json leaked raw token fragment %q", rawTok)
		}
	}

	// Advance clock past gShort expiry (45m) and simulate full process restart.
	clk.now = now.Add(45 * time.Minute)
	op2 := &fakeOpener{}
	svc2 := gateway.New(arch, pres, &fakeTranscriber{text: "ok"}, op2, clk, stageDir)
	svc2.SetGrantsFile(grantsPath)
	if err := svc2.LoadGrants(); err != nil {
		t.Fatalf("LoadGrants after restart: %v", err)
	}

	// Expired short grant was skipped on startup.
	if _, err := svc2.AgentListChats(ctx, gShort.Token); !errors.Is(err, domain.ErrGrantNotFound) {
		t.Fatalf("expired grant after restart: got %v, want ErrGrantNotFound", err)
	}

	// AdminListGrants lists only active grants (gLong + gForever) with expiresAt: null on gForever.
	active := svc2.AdminListGrants(ctx)
	if len(active) != 2 {
		t.Fatalf("expected 2 active grants after restart, got %d: %+v", len(active), active)
	}
	var sawLong, sawForever bool
	for _, g := range active {
		switch g.GrantID {
		case gLong.GrantID:
			sawLong = true
			if g.ExpiresAt == nil || g.Label != "long" {
				t.Fatalf("unexpected reloaded long grant: %+v", g)
			}
		case gForever.GrantID:
			sawForever = true
			if g.ExpiresAt != nil || g.Label != "forever" {
				t.Fatalf("unexpected reloaded forever grant: %+v", g)
			}
		}
	}
	if !sawLong || !sawForever {
		t.Fatalf("missing expected reloaded grants: %+v", active)
	}

	// Reloaded long grant preserves exact SenderHandle (via persisted senderSalt) and draft open prefill.
	msgsAfter, err := svc2.AgentReadMessages(ctx, gLong.Token, "chat_1", ports.MessageQuery{Limit: 10})
	if err != nil || len(msgsAfter) != 1 {
		t.Fatalf("AgentReadMessages after restart: %v", err)
	}
	if msgsAfter[0].SenderHandle != msgsBefore[0].SenderHandle {
		t.Fatalf("SenderHandle changed across restart: %q != %q", msgsAfter[0].SenderHandle, msgsBefore[0].SenderHandle)
	}
	draft, err := svc2.AgentUpsertDraft(ctx, gLong.Token, "chat_1", "After restart", 0)
	if err != nil {
		t.Fatalf("AgentUpsertDraft after restart: %v", err)
	}
	opened, err := svc2.AdminOpenDraft(ctx, gLong.GrantID, draft.DraftID.String())
	if err != nil || !opened.Opened || opened.Mode != domain.DraftModeDMPrefill {
		t.Fatalf("AdminOpenDraft after restart: %+v err=%v", opened, err)
	}

	// Advance clock 10 years -> until-revoked grant STILL works!
	clk.now = now.AddDate(10, 0, 0)
	if _, err := svc2.AgentListChats(ctx, gForever.Token); err != nil {
		t.Fatalf("until-revoked grant failed after 10 years: %v", err)
	}

	// Revoke forever grant, simulate second restart -> revoked grant stays gone.
	if err := svc2.AdminRevokeGrant(ctx, gForever.GrantID); err != nil {
		t.Fatalf("AdminRevokeGrant: %v", err)
	}
	svc3 := gateway.New(arch, pres, &fakeTranscriber{text: "ok"}, &fakeOpener{}, clk, stageDir)
	svc3.SetGrantsFile(grantsPath)
	if err := svc3.LoadGrants(); err != nil {
		t.Fatalf("LoadGrants after revoke: %v", err)
	}
	if _, err := svc3.AgentListChats(ctx, gForever.Token); !errors.Is(err, domain.ErrGrantNotFound) {
		t.Fatalf("revoked grant survived restart: got %v, want ErrGrantNotFound", err)
	}
	if len(svc3.AdminListGrants(ctx)) != 0 {
		t.Fatalf("expected 0 active grants after expiry+revoke, got %d", len(svc3.AdminListGrants(ctx)))
	}
}
