package gateway_test

import (
	"context"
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

type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

type fakePresence struct {
	allow      bool
	lastReason string
}

func (p *fakePresence) Verify(_ context.Context, reason string) error {
	p.lastReason = reason
	if !p.allow {
		return domain.ErrPresenceDenied
	}
	return nil
}

type fakeOpener struct {
	opened []string
}

func (o *fakeOpener) Open(_ context.Context, rawURL string) error {
	o.opened = append(o.opened, rawURL)
	return nil
}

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
		TTLMinutes: 60,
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
