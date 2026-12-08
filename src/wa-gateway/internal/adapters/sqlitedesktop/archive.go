package sqlitedesktop

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"wa-gateway/internal/domain"
	"wa-gateway/internal/ports"
)

const appleEpochOffset = 978307200

type Archive struct {
	containerDir string
	isDataless   func(string) (bool, error)
}

type Option func(*Archive)

// WithDatalessChecker overrides the macOS SF_DATALESS file check (for deterministic tests).
func WithDatalessChecker(fn func(string) (bool, error)) Option {
	return func(a *Archive) {
		if fn != nil {
			a.isDataless = fn
		}
	}
}

func New(containerDir string, opts ...Option) *Archive {
	a := &Archive{
		containerDir: containerDir,
		isDataless:   isDatalessStub,
	}
	for _, opt := range opts {
		opt(a)
	}
	return a
}

func DefaultContainerDir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "Group Containers", "group.net.whatsapp.WhatsApp.shared")
}

func (a *Archive) ListAllChats(ctx context.Context) ([]domain.Chat, error) {
	contacts, err := a.readContactsIndex(ctx)
	if err != nil {
		return nil, err
	}
	db, cleanup, err := a.openChatSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	return queryChats(ctx, db, nil, contacts)
}

func (a *Archive) ResolveAliases(ctx context.Context, jids []domain.ChatJID) (map[domain.ChatJID][]domain.ChatJID, error) {
	contacts, err := a.readContactsIndex(ctx)
	if err != nil {
		return nil, err
	}
	result := make(map[domain.ChatJID][]domain.ChatJID, len(jids))
	for _, j := range jids {
		seen := map[domain.ChatJID]struct{}{j: {}}
		group := []domain.ChatJID{j}
		for _, alias := range contacts.aliases[j.String()] {
			parsed, err := domain.ParseChatJID(alias)
			if err != nil {
				continue
			}
			if _, ok := seen[parsed]; ok {
				continue
			}
			seen[parsed] = struct{}{}
			group = append(group, parsed)
		}
		result[j] = group
	}
	return result, nil
}

func (a *Archive) ListScopedChats(ctx context.Context, allowed []domain.AuthorizedChat) ([]domain.Chat, error) {
	if len(allowed) == 0 {
		return []domain.Chat{}, nil
	}
	contacts, err := a.readContactsIndex(ctx)
	if err != nil {
		return nil, err
	}
	db, cleanup, err := a.openChatSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	return queryChats(ctx, db, proofJIDStrings(allowed), contacts)
}

func (a *Archive) ReadScopedMessages(ctx context.Context, chatProofs []domain.AuthorizedChat, q ports.MessageQuery) ([]domain.Message, error) {
	if len(chatProofs) == 0 {
		return []domain.Message{}, nil
	}
	contacts, err := a.readContactsIndex(ctx)
	if err != nil {
		return nil, err
	}
	db, cleanup, err := a.openChatSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	enrichNamesFromChatDB(ctx, db, &contacts)

	limit := clampLimit(q.Limit, 50, 200)
	jids := proofJIDStrings(chatProofs)
	placeholders, args := inClause(jids)

	var where []string
	where = append(where, fmt.Sprintf("c.ZCONTACTJID in (%s)", placeholders))
	if !q.IncludeSystem {
		where = append(where, "coalesce(m.ZMESSAGETYPE, 0) not in (6, 10)")
	}

	if since := latestSince(chatProofs); !since.IsZero() {
		where = append(where, "m.ZMESSAGEDATE >= ?")
		args = append(args, toAppleEpoch(since))
	}
	if !q.After.IsZero() {
		where = append(where, "m.ZMESSAGEDATE > ?")
		args = append(args, toAppleEpoch(q.After))
	}
	if !q.Before.IsZero() {
		where = append(where, "m.ZMESSAGEDATE < ?")
		args = append(args, toAppleEpoch(q.Before))
	}
	args = append(args, limit)

	sqlQuery := fmt.Sprintf(`
		select m.Z_PK, coalesce(c.ZCONTACTJID,''), coalesce(m.ZSTANZAID,''), coalesce(m.ZISFROMME,0), m.ZMESSAGEDATE,
		       coalesce(m.ZTEXT,''), coalesce(m.ZMESSAGETYPE,0), coalesce(m.ZFROMJID,''), coalesce(m.ZTOJID,''), coalesce(m.ZPUSHNAME,''),
		       coalesce(gm.ZMEMBERJID,''), coalesce(gm.ZCONTACTNAME,''), coalesce(gm.ZFIRSTNAME,''),
		       coalesce(mi.ZMEDIALOCALPATH,''), coalesce(mi.ZTITLE,''), coalesce(mi.ZVCARDNAME,''), coalesce(mi.ZFILESIZE,0)
		from ZWAMESSAGE m
		join ZWACHATSESSION c on c.Z_PK = m.ZCHATSESSION
		left join ZWAGROUPMEMBER gm on gm.Z_PK = m.ZGROUPMEMBER
		left join ZWAMEDIAITEM mi on mi.Z_PK = coalesce(
			nullif(m.ZMEDIAITEM, 0),
			(select mi2.Z_PK from ZWAMEDIAITEM mi2 where mi2.ZMESSAGE = m.Z_PK order by mi2.Z_PK limit 1)
		)
		where %s
		order by m.ZMESSAGEDATE desc, m.Z_PK desc
		limit ?`, strings.Join(where, " and "))

	msgs, err := scanMessages(ctx, db, sqlQuery, args, contacts)
	if err != nil {
		return nil, err
	}
	slices.Reverse(msgs)
	return msgs, nil
}

