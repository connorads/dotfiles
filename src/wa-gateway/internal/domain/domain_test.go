package domain_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"wa-gateway/internal/domain"
)

func TestParseChatJID(t *testing.T) {
	valid := []string{
		"447700900123@s.whatsapp.net",
		"120363012345678901@g.us",
		"987654321098765@lid",
	}
	for _, raw := range valid {
		jid, err := domain.ParseChatJID(raw)
		if err != nil {
			t.Fatalf("ParseChatJID(%q) unexpected error: %v", raw, err)
		}
		if jid.String() != raw {
			t.Fatalf("got %q, want %q", jid.String(), raw)
		}
	}

	invalid := []string{
		"",
		"   ",
		"not-a-jid",
		"@s.whatsapp.net",
		"123@",
		"../etc/passwd@s.whatsapp.net",
		"447700900123@s.whatsapp.net\n",
		"447700900123 @s.whatsapp.net",
	}
	for _, raw := range invalid {
		if _, err := domain.ParseChatJID(raw); err == nil {
			t.Fatalf("ParseChatJID(%q) expected error, got nil", raw)
		}
	}
}

func TestChatHandleAndDraftIDAndSenderHandle(t *testing.T) {
	h, err := domain.NewChatHandle(1)
	if err != nil || h.String() != "chat_1" {
		t.Fatalf("NewChatHandle(1) = %q, %v", h, err)
	}
	if _, err := domain.NewChatHandle(0); !errors.Is(err, domain.ErrInvalidChatHandle) {
		t.Fatalf("NewChatHandle(0) want ErrInvalidChatHandle, got %v", err)
	}
	for _, valid := range []string{"chat_1", "chat_42"} {
		if parsed, err := domain.ParseChatHandle(valid); err != nil || parsed.String() != valid {
			t.Fatalf("ParseChatHandle(%q) = %q, %v", valid, parsed, err)
		}
	}
	for _, bad := range []string{"", "chat_0", "chat_-1", "chat_01", "chat_abc", "447700900123@s.whatsapp.net"} {
		if _, err := domain.ParseChatHandle(bad); !errors.Is(err, domain.ErrInvalidChatHandle) {
			t.Fatalf("ParseChatHandle(%q) want ErrInvalidChatHandle, got %v", bad, err)
		}
	}

	if id, err := domain.ParseDraftID("dr_0123456789abcdef"); err != nil || id.String() != "dr_0123456789abcdef" {
		t.Fatalf("ParseDraftID valid failed: %q, %v", id, err)
	}
	for _, bad := range []string{"", "dr_", "dr_short", "dr_UPPERCASE123", "other_01234567"} {
		if _, err := domain.ParseDraftID(bad); !errors.Is(err, domain.ErrInvalidDraftID) {
			t.Fatalf("ParseDraftID(%q) want ErrInvalidDraftID, got %v", bad, err)
		}
	}

	saltA := []byte("salt-grant-A-32-bytes-0123456789")
	saltB := []byte("salt-grant-B-32-bytes-0123456789")
	s1 := domain.DeriveSenderHandle(saltA, "447700900123@s.whatsapp.net")
	s2 := domain.DeriveSenderHandle(saltA, "447700900123@s.whatsapp.net")
	sOtherGrant := domain.DeriveSenderHandle(saltB, "447700900123@s.whatsapp.net")
	if s1 != s2 {
		t.Fatalf("DeriveSenderHandle not deterministic: %q != %q", s1, s2)
	}
	if s1 == sOtherGrant {
		t.Fatalf("DeriveSenderHandle must differ across grants: both %q", s1)
	}
	if !strings.HasPrefix(s1.String(), "sender_") || len(s1.String()) != len("sender_")+8 {
		t.Fatalf("unexpected SenderHandle format: %q", s1)
	}
	if parsed, err := domain.ParseSenderHandle(s1.String()); err != nil || parsed != s1 {
		t.Fatalf("ParseSenderHandle(%q) = %q, %v", s1, parsed, err)
	}
	if _, err := domain.ParseSenderHandle("sender_short"); !errors.Is(err, domain.ErrInvalidSenderHandle) {
		t.Fatalf("ParseSenderHandle invalid want ErrInvalidSenderHandle, got %v", err)
	}
}

