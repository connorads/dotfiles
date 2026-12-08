package sqlitedesktop_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"wa-gateway/internal/adapters/sqlitedesktop"
	"wa-gateway/internal/domain"
	"wa-gateway/internal/ports"
)

const appleEpochOffset = 978307200

func toAppleTime(t time.Time) float64 {
	return float64(t.UTC().Unix() - appleEpochOffset)
}

func buildSyntheticContainer(t *testing.T, now time.Time, withLIDDB bool) (string, func()) {
	t.Helper()
	root := t.TempDir()

	aliceVoiceRel := "Media/447700900123@s.whatsapp.net/a/b/voice1.opus"
	aliceImgRel := "Media/447700900123@s.whatsapp.net/a/b/photo1.jpg"
	bobImgRel := "Media/447700900999@s.whatsapp.net/x/y/secret.jpg"
	for _, item := range []struct {
		rel  string
		body string
	}{
		{aliceVoiceRel, "fake-opus-bytes"},
		{aliceImgRel, "fake-jpg-bytes"},
		{bobImgRel, "secret-bob-jpg"},
	} {
		full := filepath.Join(root, "Message", item.rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatalf("mkdir media: %v", err)
		}
		if err := os.WriteFile(full, []byte(item.body), 0o600); err != nil {
			t.Fatalf("write media: %v", err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "Axolotl.sqlite"), []byte("secret-signal-keys"), 0o600); err != nil {
		t.Fatalf("write axolotl: %v", err)
	}

	// Build ContactsV2.sqlite (intentionally leave Alice's ZLID empty so LID.sqlite proves resolution).
	contactsPath := filepath.Join(root, "ContactsV2.sqlite")
	cdb, err := sql.Open("sqlite", contactsPath)
	if err != nil {
		t.Fatalf("open contacts: %v", err)
	}
	_, err = cdb.Exec(`
		PRAGMA journal_mode=WAL;
		CREATE TABLE ZWAADDRESSBOOKCONTACT (
			Z_PK INTEGER PRIMARY KEY,
			ZWHATSAPPID TEXT,
			ZPHONENUMBER TEXT,
			ZFULLNAME TEXT,
			ZGIVENNAME TEXT,
			ZLASTNAME TEXT,
			ZBUSINESSNAME TEXT,
			ZUSERNAME TEXT,
			ZLID TEXT,
			ZABOUTTEXT TEXT,
			ZLASTUPDATED REAL
		);
		INSERT INTO ZWAADDRESSBOOKCONTACT (Z_PK, ZWHATSAPPID, ZPHONENUMBER, ZFULLNAME, ZLID)
		VALUES
			(1, '447700900123@s.whatsapp.net', '+44 7700 900123', 'Alice Example', ''),
			(2, '447700900999@s.whatsapp.net', '+44 7700 900999', 'Bob Private', '999888777666'),
			(3, '447700900555@s.whatsapp.net', '+44 7700 900555', 'Charlie Groupmate', '');
	`)
	if err != nil {
		t.Fatalf("seed contacts: %v", err)
	}
	_ = cdb.Close()

	if withLIDDB {
		lidPath := filepath.Join(root, "LID.sqlite")
		ldb, err := sql.Open("sqlite", lidPath)
		if err != nil {
			t.Fatalf("open lid db: %v", err)
		}
		_, err = ldb.Exec(`
			PRAGMA journal_mode=WAL;
			CREATE TABLE ZWAPHONENUMBERLIDPAIR (
				Z_PK INTEGER PRIMARY KEY,
				ZLID TEXT,
				ZPHONENUMBER TEXT
			);
			INSERT INTO ZWAPHONENUMBERLIDPAIR (Z_PK, ZLID, ZPHONENUMBER)
			VALUES
				(1, '111222333444', '447700900123'),
				(2, '555666777888', '447700900555');
		`)
		if err != nil {
			t.Fatalf("seed lid db: %v", err)
		}
		_ = ldb.Close()
	}

	// Build ChatStorage.sqlite in WAL mode and keep open to simulate running WhatsApp Desktop.
	chatPath := filepath.Join(root, "ChatStorage.sqlite")
	db, err := sql.Open("sqlite", chatPath)
	if err != nil {
		t.Fatalf("open chatstorage: %v", err)
	}
	_, err = db.Exec(`
		PRAGMA journal_mode=WAL;
		CREATE TABLE ZWACHATSESSION (
			Z_PK INTEGER PRIMARY KEY,
			ZCONTACTJID TEXT,
			ZPARTNERNAME TEXT,
			ZLASTMESSAGEDATE REAL,
			ZUNREADCOUNT INTEGER,
			ZARCHIVED INTEGER,
			ZREMOVED INTEGER,
			ZHIDDEN INTEGER,
			ZSESSIONTYPE INTEGER
		);
		CREATE TABLE ZWAGROUPMEMBER (
			Z_PK INTEGER PRIMARY KEY,
			ZCHATSESSION INTEGER,
			ZMEMBERJID TEXT,
			ZCONTACTNAME TEXT,
			ZFIRSTNAME TEXT,
			ZISADMIN INTEGER,
			ZISACTIVE INTEGER
		);
		CREATE TABLE ZWAMEDIAITEM (
			Z_PK INTEGER PRIMARY KEY,
			ZMESSAGE INTEGER,
			ZMEDIALOCALPATH TEXT,
			ZMEDIAURL TEXT,
			ZTITLE TEXT,
			ZVCARDNAME TEXT,
			ZFILESIZE INTEGER
		);
		CREATE TABLE ZWAMESSAGE (
			Z_PK INTEGER PRIMARY KEY,
			ZCHATSESSION INTEGER,
			ZSTANZAID TEXT,
			ZISFROMME INTEGER,
			ZMESSAGEDATE REAL,
			ZTEXT TEXT,
			ZMESSAGETYPE INTEGER,
			ZSTARRED INTEGER,
			ZFROMJID TEXT,
			ZTOJID TEXT,
			ZPUSHNAME TEXT,
			ZGROUPMEMBER INTEGER,
			ZMEDIAITEM INTEGER
		);
		CREATE TABLE ZWAPROFILEPUSHNAME (
			Z_PK INTEGER PRIMARY KEY,
			ZJID TEXT,
			ZPUSHNAME TEXT
		);
	`)
	if err != nil {
		t.Fatalf("create chat tables: %v", err)
	}

	recent := toAppleTime(now.Add(-2 * time.Hour))
	older := toAppleTime(now.Add(-20 * 24 * time.Hour))

	if _, err = db.Exec(`
		INSERT INTO ZWACHATSESSION (Z_PK, ZCONTACTJID, ZPARTNERNAME, ZLASTMESSAGEDATE, ZUNREADCOUNT, ZARCHIVED, ZREMOVED, ZHIDDEN, ZSESSIONTYPE)
		VALUES
			(1, '447700900123@s.whatsapp.net', 'Alice Example', ?, 1, 0, 0, 0, 0),
			(2, '447700900999@s.whatsapp.net', 'Bob Private', ?, 0, 0, 0, 0, 0),
			(3, '120363012345678901@g.us', 'Weekend Trip', ?, 2, 0, 0, 0, 1),
			(4, '111222333444@lid', '', ?, 0, 0, 0, 0, 0)`,
		recent, recent, recent, recent-10,
	); err != nil {
		t.Fatalf("seed chats: %v", err)
	}
	if _, err = db.Exec(`
		INSERT INTO ZWAGROUPMEMBER (Z_PK, ZCHATSESSION, ZMEMBERJID, ZCONTACTNAME, ZFIRSTNAME, ZISADMIN, ZISACTIVE)
		VALUES
			(10, 3, '447700900555@s.whatsapp.net', 'Charlie Groupmate', 'Charlie', 0, 1),
			(11, 3, '447700900888@s.whatsapp.net', '+44 7700 900888', '', 0, 1)`,
	); err != nil {
		t.Fatalf("seed group members: %v", err)
	}
	if _, err = db.Exec(`
		INSERT INTO ZWAPROFILEPUSHNAME (Z_PK, ZJID, ZPUSHNAME)
		VALUES (1, '777888999000@lid', 'Dana Push')`,
	); err != nil {
		t.Fatalf("seed push names: %v", err)
	}
	if _, err = db.Exec(`
		INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE, ZFILESIZE)
		VALUES
			(101, 12, ?, 'Voice note', 4096),
			(102, 13, ?, 'Photo', 8192),
			(103, 14, '../../Axolotl.sqlite', 'Traversal', 1024),
			(104, 21, ?, 'Bob Secret Photo', 2048)`,
		aliceVoiceRel, aliceImgRel, bobImgRel,
	); err != nil {
		t.Fatalf("seed media items: %v", err)
	}
	if _, err = db.Exec(`
		INSERT INTO ZWAMESSAGE (Z_PK, ZCHATSESSION, ZSTANZAID, ZISFROMME, ZMESSAGEDATE, ZTEXT, ZMESSAGETYPE, ZFROMJID, ZPUSHNAME, ZGROUPMEMBER, ZMEDIAITEM)
		VALUES
			(10, 1, 'msg-alice-old', 0, ?, 'Old message from 20 days ago', 0, '447700900123@s.whatsapp.net', '', NULL, NULL),
			(11, 1, 'msg-alice-1', 0, ?, 'Hey, can we review the launch checklist?', 0, '447700900123@s.whatsapp.net', '', NULL, NULL),
			(12, 1, 'msg-alice-voice', 0, ?, '', 3, '447700900123@s.whatsapp.net', '', NULL, 101),
			(13, 1, 'msg-alice-img', 0, ?, 'Check this screenshot', 1, '447700900123@s.whatsapp.net', '', NULL, 102),
			(14, 1, 'msg-alice-evil', 0, ?, 'Evil path', 8, '447700900123@s.whatsapp.net', '', NULL, 103),
			(15, 1, 'msg-alice-sys', 0, ?, 'Messages are end-to-end encrypted', 6, '447700900123@s.whatsapp.net', '', NULL, NULL),
			(20, 2, 'msg-bob-secret', 0, ?, 'TOP_SECRET_BANK_PIN_9942 launch checklist', 0, '447700900999@s.whatsapp.net', '', NULL, NULL),
			(21, 2, 'msg-bob-img', 0, ?, 'Private photo', 1, '447700900999@s.whatsapp.net', '', NULL, 104),
			(30, 3, 'msg-group-1', 0, ?, 'Hey @111222333444 and @777888999000, who brings snacks? cc @666555444333', 0, '447700900555@s.whatsapp.net', '', 10, NULL),
			(31, 3, 'msg-group-phone-sender', 0, ?, 'I will bring drinks', 0, '447700900888@s.whatsapp.net', '+44 7700 900888', 11, NULL),
			(32, 3, 'msg-group-event', 0, ?, 'Alice changed the group subject', 10, '447700900123@s.whatsapp.net', '', NULL, NULL)`,
		older, recent, recent+1, recent+2, recent+3, recent+4, recent, recent+1, recent, recent+1, recent+2,
	); err != nil {
		t.Fatalf("seed messages: %v", err)
	}

	cleanup := func() { _ = db.Close() }
	return root, cleanup
}

func TestDesktopSqliteArchive_ScopedContainmentLIDAndMentions(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	root, cleanup := buildSyntheticContainer(t, now, true)
	defer cleanup()

	archive := sqlitedesktop.New(root)
	ctx := context.Background()

	aliceJID, _ := domain.ParseChatJID("447700900123@s.whatsapp.net")
	aliceLID, _ := domain.ParseChatJID("111222333444@lid")
	groupJID, _ := domain.ParseChatJID("120363012345678901@g.us")

	// 1. Admin ListAllChats resolves Alice's LID session phone digits via LID.sqlite.
	all, err := archive.ListAllChats(ctx)
	if err != nil {
		t.Fatalf("ListAllChats: %v", err)
	}
	var lidChat *domain.Chat
	for i := range all {
		if all[i].JID == aliceLID {
			lidChat = &all[i]
		}
	}
	if lidChat == nil || !lidChat.CanDirectPrefill() {
		t.Fatalf("expected LID chat to resolve CanDirectPrefill via LID.sqlite, got %+v", lidChat)
	}

	// 2. Alias resolution expands Alice's PN JID to include her LID from LID.sqlite.
	aliasMap, err := archive.ResolveAliases(ctx, []domain.ChatJID{aliceJID})
	if err != nil {
		t.Fatalf("ResolveAliases: %v", err)
	}
	foundLID := false
	for _, j := range aliasMap[aliceJID] {
		if j == aliceLID {
			foundLID = true
		}
	}
	if !foundLID {
		t.Fatalf("expected Alice's LID alias in %v", aliasMap[aliceJID])
	}

	// 3. Scoped grant for Alice ONLY (7-day window).
	grant := domain.Grant{
		ID:          "gr_alice",
		AllowedJIDs: aliasMap[aliceJID],
		Tier:        domain.TierDraftOnly,
		AllowMedia:  true,
		WindowDays:  7,
		ExpiresAt:   now.Add(time.Hour),
	}
	allProofs, err := domain.AuthorizeAllChats(grant, now)
	if err != nil {
		t.Fatalf("AuthorizeAllChats: %v", err)
	}

	// 4. Default includeSystem=false excludes system message (type 6) and 20-day-old msg.
	msgs, err := archive.ReadScopedMessages(ctx, allProofs, ports.MessageQuery{Limit: 50})
	if err != nil {
		t.Fatalf("ReadScopedMessages: %v", err)
	}
	for _, m := range msgs {
		if m.ID == "msg-alice-old" {
			t.Fatalf("7-day window failed to exclude old message")
		}
		if m.ID == "msg-alice-sys" {
			t.Fatalf("default includeSystem=false failed to exclude system row")
		}
		if strings.Contains(m.Text, "TOP_SECRET") {
			t.Fatalf("CRITICAL: leaked Bob's secret message")
		}
	}
	if len(msgs) != 4 {
		t.Fatalf("got %d recent non-system Alice messages, want 4", len(msgs))
	}

	// 5. includeSystem=true includes system row.
	msgsWithSys, err := archive.ReadScopedMessages(ctx, allProofs, ports.MessageQuery{Limit: 50, IncludeSystem: true})
	if err != nil {
		t.Fatalf("ReadScopedMessages(includeSystem): %v", err)
	}
	if len(msgsWithSys) != 5 {
		t.Fatalf("got %d messages with includeSystem=true, want 5", len(msgsWithSys))
	}

	// 6. SearchScopedMessages returns ONLY Alice, never Bob.
	hits, err := archive.SearchScopedMessages(ctx, allProofs, "launch checklist", ports.MessageQuery{Limit: 20})
	if err != nil {
		t.Fatalf("SearchScopedMessages: %v", err)
	}
	if len(hits) != 1 || hits[0].ChatJID != aliceJID {
		t.Fatalf("SearchScopedMessages leaked or missed: %+v", hits)
	}
	secretHits, err := archive.SearchScopedMessages(ctx, allProofs, "TOP_SECRET_BANK_PIN", ports.MessageQuery{Limit: 20})
	if err != nil {
		t.Fatalf("SearchScopedMessages(secret): %v", err)
	}
	if len(secretHits) != 0 {
		t.Fatalf("CRITICAL: search leaked Bob's secret: %+v", secretHits)
	}

	// 7. Media resolution succeeds for Alice's voice note, rejects Bob's media & path traversal.
	voice, err := archive.ResolveScopedMedia(ctx, allProofs, "msg-alice-voice")
	if err != nil {
		t.Fatalf("ResolveScopedMedia(voice): %v", err)
	}
	if voice.Kind != "audio" || !strings.HasSuffix(voice.SourcePath, "voice1.opus") {
		t.Fatalf("unexpected voice descriptor: %+v", voice)
	}
	if _, err := archive.ResolveScopedMedia(ctx, allProofs, "msg-bob-img"); !errors.Is(err, domain.ErrMediaNotFound) {
		t.Fatalf("expected ErrMediaNotFound for Bob's media, got %v", err)
	}
	if _, err := archive.ResolveScopedMedia(ctx, allProofs, "msg-alice-evil"); !errors.Is(err, domain.ErrInvalidMediaPath) {
		t.Fatalf("expected ErrInvalidMediaPath for traversal attempt, got %v", err)
	}

	// 8. Dataless stub check returns ErrDatalessStub.
	datalessArchive := sqlitedesktop.New(root, sqlitedesktop.WithDatalessChecker(func(string) (bool, error) {
		return true, nil
	}))
	if _, err := datalessArchive.ResolveScopedMedia(ctx, allProofs, "msg-alice-voice"); !errors.Is(err, domain.ErrDatalessStub) {
		t.Fatalf("expected ErrDatalessStub, got %v", err)
	}

	// 9. Group chat: @<lid> mentions resolved (contacts + LID.sqlite + ZWAPROFILEPUSHNAME + unknown -> @Member),
	// phone-only sender substituted with "Member", and group_event (type 10) filtered by default.
	groupGrant := domain.Grant{
		ID:          "gr_group",
		AllowedJIDs: []domain.ChatJID{groupJID},
		Tier:        domain.TierReadOnly,
		WindowDays:  30,
		ExpiresAt:   now.Add(time.Hour),
	}
	groupProof, _ := domain.AuthorizeChat(groupGrant, groupJID, now)
	groupMsgs, err := archive.ReadScopedMessages(ctx, []domain.AuthorizedChat{groupProof}, ports.MessageQuery{Limit: 10})
	if err != nil {
		t.Fatalf("ReadScopedMessages(group): %v", err)
	}
	if len(groupMsgs) != 2 {
		t.Fatalf("got %d non-system group messages, want 2 (group_event must be excluded): %+v", len(groupMsgs), groupMsgs)
	}
	if groupMsgs[0].SenderName != "Charlie Groupmate" {
		t.Fatalf("msg 0 sender = %q, want Charlie Groupmate", groupMsgs[0].SenderName)
	}
	wantText := "Hey @Alice Example and @Dana Push, who brings snacks? cc @Member"
	if groupMsgs[0].Text != wantText {
		t.Fatalf("resolved mention text:\n got: %q\nwant: %q", groupMsgs[0].Text, wantText)
	}
	if groupMsgs[1].SenderName != "Member" {
		t.Fatalf("phone-only group member must become Member, got %q", groupMsgs[1].SenderName)
	}

	groupWithSys, err := archive.ReadScopedMessages(ctx, []domain.AuthorizedChat{groupProof}, ports.MessageQuery{Limit: 10, IncludeSystem: true})
	if err != nil {
		t.Fatalf("ReadScopedMessages(group, includeSystem): %v", err)
	}
	if len(groupWithSys) != 3 || groupWithSys[2].MessageType != "group_event" {
		t.Fatalf("expected 3 group messages including group_event, got %+v", groupWithSys)
	}
}

func TestDesktopSqliteArchive_MissingLIDDatabaseIsOptional(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	root, cleanup := buildSyntheticContainer(t, now, false)
	defer cleanup()

	archive := sqlitedesktop.New(root)
	chats, err := archive.ListAllChats(context.Background())
	if err != nil {
		t.Fatalf("ListAllChats without LID.sqlite failed: %v", err)
	}
	if len(chats) == 0 {
		t.Fatalf("expected chats even without LID.sqlite")
	}
}

func TestDesktopSqliteArchive_MissingLIDTableIsOptional(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	root, cleanup := buildSyntheticContainer(t, now, false)
	defer cleanup()

	// Create an empty LID.sqlite without ZWAPHONENUMBERLIDPAIR table.
	ldb, err := sql.Open("sqlite", filepath.Join(root, "LID.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ldb.Exec(`CREATE TABLE OTHER_TABLE (ID INTEGER PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	_ = ldb.Close()

	archive := sqlitedesktop.New(root)
	chats, err := archive.ListAllChats(context.Background())
	if err != nil {
		t.Fatalf("ListAllChats with schema-less LID.sqlite failed: %v", err)
	}
	if len(chats) == 0 {
		t.Fatalf("expected chats when LID.sqlite lacks ZWAPHONENUMBERLIDPAIR")
	}
}

func TestDesktopSqliteArchive_IncrementalAfterStrictGreaterThan(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	root, cleanup := buildSyntheticContainer(t, now, true)
	defer cleanup()

	archive := sqlitedesktop.New(root)
	ctx := context.Background()
	aliceJID, _ := domain.ParseChatJID("447700900123@s.whatsapp.net")

	grant := domain.Grant{
		ID:          "gr_alice_inc",
		AllowedJIDs: []domain.ChatJID{aliceJID},
		Tier:        domain.TierReadOnly,
		WindowDays:  7,
		ExpiresAt:   now.Add(time.Hour),
	}
	proof, err := domain.AuthorizeChat(grant, aliceJID, now)
	if err != nil {
		t.Fatalf("AuthorizeChat: %v", err)
	}

	all, err := archive.ReadScopedMessages(ctx, []domain.AuthorizedChat{proof}, ports.MessageQuery{Limit: 50})
	if err != nil {
		t.Fatalf("ReadScopedMessages: %v", err)
	}
	if len(all) != 4 {
		t.Fatalf("got %d messages, want 4", len(all))
	}

	// Using exact timestamp of message 0 must strictly exclude message 0 (no duplicate cursor repeat).
	afterFirst, err := archive.ReadScopedMessages(ctx, []domain.AuthorizedChat{proof}, ports.MessageQuery{
		Limit: 50,
		After: all[0].Timestamp,
	})
	if err != nil {
		t.Fatalf("ReadScopedMessages(after first): %v", err)
	}
	if len(afterFirst) != 3 || afterFirst[0].ID != all[1].ID {
		t.Fatalf("expected strictly 3 messages starting at %s, got %+v", all[1].ID, afterFirst)
	}

	// Using exact timestamp of the last message returns 0 messages.
	afterLast, err := archive.ReadScopedMessages(ctx, []domain.AuthorizedChat{proof}, ports.MessageQuery{
		Limit: 50,
		After: all[len(all)-1].Timestamp,
	})
	if err != nil {
		t.Fatalf("ReadScopedMessages(after last): %v", err)
	}
	if len(afterLast) != 0 {
		t.Fatalf("expected 0 messages after last cursor, got %d", len(afterLast))
	}

	// An After timestamp earlier than the grant window cutoff still respects chat.Since() >= cutoff.
	afterOld, err := archive.ReadScopedMessages(ctx, []domain.AuthorizedChat{proof}, ports.MessageQuery{
		Limit: 50,
		After: now.Add(-30 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("ReadScopedMessages(after old): %v", err)
	}
	for _, m := range afterOld {
		if m.ID == "msg-alice-old" {
			t.Fatalf("grant window cutoff failed when After was earlier than Since")
		}
	}
	if len(afterOld) != 4 {
		t.Fatalf("expected 4 in-window messages, got %d", len(afterOld))
	}
}