func (a *Archive) SearchScopedMessages(ctx context.Context, allowed []domain.AuthorizedChat, query string, q ports.MessageQuery) ([]domain.Message, error) {
	trimmed := strings.TrimSpace(query)
	if len(allowed) == 0 || trimmed == "" {
		return []domain.Message{}, nil
	}
	contacts, err := a.readContactsIndex(ctx)
	if err != nil {
		return nil, err
	}
	db, cleanup, err := a.openChatSnapshot(ctx)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	enrichNamesFromChatDB(ctx, db, &contacts)

	limit := clampLimit(q.Limit, 30, 100)
	jids := proofJIDStrings(allowed)
	placeholders, args := inClause(jids)

	var where []string
	// Pre-filter to grant-scoped JIDs in SQL before matching text.
	where = append(where, fmt.Sprintf("c.ZCONTACTJID in (%s)", placeholders))
	if !q.IncludeSystem {
		where = append(where, "coalesce(m.ZMESSAGETYPE, 0) not in (6, 10)")
	}
	where = append(where, "lower(coalesce(m.ZTEXT, '') || ' ' || coalesce(mi.ZTITLE, '')) like ? escape '\\'")
	args = append(args, "%"+escapeLike(strings.ToLower(trimmed))+"%")

	if since := latestSince(allowed); !since.IsZero() {
		where = append(where, "m.ZMESSAGEDATE >= ?")
		args = append(args, toAppleEpoch(since))
	}
	if !q.After.IsZero() {
		where = append(where, "m.ZMESSAGEDATE > ?")
		args = append(args, toAppleEpoch(q.After))
	}
	if !q.Before.IsZero() {
		where = append(where, "m.ZMESSAGEDATE < ?")
		args = append(args, toAppleEpoch(q.Before))
	}
	args = append(args, limit)

	sqlQuery := fmt.Sprintf(`
		select m.Z_PK, coalesce(c.ZCONTACTJID,''), coalesce(m.ZSTANZAID,''), coalesce(m.ZISFROMME,0), m.ZMESSAGEDATE,
		       coalesce(m.ZTEXT,''), coalesce(m.ZMESSAGETYPE,0), coalesce(m.ZFROMJID,''), coalesce(m.ZTOJID,''), coalesce(m.ZPUSHNAME,''),
		       coalesce(gm.ZMEMBERJID,''), coalesce(gm.ZCONTACTNAME,''), coalesce(gm.ZFIRSTNAME,''),
		       coalesce(mi.ZMEDIALOCALPATH,''), coalesce(mi.ZTITLE,''), coalesce(mi.ZVCARDNAME,''), coalesce(mi.ZFILESIZE,0)
		from ZWAMESSAGE m
		join ZWACHATSESSION c on c.Z_PK = m.ZCHATSESSION
		left join ZWAGROUPMEMBER gm on gm.Z_PK = m.ZGROUPMEMBER
		left join ZWAMEDIAITEM mi on mi.Z_PK = coalesce(
			nullif(m.ZMEDIAITEM, 0),
			(select mi2.Z_PK from ZWAMEDIAITEM mi2 where mi2.ZMESSAGE = m.Z_PK order by mi2.Z_PK limit 1)
		)
		where %s
		order by m.ZMESSAGEDATE desc, m.Z_PK desc
		limit ?`, strings.Join(where, " and "))

	return scanMessages(ctx, db, sqlQuery, args, contacts)
}