func TestAuthorizeChat(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	alice := mustJID(t, "447700900123@s.whatsapp.net")
	aliceLID := mustJID(t, "111222333444@lid")
	bob := mustJID(t, "447700900999@s.whatsapp.net")

	grant := domain.Grant{
		ID:          "gr_1",
		AllowedJIDs: []domain.ChatJID{alice, aliceLID},
		Tier:        domain.TierDraftOnly,
		AllowMedia:  true,
		WindowDays:  30,
		CreatedAt:   now.Add(-time.Hour),
		ExpiresAt:   now.Add(time.Hour),
	}

	t.Run("allows scoped primary JID", func(t *testing.T) {
		proof, err := domain.AuthorizeChat(grant, alice, now)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if proof.ChatJID() != alice || proof.Tier() != domain.TierDraftOnly {
			t.Fatalf("unexpected proof: %+v", proof)
		}
	})

	t.Run("allows scoped alias LID", func(t *testing.T) {
		proof, err := domain.AuthorizeChat(grant, aliceLID, now)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if proof.ChatJID() != aliceLID {
			t.Fatalf("got %q, want %q", proof.ChatJID(), aliceLID)
		}
	})

	t.Run("rejects unscoped chat", func(t *testing.T) {
		_, err := domain.AuthorizeChat(grant, bob, now)
		if !errors.Is(err, domain.ErrChatNotInScope) {
			t.Fatalf("got %v, want ErrChatNotInScope", err)
		}
	})

	t.Run("rejects expired grant", func(t *testing.T) {
		_, err := domain.AuthorizeChat(grant, alice, now.Add(2*time.Hour))
		if !errors.Is(err, domain.ErrGrantExpired) {
			t.Fatalf("got %v, want ErrGrantExpired", err)
		}
	})
}

func TestBuildDraftURL(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	alice := mustJID(t, "447700900123@s.whatsapp.net")
	group := mustJID(t, "120363012345678901@g.us")
	lid := mustJID(t, "111222333444@lid")

	readOnlyGrant := domain.Grant{
		ID:          "gr_ro",
		AllowedJIDs: []domain.ChatJID{alice},
		Tier:        domain.TierReadOnly,
		ExpiresAt:   now.Add(time.Hour),
	}
	draftGrant := domain.Grant{
		ID:          "gr_draft",
		AllowedJIDs: []domain.ChatJID{alice, group, lid},
		Tier:        domain.TierDraftOnly,
		ExpiresAt:   now.Add(time.Hour),
	}

	t.Run("rejects read-only grant", func(t *testing.T) {
		auth, err := domain.AuthorizeChat(readOnlyGrant, alice, now)
		if err != nil {
			t.Fatalf("unexpected auth err: %v", err)
		}
		_, err = domain.BuildDraftURL(auth, domain.Chat{JID: alice, Name: "Alice", Kind: domain.ChatKindDM}, "hello")
		if !errors.Is(err, domain.ErrDraftNotAllowed) {
			t.Fatalf("got %v, want ErrDraftNotAllowed", err)
		}
	})

	t.Run("builds percent-encoded 1:1 DM prefill URL", func(t *testing.T) {
		auth, err := domain.AuthorizeChat(draftGrant, alice, now)
		if err != nil {
			t.Fatalf("unexpected auth err: %v", err)
		}
		target, err := domain.BuildDraftURL(
			auth,
			domain.Chat{JID: alice, Name: "Alice", Kind: domain.ChatKindDM},
			"Hey Alice!\nSee you at 5?",
		)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if target.Mode != domain.DraftModeDMPrefill {
			t.Fatalf("got mode %q, want %q", target.Mode, domain.DraftModeDMPrefill)
		}
		want := "whatsapp://send?phone=447700900123&text=Hey%20Alice%21%0ASee%20you%20at%205%3F"
		if target.URL != want {
			t.Fatalf("got URL:\n  %s\nwant:\n  %s", target.URL, want)
		}
	})

	t.Run("builds picker URL for group chats without leaking JID", func(t *testing.T) {
		auth, err := domain.AuthorizeChat(draftGrant, group, now)
		if err != nil {
			t.Fatalf("unexpected auth err: %v", err)
		}
		target, err := domain.BuildDraftURL(
			auth,
			domain.Chat{JID: group, Name: "Weekend Trip", Kind: domain.ChatKindGroup},
			"Count me in",
		)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if target.Mode != domain.DraftModeGroupPicker {
			t.Fatalf("got mode %q, want %q", target.Mode, domain.DraftModeGroupPicker)
		}
		if strings.Contains(target.URL, "phone=") || strings.Contains(target.URL, "@g.us") {
			t.Fatalf("group URL must not contain phone= or @g.us: %s", target.URL)
		}
		want := "whatsapp://send?text=Count%20me%20in"
		if target.URL != want {
			t.Fatalf("got URL %q, want %q", target.URL, want)
		}
	})

	t.Run("uses resolved phone for LID DM if available", func(t *testing.T) {
		auth, err := domain.AuthorizeChat(draftGrant, lid, now)
		if err != nil {
			t.Fatalf("unexpected auth err: %v", err)
		}
		target, err := domain.BuildDraftURL(
			auth,
			domain.Chat{JID: lid, Name: "Alice", Kind: domain.ChatKindDM, PhoneDigits: "+44 7700 900123"},
			"Ping",
		)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if target.Mode != domain.DraftModeDMPrefill {
			t.Fatalf("got mode %q, want %q", target.Mode, domain.DraftModeDMPrefill)
		}
		if target.URL != "whatsapp://send?phone=447700900123&text=Ping" {
			t.Fatalf("got URL %q", target.URL)
		}
	})

	t.Run("falls back to picker for LID DM without phone digits", func(t *testing.T) {
		auth, err := domain.AuthorizeChat(draftGrant, lid, now)
		if err != nil {
			t.Fatalf("unexpected auth err: %v", err)
		}
		target, err := domain.BuildDraftURL(
			auth,
			domain.Chat{JID: lid, Name: "Alice", Kind: domain.ChatKindDM},
			"Ping",
		)
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if target.Mode != domain.DraftModeGroupPicker || target.URL != "whatsapp://send?text=Ping" {
			t.Fatalf("got %+v", target)
		}
	})

	t.Run("rejects empty or oversized draft", func(t *testing.T) {
		auth, _ := domain.AuthorizeChat(draftGrant, alice, now)
		if _, err := domain.BuildDraftURL(auth, domain.Chat{JID: alice, Kind: domain.ChatKindDM}, "   "); !errors.Is(err, domain.ErrInvalidDraft) {
			t.Fatalf("empty draft: got %v, want ErrInvalidDraft", err)
		}
		tooLong := strings.Repeat("a", 16001)
		if _, err := domain.BuildDraftURL(auth, domain.Chat{JID: alice, Kind: domain.ChatKindDM}, tooLong); !errors.Is(err, domain.ErrInvalidDraft) {
			t.Fatalf("oversized draft: got %v, want ErrInvalidDraft", err)
		}
	})
}