func (a *Archive) ResolveScopedMedia(ctx context.Context, chatProofs []domain.AuthorizedChat, messageID string) (ports.MediaDescriptor, error) {
	if len(chatProofs) == 0 {
		return ports.MediaDescriptor{}, domain.ErrChatNotInScope
	}
	for _, p := range chatProofs {
		if !p.AllowMedia() {
			return ports.MediaDescriptor{}, domain.ErrMediaNotAllowed
		}
	}
	db, cleanup, err := a.openChatSnapshot(ctx)
	if err != nil {
		return ports.MediaDescriptor{}, err
	}
	defer cleanup()

	jids := proofJIDStrings(chatProofs)
	placeholders, args := inClause(jids)
	where := fmt.Sprintf("c.ZCONTACTJID in (%s) and m.ZSTANZAID = ?", placeholders)
	args = append(args, messageID)

	since := latestSince(chatProofs)
	if !since.IsZero() {
		where += " and m.ZMESSAGEDATE >= ?"
		args = append(args, toAppleEpoch(since))
	}

	row := db.QueryRowContext(ctx, fmt.Sprintf(`
		select coalesce(c.ZCONTACTJID, ''), coalesce(m.ZMESSAGETYPE, 0), coalesce(mi.ZMEDIALOCALPATH, ''), coalesce(mi.ZFILESIZE, 0)
		from ZWAMESSAGE m
		join ZWACHATSESSION c on c.Z_PK = m.ZCHATSESSION
		left join ZWAMEDIAITEM mi on mi.Z_PK = coalesce(
			nullif(m.ZMEDIAITEM, 0),
			(select mi2.Z_PK from ZWAMEDIAITEM mi2 where mi2.ZMESSAGE = m.Z_PK order by mi2.Z_PK limit 1)
		)
		where %s
		limit 1`, where), args...)

	var rawChatJID string
	var rawType int
	var relPath string
	var fileSize int64
	if err := row.Scan(&rawChatJID, &rawType, &relPath, &fileSize); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ports.MediaDescriptor{}, domain.ErrMediaNotFound
		}
		return ports.MediaDescriptor{}, err
	}
	if relPath == "" {
		return ports.MediaDescriptor{}, domain.ErrMediaNotFound
	}
	chatJID, err := domain.ParseChatJID(rawChatJID)
	if err != nil {
		return ports.MediaDescriptor{}, domain.ErrMediaNotFound
	}
	safeRel, err := domain.ValidateMediaRelPath(relPath)
	if err != nil {
		return ports.MediaDescriptor{}, err
	}

	absPath, err := a.resolveUnderMessageRoot(safeRel)
	if err != nil {
		return ports.MediaDescriptor{}, err
	}
	dataless, err := a.isDataless(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			return ports.MediaDescriptor{}, domain.ErrMediaNotFound
		}
		return ports.MediaDescriptor{}, err
	}
	if dataless {
		return ports.MediaDescriptor{}, domain.ErrDatalessStub
	}

	kind := mediaKind(rawType)
	if kind == "" {
		kind = "document"
	}
	return ports.MediaDescriptor{
		MessageID:  messageID,
		ChatJID:    chatJID,
		Kind:       kind,
		SourcePath: absPath,
		SizeBytes:  fileSize,
	}, nil
}

func (a *Archive) resolveUnderMessageRoot(safeRel domain.SafeMediaRelPath) (string, error) {
	msgRoot := filepath.Clean(filepath.Join(a.containerDir, "Message"))
	rel := safeRel.String()
	var candidate string
	if strings.HasPrefix(rel, "Message/") {
		candidate = filepath.Clean(filepath.Join(a.containerDir, rel))
	} else {
		candidate = filepath.Clean(filepath.Join(msgRoot, rel))
	}
	prefix := msgRoot + string(filepath.Separator)
	if !strings.HasPrefix(candidate, prefix) {
		return "", domain.ErrInvalidMediaPath
	}
	// Reject symlinks directly and verify resolved path remains strictly inside Message/.
	info, err := os.Lstat(candidate)
	if err == nil && info.Mode()&os.ModeSymlink != 0 {
		return "", domain.ErrInvalidMediaPath
	}
	if err == nil {
		realRoot, rootErr := filepath.EvalSymlinks(msgRoot)
		realCand, candErr := filepath.EvalSymlinks(candidate)
		if rootErr == nil && candErr == nil {
			realPrefix := filepath.Clean(realRoot) + string(filepath.Separator)
			if !strings.HasPrefix(filepath.Clean(realCand), realPrefix) {
				return "", domain.ErrInvalidMediaPath
			}
		}
	}
	return candidate, nil
}

type contactsIndex struct {
	names   map[string]string
	phones  map[string]string
	aliases map[string][]string
}

func newContactsIndex() contactsIndex {
	return contactsIndex{
		names:   map[string]string{},
		phones:  map[string]string{},
		aliases: map[string][]string{},
	}
}

func (idx *contactsIndex) addAlias(a, b string) {
	if a == "" || b == "" || a == b {
		return
	}
	idx.aliases[a] = appendUnique(idx.aliases[a], b)
	idx.aliases[b] = appendUnique(idx.aliases[b], a)
}

func (idx *contactsIndex) setNameIfBetter(key, candidate string) {
	if key == "" || !domain.IsHumanDisplayName(candidate) {
		return
	}
	if _, exists := idx.names[key]; !exists {
		idx.names[key] = domain.SanitizeDisplayName(candidate)
	}
}

func (idx *contactsIndex) setNameForJIDAndBare(jid, candidate string) {
	if jid == "" || !domain.IsHumanDisplayName(candidate) {
		return
	}
	clean := domain.SanitizeDisplayName(candidate)
	idx.setNameIfBetter(jid, clean)
	if bare := stripJIDDomain(jid); bare != "" {
		idx.setNameIfBetter(bare, clean)
	}
}

func (idx *contactsIndex) propagateAcrossAliases() {
	for jid, aliasList := range idx.aliases {
		// Propagate names across alias pairs.
		if name, ok := idx.names[jid]; ok && domain.IsHumanDisplayName(name) {
			for _, alias := range aliasList {
				idx.setNameForJIDAndBare(alias, name)
			}
		} else {
			for _, alias := range aliasList {
				if aliasName, ok := idx.names[alias]; ok && domain.IsHumanDisplayName(aliasName) {
					idx.setNameForJIDAndBare(jid, aliasName)
					break
				}
			}
		}
		// Propagate phone digits across alias pairs.
		if phone := idx.phones[jid]; phone != "" {
			for _, alias := range aliasList {
				if idx.phones[alias] == "" {
					idx.phones[alias] = phone
				}
			}
		} else {
			for _, alias := range aliasList {
				if aliasPhone := idx.phones[alias]; aliasPhone != "" {
					idx.phones[jid] = aliasPhone
					break
				}
			}
		}
	}
}

func (idx contactsIndex) canonicalSender(rawJID string) string {
	if rawJID == "" {
		return "unknown"
	}
	candidates := []string{rawJID}
	candidates = append(candidates, idx.aliases[rawJID]...)
	// Prefer a stable @s.whatsapp.net JID if present so PN and LID messages from one contact
	// derive the exact same per-grant SenderHandle.
	slices.Sort(candidates)
	for _, c := range candidates {
		if strings.HasSuffix(c, "@s.whatsapp.net") {
			return c
		}
	}
	return candidates[0]
}

func (a *Archive) readContactsIndex(ctx context.Context) (contactsIndex, error) {
	idx := newContactsIndex()

	if err := a.loadContactsV2(ctx, &idx); err != nil {
		return idx, err
	}
	if err := a.loadLIDPairs(ctx, &idx); err != nil {
		return idx, err
	}
	idx.propagateAcrossAliases()
	return idx, nil
}