func TestSanitizeDisplayName(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"Alice Example", "Alice Example"},
		{"~Alice Example", "Alice Example"},
		{"Dr. Sarah O'Connor", "Dr. Sarah O'Connor"},
		{"Team 2026", "Team 2026"},
		{"me", "me"},
		{"", "Member"},
		{"   ", "Member"},
		{"+44 7700 900123", "Member"},
		{"\u202a+44\u00a07700\u00a0900123\u202c", "Member"},
		{"~+44 7700 900123", "Member"},
		{"447700900123", "Member"},
		{"+1 (555) 123-4567", "Member"},
		{"111222333444", "Member"},
		{"447700900123@s.whatsapp.net", "Member"},
		{"111222333444@lid", "Member"},
		{"120363012345678901@g.us", "Member"},
		{"Alice +44 7700 900123", "Member"},
	}
	for _, tc := range cases {
		if got := domain.SanitizeDisplayName(tc.in); got != tc.want {
			t.Errorf("SanitizeDisplayName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestResolveMentions(t *testing.T) {
	names := map[string]string{
		"111222333444":                 "Alice Example",
		"222333444555@lid":             "Charlie Groupmate",
		"333444555666":                 "+44 7700 900888", // phone-only name must NOT leak
		"447700900123@s.whatsapp.net":  "Alice Example",
	}

	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "resolves single LID mention",
			in:   "Hey @111222333444, can you review this?",
			want: "Hey @Alice Example, can you review this?",
		},
		{
			name: "resolves adjacent mentions",
			in:   "@111222333444 @222333444555 please check",
			want: "@Alice Example @Charlie Groupmate please check",
		},
		{
			name: "substitutes Member for phone-only contact",
			in:   "Ask @333444555666 tomorrow",
			want: "Ask @Member tomorrow",
		},
		{
			name: "substitutes Member for unknown LID without leaking digits",
			in:   "Ping @999888777666 later",
			want: "Ping @Member later",
		},
		{
			name: "resolves explicit @lid and bare JID",
			in:   "Hey @111222333444@lid and 222333444555@lid",
			want: "Hey @Alice Example and Charlie Groupmate",
		},
		{
			name: "preserves email addresses and ordinary numbers",
			in:   "Email alice@example.com about invoice 1234567890",
			want: "Email alice@example.com about invoice 1234567890",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := domain.ResolveMentions(tc.in, names); got != tc.want {
				t.Fatalf("ResolveMentions(%q)\n got: %q\nwant: %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestValidateMediaRelPath(t *testing.T) {
	valid := []string{
		"Media/447700900123@s.whatsapp.net/a/b/voice.opus",
		"Message/Media/1203630123@g.us/img.jpg",
	}
	for _, raw := range valid {
		p, err := domain.ValidateMediaRelPath(raw)
		if err != nil {
			t.Fatalf("ValidateMediaRelPath(%q) unexpected err: %v", raw, err)
		}
		if p.String() == "" {
			t.Fatalf("ValidateMediaRelPath(%q) returned empty path", raw)
		}
	}

	invalid := []string{
		"",
		"/",
		"/etc/passwd",
		"../ChatStorage.sqlite",
		"Media/../../Axolotl.sqlite",
		"Media\\..\\secret",
		"Media/foo\x00bar.opus",
	}
	for _, raw := range invalid {
		if _, err := domain.ValidateMediaRelPath(raw); err == nil {
			t.Fatalf("ValidateMediaRelPath(%q) expected error, got nil", raw)
		}
	}
}

func mustJID(t *testing.T, raw string) domain.ChatJID {
	t.Helper()
	j, err := domain.ParseChatJID(raw)
	if err != nil {
		t.Fatalf("mustJID(%q): %v", raw, err)
	}
	return j
}