func (a *Archive) loadContactsV2(ctx context.Context, idx *contactsIndex) error {
	src := filepath.Join(a.containerDir, "ContactsV2.sqlite")
	if _, err := os.Stat(src); os.IsNotExist(err) {
		return nil
	}
	db, cleanup, err := openSnapshotWithRetry(ctx, src)
	if err != nil {
		return err
	}
	defer cleanup()

	rows, err := db.QueryContext(ctx, `
		select coalesce(ZWHATSAPPID,''), coalesce(ZPHONENUMBER,''), coalesce(ZFULLNAME,''),
		       coalesce(ZGIVENNAME,''), coalesce(ZBUSINESSNAME,''), coalesce(ZUSERNAME,''), coalesce(ZLID,'')
		from ZWAADDRESSBOOKCONTACT`)
	if err != nil {
		if isMissingSchemaError(err) {
			return nil
		}
		return err
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var waID, phone, full, given, biz, user, lid string
		if err := rows.Scan(&waID, &phone, &full, &given, &biz, &user, &lid); err != nil {
			return err
		}
		if waID == "" && lid == "" {
			continue
		}
		humanName := firstHumanName(full, biz, user, given)
		digits := domain.OnlyDigits(phone)
		if digits == "" && strings.HasSuffix(waID, "@s.whatsapp.net") {
			digits = domain.OnlyDigits(stripJIDDomain(waID))
		}
		if waID != "" {
			if humanName != "" {
				idx.setNameForJIDAndBare(waID, humanName)
			}
			if digits != "" {
				idx.phones[waID] = digits
			}
		}
		if lid != "" {
			lidJID := normalizeLIDJID(lid)
			if humanName != "" {
				idx.setNameForJIDAndBare(lidJID, humanName)
			}
			if digits != "" {
				idx.phones[lidJID] = digits
			}
			if waID != "" {
				idx.addAlias(waID, lidJID)
			} else if digits != "" {
				pnJID := digits + "@s.whatsapp.net"
				idx.addAlias(pnJID, lidJID)
				idx.phones[pnJID] = digits
				if humanName != "" {
					idx.setNameForJIDAndBare(pnJID, humanName)
				}
			}
		}
	}
	return rows.Err()
}

// loadLIDPairs reads the optional macOS WhatsApp Desktop LID.sqlite database
// (table ZWAPHONENUMBERLIDPAIR, columns ZLID and ZPHONENUMBER).
// Missing file or missing table/columns are ignored gracefully.
func (a *Archive) loadLIDPairs(ctx context.Context, idx *contactsIndex) error {
	src := filepath.Join(a.containerDir, "LID.sqlite")
	if _, err := os.Stat(src); os.IsNotExist(err) {
		return nil
	}
	db, cleanup, err := openSnapshotWithRetry(ctx, src)
	if err != nil {
		return err
	}
	defer cleanup()

	rows, err := db.QueryContext(ctx, `
		select coalesce(cast(ZLID as text), ''), coalesce(cast(ZPHONENUMBER as text), '')
		from ZWAPHONENUMBERLIDPAIR`)
	if err != nil {
		if isMissingSchemaError(err) {
			return nil
		}
		return err
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var rawLID, rawPhone string
		if err := rows.Scan(&rawLID, &rawPhone); err != nil {
			return err
		}
		lidJID := normalizeLIDJID(rawLID)
		phoneLocal, _, _ := strings.Cut(strings.TrimSpace(rawPhone), "@")
		phoneDigits := domain.OnlyDigits(phoneLocal)
		if lidJID == "" || phoneDigits == "" {
			continue
		}
		pnJID := phoneDigits + "@s.whatsapp.net"
		idx.addAlias(pnJID, lidJID)
		if idx.phones[lidJID] == "" {
			idx.phones[lidJID] = phoneDigits
		}
		if idx.phones[pnJID] == "" {
			idx.phones[pnJID] = phoneDigits
		}
	}
	return rows.Err()
}

func (a *Archive) openChatSnapshot(ctx context.Context) (*sql.DB, func(), error) {
	return openSnapshotWithRetry(ctx, filepath.Join(a.containerDir, "ChatStorage.sqlite"))
}

// openSnapshotWithRetry copies sqlite + -wal + -shm into a private 0700 temp directory
// and validates PRAGMA quick_check(1), retrying up to 3 times if WhatsApp checkpoints mid-copy.
func openSnapshotWithRetry(ctx context.Context, srcPath string) (*sql.DB, func(), error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		db, cleanup, err := openSingleSnapshot(ctx, srcPath)
		if err == nil {
			return db, cleanup, nil
		}
		lastErr = err
		if os.IsPermission(err) || os.IsNotExist(err) {
			return nil, nil, err
		}
		select {
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		case <-time.After(time.Duration(attempt+1) * 50 * time.Millisecond):
		}
	}
	return nil, nil, lastErr
}

func openSingleSnapshot(ctx context.Context, srcPath string) (*sql.DB, func(), error) {
	tmpDir, err := os.MkdirTemp("", "wa-gateway-snap-*")
	if err != nil {
		return nil, nil, err
	}
	if err := os.Chmod(tmpDir, 0o700); err != nil {
		_ = os.RemoveAll(tmpDir)
		return nil, nil, err
	}
	base := filepath.Base(srcPath)
	dstDB := filepath.Join(tmpDir, base)
	if err := copyFile(srcPath, dstDB); err != nil {
		_ = os.RemoveAll(tmpDir)
		return nil, nil, err
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := copyFile(srcPath+suffix, dstDB+suffix); err != nil && !os.IsNotExist(err) {
			_ = os.RemoveAll(tmpDir)
			return nil, nil, err
		}
	}
	dsn := fmt.Sprintf("file:%s?mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)&_pragma=temp_store(MEMORY)", dstDB)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		_ = os.RemoveAll(tmpDir)
		return nil, nil, err
	}
	var check string
	if err := db.QueryRowContext(ctx, "PRAGMA quick_check(1)").Scan(&check); err != nil || check != "ok" {
		_ = db.Close()
		_ = os.RemoveAll(tmpDir)
		if err != nil {
			return nil, nil, fmt.Errorf("snapshot quick_check failed: %w", err)
		}
		return nil, nil, fmt.Errorf("snapshot quick_check returned %q", check)
	}
	cleanup := func() {
		_ = db.Close()
		_ = os.RemoveAll(tmpDir)
	}
	return db, cleanup, nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func queryChats(ctx context.Context, db *sql.DB, filterJIDs []string, contacts contactsIndex) ([]domain.Chat, error) {
	var args []any
	where := "coalesce(c.ZREMOVED, 0) = 0 and coalesce(c.ZHIDDEN, 0) = 0"
	if filterJIDs != nil {
		if len(filterJIDs) == 0 {
			return []domain.Chat{}, nil
		}
		placeholders, inArgs := inClause(filterJIDs)
		args = append(args, inArgs...)
		where += fmt.Sprintf(" and c.ZCONTACTJID in (%s)", placeholders)
	}

	rows, err := db.QueryContext(ctx, fmt.Sprintf(`
		select coalesce(c.ZCONTACTJID,''), coalesce(c.ZPARTNERNAME,''), c.ZLASTMESSAGEDATE,
		       coalesce(c.ZUNREADCOUNT,0), coalesce(c.ZARCHIVED,0), coalesce(c.ZSESSIONTYPE,0),
		       count(m.Z_PK)
		from ZWACHATSESSION c
		left join ZWAMESSAGE m on m.ZCHATSESSION = c.Z_PK
		where %s
		group by c.Z_PK`, where), args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	merged := map[domain.ChatJID]domain.Chat{}
	for rows.Next() {
		var rawJID, partnerName string
		var last sql.NullFloat64
		var unread, archived, rawSessionType, msgCount int
		if err := rows.Scan(&rawJID, &partnerName, &last, &unread, &archived, &rawSessionType, &msgCount); err != nil {
			return nil, err
		}
		jid, err := domain.ParseChatJID(rawJID)
		if err != nil {
			continue
		}
		name := firstHumanName(partnerName, contacts.names[rawJID], contacts.names[stripJIDDomain(rawJID)])
		if name == "" {
			name = firstNonEmpty(partnerName, contacts.names[rawJID])
		}
		c := domain.Chat{
			JID:           jid,
			Name:          name,
			Kind:          classifyChatKind(rawJID, rawSessionType),
			PhoneDigits:   firstNonEmpty(contacts.phones[rawJID], jid.PhoneDigits()),
			LastMessageAt: fromAppleNullTime(last),
			MessageCount:  msgCount,
			UnreadCount:   unread,
			Archived:      archived != 0,
		}
		if prev, ok := merged[jid]; ok {
			if prev.LastMessageAt.After(c.LastMessageAt) {
				prev.MessageCount += c.MessageCount
				prev.UnreadCount += c.UnreadCount
				if prev.Name == "" {
					prev.Name = c.Name
				}
				if prev.PhoneDigits == "" {
					prev.PhoneDigits = c.PhoneDigits
				}
				merged[jid] = prev
			} else {
				c.MessageCount += prev.MessageCount
				c.UnreadCount += prev.UnreadCount
				if c.Name == "" {
					c.Name = prev.Name
				}
				if c.PhoneDigits == "" {
					c.PhoneDigits = prev.PhoneDigits
				}
				merged[jid] = c
			}
			continue
		}
		merged[jid] = c
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]domain.Chat, 0, len(merged))
	for _, c := range merged {
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b domain.Chat) int {
		if c := b.LastMessageAt.Compare(a.LastMessageAt); c != 0 {
			return c
		}
		return cmp.Compare(a.JID.String(), b.JID.String())
	})
	return out, nil
}

// enrichNamesFromChatDB merges ZWAGROUPMEMBER, ZWACHATSESSION DM partner names, and ZWAPROFILEPUSHNAME
// into the contacts name map so both sender names and @<lid> mentions resolve without leaking phone numbers.
func enrichNamesFromChatDB(ctx context.Context, db *sql.DB, idx *contactsIndex) {
	if rows, err := db.QueryContext(ctx, `
		select coalesce(ZMEMBERJID,''), coalesce(ZCONTACTNAME,''), coalesce(ZFIRSTNAME,'')
		from ZWAGROUPMEMBER`); err == nil {
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var jid, contactName, firstName string
			if err := rows.Scan(&jid, &contactName, &firstName); err != nil {
				break
			}
			if name := firstHumanName(contactName, firstName); name != "" {
				idx.setNameForJIDAndBare(jid, name)
			}
		}
	}

	if rows, err := db.QueryContext(ctx, `
		select coalesce(ZCONTACTJID,''), coalesce(ZPARTNERNAME,'')
		from ZWACHATSESSION
		where coalesce(ZSESSIONTYPE, 0) = 0`); err == nil {
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var jid, partner string
			if err := rows.Scan(&jid, &partner); err != nil {
				break
			}
			if !strings.HasSuffix(jid, "@g.us") && domain.IsHumanDisplayName(partner) {
				idx.setNameForJIDAndBare(jid, partner)
			}
		}
	}

	if rows, err := db.QueryContext(ctx, `
		select coalesce(ZJID,''), coalesce(ZPUSHNAME,'')
		from ZWAPROFILEPUSHNAME`); err == nil {
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var jid, push string
			if err := rows.Scan(&jid, &push); err != nil {
				break
			}
			if domain.IsHumanDisplayName(push) {
				idx.setNameForJIDAndBare(jid, push)
			}
		}
	}

	idx.propagateAcrossAliases()
}

func scanMessages(ctx context.Context, db *sql.DB, sqlQuery string, args []any, contacts contactsIndex) ([]domain.Message, error) {
	rows, err := db.QueryContext(ctx, sqlQuery, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]domain.Message, 0)
	for rows.Next() {
		var pk int64
		var rawChatJID, stanzaID, text, fromJID, toJID, pushName string
		var memberJID, memberName, memberFirst, mediaPath, mediaTitle, vcardName string
		var fromMe, rawType int
		var msgDate sql.NullFloat64
		var mediaSize int64
		if err := rows.Scan(
			&pk, &rawChatJID, &stanzaID, &fromMe, &msgDate,
			&text, &rawType, &fromJID, &toJID, &pushName,
			&memberJID, &memberName, &memberFirst,
			&mediaPath, &mediaTitle, &vcardName, &mediaSize,
		); err != nil {
			return nil, err
		}
		chatJID, err := domain.ParseChatJID(rawChatJID)
		if err != nil || stanzaID == "" {
			continue
		}
		canonicalSender, senderName := resolveSender(
			fromMe != 0, rawChatJID, fromJID, pushName, memberJID, memberName, memberFirst, contacts,
		)
		if text == "" {
			text = firstNonEmpty(mediaTitle, vcardName)
		}
		text = domain.ResolveMentions(text, contacts.names)
		kind := mediaKind(rawType)
		out = append(out, domain.Message{
			ID:              stanzaID,
			ChatJID:         chatJID,
			FromMe:          fromMe != 0,
			CanonicalSender: canonicalSender,
			SenderName:      senderName,
			Timestamp:       fromAppleNullTime(msgDate),
			Text:            text,
			MessageType:     messageTypeLabel(rawType),
			HasMedia:        mediaPath != "",
			MediaKind:       kind,
			MediaSize:       mediaSize,
		})
	}
	return out, rows.Err()
}

func resolveSender(fromMe bool, chatJID, fromJID, pushName, memberJID, memberName, memberFirst string, contacts contactsIndex) (string, string) {
	if fromMe {
		return "self", "me"
	}
	rawSenderJID := firstNonEmpty(memberJID, fromJID, chatJID)
	canonical := contacts.canonicalSender(rawSenderJID)
	name := firstHumanName(
		memberName,
		contacts.names[rawSenderJID],
		contacts.names[stripJIDDomain(rawSenderJID)],
		contacts.names[canonical],
		memberFirst,
		pushName,
	)
	return canonical, domain.SanitizeDisplayName(name)
}

func classifyChatKind(rawJID string, rawSessionType int) domain.ChatKind {
	switch {
	case strings.HasSuffix(rawJID, "@g.us"):
		return domain.ChatKindGroup
	case strings.Contains(rawJID, "@newsletter"):
		return domain.ChatKindNewsletter
	case strings.Contains(rawJID, "@status") || rawJID == "status@broadcast" || rawSessionType == 3:
		return domain.ChatKindStatus
	default:
		return domain.ChatKindDM
	}
}

func messageTypeLabel(raw int) string {
	switch raw {
	case 0:
		return "text"
	case 1:
		return "image"
	case 2:
		return "video"
	case 3:
		return "audio"
	case 4:
		return "contact"
	case 5:
		return "location"
	case 6:
		return "system"
	case 7:
		return "link"
	case 8:
		return "document"
	case 10:
		return "group_event"
	case 11:
		return "gif"
	case 14:
		return "reaction"
	case 15:
		return "sticker"
	default:
		return fmt.Sprintf("type_%d", raw)
	}
}

func mediaKind(raw int) string {
	switch raw {
	case 1, 11, 15:
		return "image"
	case 2:
		return "video"
	case 3:
		return "audio"
	case 8:
		return "document"
	default:
		return ""
	}
}

func proofJIDStrings(proofs []domain.AuthorizedChat) []string {
	out := make([]string, 0, len(proofs))
	for _, p := range proofs {
		out = append(out, p.ChatJID().String())
	}
	return out
}

func latestSince(proofs []domain.AuthorizedChat) time.Time {
	var since time.Time
	for _, p := range proofs {
		if p.Since().After(since) {
			since = p.Since()
		}
	}
	return since
}

func inClause(vals []string) (string, []any) {
	placeholders := make([]string, len(vals))
	args := make([]any, len(vals))
	for i, v := range vals {
		placeholders[i] = "?"
		args[i] = v
	}
	return strings.Join(placeholders, ","), args
}

func normalizeLIDJID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, "@") {
		return trimmed
	}
	return trimmed + "@lid"
}

func stripJIDDomain(jid string) string {
	local, _, ok := strings.Cut(jid, "@")
	if !ok {
		return jid
	}
	return local
}

func isMissingSchemaError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "no such table") || strings.Contains(msg, "no such column")
}

func toAppleEpoch(t time.Time) float64 {
	u := t.UTC()
	return float64(u.Unix()-appleEpochOffset) + float64(u.Nanosecond())/1e9
}

func fromAppleNullTime(v sql.NullFloat64) time.Time {
	if !v.Valid || v.Float64 == 0 {
		return time.Time{}
	}
	sec := math.Floor(v.Float64)
	nsec := int64(math.Round((v.Float64 - sec) * 1e9))
	return time.Unix(int64(sec)+appleEpochOffset, nsec).UTC()
}

func clampLimit(v, def, max int) int {
	if v <= 0 {
		return def
	}
	if v > max {
		return max
	}
	return v
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func firstHumanName(vals ...string) string {
	for _, v := range vals {
		if domain.IsHumanDisplayName(v) {
			return domain.SanitizeDisplayName(v)
		}
	}
	return ""
}

func appendUnique(slice []string, item string) []string {
	if slices.Contains(slice, item) {
		return slice
	}
	return append(slice, item)
}
