package gateway

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"wa-gateway/internal/domain"
	"wa-gateway/internal/ports"
)

// ErrAdminGrantNotFound distinguishes a missing grantId on /admin/grants/{grantId}/* (404)
// from an invalid/expired bearer token on /v1/* (401).
var ErrAdminGrantNotFound = errors.New("grant not found")

// RevisionConflictError carries the current draft state so HTTP handlers return
// 409 {"error":"revision conflict","draft":{...}}.
type RevisionConflictError struct {
	Current *DraftView
}

func (e *RevisionConflictError) Error() string { return domain.ErrRevisionConflict.Error() }
func (e *RevisionConflictError) Unwrap() error { return domain.ErrRevisionConflict }

type AdminChatView struct {
	JID              domain.ChatJID  `json:"jid"`
	Name             string          `json:"name"`
	Kind             domain.ChatKind `json:"kind"`
	LastMessageAt    time.Time       `json:"lastMessageAt"`
	MessageCount     int             `json:"messageCount"`
	UnreadCount      int             `json:"unreadCount"`
	Archived         bool            `json:"archived"`
	CanDirectPrefill bool            `json:"canDirectPrefill"`
}

const (
	DefaultGrantTTLMinutes = 7 * 24 * 60  // 10080 (7 days)
	MaxGrantTTLMinutes     = 30 * 24 * 60 // 43200 (30 days)
)

type MintGrantRequest struct {
	ChatJIDs   []string `json:"chatJids"`
	Tier       string   `json:"tier"`
	AllowMedia bool     `json:"allowMedia"`
	WindowDays int      `json:"windowDays"`
	TTLMinutes *int     `json:"ttlMinutes"`
	Label      string   `json:"label"`

	ttlMinutesPresent bool
}

func (r *MintGrantRequest) UnmarshalJSON(data []byte) error {
	type alias MintGrantRequest
	var aux alias
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	*r = MintGrantRequest(aux)
	for k := range fields {
		if strings.EqualFold(k, "ttlMinutes") {
			r.ttlMinutesPresent = true
			break
		}
	}
	return nil
}

type GrantChatView struct {
	Handle           domain.ChatHandle `json:"handle"`
	Name             string            `json:"name"`
	Kind             domain.ChatKind   `json:"kind"`
	CanDirectPrefill bool              `json:"canDirectPrefill"`
}

type MintedGrant struct {
	GrantID    string           `json:"grantId"`
	Token      string           `json:"token"`
	Tier       domain.GrantTier `json:"tier"`
	AllowMedia bool             `json:"allowMedia"`
	WindowDays int              `json:"windowDays"`
	ExpiresAt  *time.Time       `json:"expiresAt"`
	Chats      []GrantChatView  `json:"chats"`
}

type AdminGrantSummary struct {
	GrantID    string           `json:"grantId"`
	Label      string           `json:"label"`
	Tier       domain.GrantTier `json:"tier"`
	AllowMedia bool             `json:"allowMedia"`
	WindowDays int              `json:"windowDays"`
	CreatedAt  time.Time        `json:"createdAt"`
	ExpiresAt  *time.Time       `json:"expiresAt"`
	Chats      []GrantChatView  `json:"chats"`
}

type AgentChatView struct {
	Handle        domain.ChatHandle `json:"handle"`
	Name          string            `json:"name"`
	Kind          domain.ChatKind   `json:"kind"`
	LastMessageAt time.Time         `json:"lastMessageAt"`
	MessageCount  int               `json:"messageCount"`
	UnreadCount   int               `json:"unreadCount"`
}

type AgentMessageView struct {
	ID           string              `json:"id"`
	ChatHandle   domain.ChatHandle   `json:"chatHandle"`
	FromMe       bool                `json:"fromMe"`
	SenderHandle domain.SenderHandle `json:"senderHandle"`
	SenderName   string              `json:"senderName"`
	Timestamp    time.Time           `json:"timestamp"`
	Text         string              `json:"text"`
	MessageType  string              `json:"messageType"`
	HasMedia     bool                `json:"hasMedia"`
	MediaKind    string              `json:"mediaKind"`
	MediaSize    int64               `json:"mediaSize"`
}

type StagedMediaView struct {
	MessageID  string            `json:"messageId"`
	ChatHandle domain.ChatHandle `json:"chatHandle"`
	Kind       string            `json:"kind"`
	StagedPath string            `json:"stagedPath"`
	SizeBytes  int64             `json:"sizeBytes"`
}

type DraftView struct {
	DraftID           domain.DraftID    `json:"draftId"`
	ChatHandle        domain.ChatHandle `json:"chatHandle"`
	ChatName          string            `json:"chatName"`
	ChatKind          domain.ChatKind   `json:"chatKind"`
	Mode              domain.DraftMode  `json:"mode"`
	Text              string            `json:"text"`
	Revision          int               `json:"revision"`
	UpdatedAt         time.Time         `json:"updatedAt"`
	RequiresHumanSend bool              `json:"requiresHumanSend"`
}

type OpenedDraft struct {
	Opened bool             `json:"opened"`
	Mode   domain.DraftMode `json:"mode"`
}

type chatBinding struct {
	handle      domain.ChatHandle
	primaryJID  domain.ChatJID
	allJIDs     []domain.ChatJID
	name        string
	kind        domain.ChatKind
	phoneDigits string
}

func (b chatBinding) asDomainChat() domain.Chat {
	return domain.Chat{
		JID:         b.primaryJID,
		Name:        b.name,
		Kind:        b.kind,
		PhoneDigits: b.phoneDigits,
	}
}

type grantRecord struct {
	grant         domain.Grant
	bindings      []chatBinding
	byHandle      map[domain.ChatHandle]chatBinding
	handleByJID   map[domain.ChatJID]domain.ChatHandle
	draftByHandle map[domain.ChatHandle]*DraftView
	draftByID     map[domain.DraftID]*DraftView
}

type Service struct {
	archive     ports.ChatArchive
	presence    ports.PresenceVerifier
	transcriber ports.AudioTranscriber
	opener      ports.URLOpener
	clock       ports.Clock
	stageRoot   string

	mu               sync.RWMutex
	grantsByHash     map[string]*grantRecord
	hashByGrantID    map[string]string
	grantsFile       string
	desktopStatus    ports.DesktopStatusChecker
	presenceCooldown time.Duration
	lastPresenceDeny time.Time
}

func (s *Service) SetDesktopStatusChecker(c ports.DesktopStatusChecker) {
	s.mu.Lock()
	s.desktopStatus = c
	s.mu.Unlock()
}

func (s *Service) IsWhatsAppDesktopRunning(ctx context.Context) bool {
	s.mu.RLock()
	checker := s.desktopStatus
	s.mu.RUnlock()
	if checker == nil {
		return false
	}
	return checker.IsRunning(ctx)
}

func (s *Service) AdminOpenApp(ctx context.Context) error {
	return s.opener.OpenApp(ctx)
}

func (s *Service) SetPresenceCooldown(d time.Duration) {
	s.mu.Lock()
	s.presenceCooldown = d
	s.mu.Unlock()
}

func (s *Service) verifyPresence(ctx context.Context, reason string) error {
	now := s.clock.Now()
	s.mu.RLock()
	cooldown := s.presenceCooldown
	lastDeny := s.lastPresenceDeny
	s.mu.RUnlock()
	if cooldown > 0 && !lastDeny.IsZero() && now.Sub(lastDeny) < cooldown {
		return domain.ErrPresenceDenied
	}
	err := s.presence.Verify(ctx, reason)
	if err != nil && errors.Is(err, domain.ErrPresenceDenied) {
		s.mu.Lock()
		s.lastPresenceDeny = s.clock.Now()
		s.mu.Unlock()
	}
	return err
}

func New(
	archive ports.ChatArchive,
	presence ports.PresenceVerifier,
	transcriber ports.AudioTranscriber,
	opener ports.URLOpener,
	clock ports.Clock,
	stageRoot string,
) *Service {
	return &Service{
		archive:       archive,
		presence:      presence,
		transcriber:   transcriber,
		opener:        opener,
		clock:         clock,
		stageRoot:     stageRoot,
		grantsByHash:  map[string]*grantRecord{},
		hashByGrantID: map[string]string{},
	}
}

func (s *Service) AdminListChats(ctx context.Context) ([]AdminChatView, error) {
	chats, err := s.archive.ListAllChats(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]AdminChatView, 0, len(chats))
	for _, c := range chats {
		name := c.Name
		if strings.TrimSpace(name) == "" {
			name = domain.SanitizeChatName(name)
		}
		out = append(out, AdminChatView{
			JID:              c.JID,
			Name:             name,
			Kind:             c.Kind,
			LastMessageAt:    c.LastMessageAt,
			MessageCount:     c.MessageCount,
			UnreadCount:      c.UnreadCount,
			Archived:         c.Archived,
			CanDirectPrefill: c.CanDirectPrefill(),
		})
	}
	return out, nil
}

func (s *Service) AdminListGrants(_ context.Context) []AdminGrantSummary {
	s.mu.RLock()
	defer s.mu.RUnlock()

	now := s.clock.Now()
	out := make([]AdminGrantSummary, 0, len(s.grantsByHash))
	for _, rec := range s.grantsByHash {
		if !rec.grant.ExpiresAt.IsZero() && !now.Before(rec.grant.ExpiresAt) {
			continue
		}
		var exp *time.Time
		if !rec.grant.ExpiresAt.IsZero() {
			t := rec.grant.ExpiresAt.UTC()
			exp = &t
		}
		chats := make([]GrantChatView, 0, len(rec.bindings))
		for _, b := range rec.bindings {
			chats = append(chats, GrantChatView{
				Handle:           b.handle,
				Name:             b.name,
				Kind:             b.kind,
				CanDirectPrefill: b.asDomainChat().CanDirectPrefill(),
			})
		}
		out = append(out, AdminGrantSummary{
			GrantID:    rec.grant.ID,
			Label:      rec.grant.Label,
			Tier:       rec.grant.Tier,
			AllowMedia: rec.grant.AllowMedia,
			WindowDays: rec.grant.WindowDays,
			CreatedAt:  rec.grant.CreatedAt.UTC(),
			ExpiresAt:  exp,
			Chats:      chats,
		})
	}
	slices.SortFunc(out, func(a, b AdminGrantSummary) int {
		if c := b.CreatedAt.Compare(a.CreatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.GrantID, b.GrantID)
	})
	return out
}

func (s *Service) AdminMintGrant(ctx context.Context, req MintGrantRequest) (MintedGrant, error) {
	tier, err := domain.ParseGrantTier(req.Tier)
	if err != nil {
		return MintedGrant{}, err
	}
	ttl, untilRevoked, err := resolveGrantTTL(req)
	if err != nil {
		return MintedGrant{}, err
	}
	if len(req.ChatJIDs) == 0 {
		return MintedGrant{}, fmt.Errorf("%w: at least one chat JID required", domain.ErrInvalidChatJID)
	}
	parsed := make([]domain.ChatJID, 0, len(req.ChatJIDs))
	for _, raw := range req.ChatJIDs {
		j, err := domain.ParseChatJID(raw)
		if err != nil {
			return MintedGrant{}, err
		}
		parsed = append(parsed, j)
	}

	allChats, err := s.archive.ListAllChats(ctx)
	if err != nil {
		return MintedGrant{}, err
	}
	chatByJID := make(map[domain.ChatJID]domain.Chat, len(allChats))
	for _, c := range allChats {
		chatByJID[c.JID] = c
	}

	var displayNames []string
	for _, j := range parsed {
		if c, ok := chatByJID[j]; ok {
			displayNames = append(displayNames, fmt.Sprintf("%s (%s)", domain.SanitizeChatName(c.Name), c.Kind))
		} else {
			displayNames = append(displayNames, j.String())
		}
	}

	reason := fmt.Sprintf(
		"Grant WhatsApp %s access (%s) to: %s",
		tier,
		formatGrantDuration(ttl, untilRevoked),
		strings.Join(displayNames, ", "),
	)
	if err := s.verifyPresence(ctx, reason); err != nil {
		return MintedGrant{}, err
	}

	aliasMap, err := s.archive.ResolveAliases(ctx, parsed)
	if err != nil {
		return MintedGrant{}, err
	}

	bindings := make([]chatBinding, 0, len(parsed))
	byHandle := make(map[domain.ChatHandle]chatBinding, len(parsed))
	handleByJID := make(map[domain.ChatJID]domain.ChatHandle, len(parsed)*2)
	allowedJIDs := make([]domain.ChatJID, 0, len(parsed)*2)
	grantChats := make([]GrantChatView, 0, len(parsed))

	handleIndex := 0
	for _, primary := range parsed {
		if _, alreadyBound := handleByJID[primary]; alreadyBound {
			continue
		}
		handleIndex++
		handle, err := domain.NewChatHandle(handleIndex)
		if err != nil {
			return MintedGrant{}, err
		}

		aliases := aliasMap[primary]
		if len(aliases) == 0 {
			aliases = []domain.ChatJID{primary}
		}
		groupJIDs := make([]domain.ChatJID, 0, len(aliases))
		for _, j := range aliases {
			if _, exists := handleByJID[j]; exists {
				continue
			}
			handleByJID[j] = handle
			groupJIDs = append(groupJIDs, j)
			allowedJIDs = append(allowedJIDs, j)
		}

		name, kind, phoneDigits := resolveBindingMetadata(primary, groupJIDs, chatByJID)
		b := chatBinding{
			handle:      handle,
			primaryJID:  primary,
			allJIDs:     groupJIDs,
			name:        name,
			kind:        kind,
			phoneDigits: phoneDigits,
		}
		bindings = append(bindings, b)
		byHandle[handle] = b
		grantChats = append(grantChats, GrantChatView{
			Handle:           handle,
			Name:             name,
			Kind:             kind,
			CanDirectPrefill: b.asDomainChat().CanDirectPrefill(),
		})
	}

	windowDays := req.WindowDays
	if windowDays <= 0 {
		windowDays = 30
	}

	rawToken, err := randomHex("wa_cap_", 32)
	if err != nil {
		return MintedGrant{}, err
	}
	grantID, err := randomHex("gr_", 16)
	if err != nil {
		return MintedGrant{}, err
	}
	senderSalt, err := randomBytes(32)
	if err != nil {
		return MintedGrant{}, err
	}

	now := s.clock.Now()
	var expiresAt time.Time
	var expiresAtPtr *time.Time
	if !untilRevoked {
		expiresAt = now.Add(time.Duration(ttl) * time.Minute).UTC()
		t := expiresAt
		expiresAtPtr = &t
	}

	tokenHash := hashToken(rawToken)
	grant := domain.Grant{
		ID:          grantID,
		TokenHash:   tokenHash,
		SenderSalt:  senderSalt,
		Label:       req.Label,
		AllowedJIDs: allowedJIDs,
		Tier:        tier,
		AllowMedia:  req.AllowMedia,
		WindowDays:  windowDays,
		CreatedAt:   now.UTC(),
		ExpiresAt:   expiresAt,
	}

	rec := &grantRecord{
		grant:         grant,
		bindings:      bindings,
		byHandle:      byHandle,
		handleByJID:   handleByJID,
		draftByHandle: map[domain.ChatHandle]*DraftView{},
		draftByID:     map[domain.DraftID]*DraftView{},
	}

	s.mu.Lock()
	s.grantsByHash[tokenHash] = rec
	s.hashByGrantID[grantID] = tokenHash
	if err := s.persistGrantsLocked(); err != nil {
		delete(s.grantsByHash, tokenHash)
		delete(s.hashByGrantID, grantID)
		s.mu.Unlock()
		return MintedGrant{}, err
	}
	s.mu.Unlock()

	return MintedGrant{
		GrantID:    grant.ID,
		Token:      rawToken,
		Tier:       grant.Tier,
		AllowMedia: grant.AllowMedia,
		WindowDays: grant.WindowDays,
		ExpiresAt:  expiresAtPtr,
		Chats:      grantChats,
	}, nil
}

func resolveGrantTTL(req MintGrantRequest) (ttlMinutes int, untilRevoked bool, err error) {
	if req.TTLMinutes == nil {
		if req.ttlMinutesPresent {
			return 0, true, nil
		}
		return DefaultGrantTTLMinutes, false, nil
	}
	v := *req.TTLMinutes
	if v < 0 {
		return 0, false, fmt.Errorf("%w: ttlMinutes must be >= 0", domain.ErrInvalidTTL)
	}
	if v == 0 {
		return 0, true, nil
	}
	if v > MaxGrantTTLMinutes {
		v = MaxGrantTTLMinutes
	}
	return v, false, nil
}

func formatGrantDuration(ttlMinutes int, untilRevoked bool) string {
	if untilRevoked {
		return "until revoked"
	}
	if ttlMinutes%(24*60) == 0 {
		days := ttlMinutes / (24 * 60)
		if days > 1 {
			return fmt.Sprintf("%d days", days)
		}
	}
	if ttlMinutes%60 == 0 {
		hours := ttlMinutes / 60
		if hours == 1 {
			return "1 hour"
		}
		return fmt.Sprintf("%d hours", hours)
	}
	if ttlMinutes == 1 {
		return "1 minute"
	}
	return fmt.Sprintf("%d minutes", ttlMinutes)
}

// AdminRevokeGrant requires no Touch ID so narrowing or revoking access is always instant.
// Revocation removes the grant, discards all drafts for the grant, and deletes staged media.
func (s *Service) AdminRevokeGrant(_ context.Context, grantID string) error {
	s.mu.Lock()
	hash, ok := s.hashByGrantID[grantID]
	var persistErr error
	if ok {
		delete(s.grantsByHash, hash)
		delete(s.hashByGrantID, grantID)
		persistErr = s.persistGrantsLocked()
	}
	s.mu.Unlock()
	if ok && s.stageRoot != "" {
		_ = os.RemoveAll(filepath.Join(s.stageRoot, grantID))
	}
	return persistErr
}

func (s *Service) AdminListDrafts(_ context.Context, grantID string) ([]DraftView, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	rec, err := s.lookupActiveGrantByIDLocked(grantID)
	if err != nil {
		return nil, err
	}
	out := make([]DraftView, 0, len(rec.draftByHandle))
	for _, b := range rec.bindings {
		if d, exists := rec.draftByHandle[b.handle]; exists {
			out = append(out, *d)
		}
	}
	return out, nil
}

func (s *Service) AdminUpdateDraft(_ context.Context, grantID, rawDraftID, text string, expectedRevision int) (DraftView, error) {
	if err := domain.ValidateDraftText(text); err != nil {
		return DraftView{}, err
	}
	draftID, err := domain.ParseDraftID(rawDraftID)
	if err != nil {
		return DraftView{}, domain.ErrDraftNotFound
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	rec, err := s.lookupActiveGrantByIDLocked(grantID)
	if err != nil {
		return DraftView{}, err
	}
	existing, exists := rec.draftByID[draftID]
	if !exists {
		return DraftView{}, domain.ErrDraftNotFound
	}
	if expectedRevision != existing.Revision {
		snap := *existing
		return DraftView{}, &RevisionConflictError{Current: &snap}
	}
	existing.Text = text
	existing.Revision++
	existing.UpdatedAt = s.clock.Now()
	return *existing, nil
}

// AdminOpenDraft resolves the whatsapp:// URL internally inside wa-gateway and invokes
// URLOpener so phone numbers and deep-link URLs never leave wa-gateway.
func (s *Service) AdminOpenDraft(ctx context.Context, grantID, rawDraftID string) (OpenedDraft, error) {
	draftID, err := domain.ParseDraftID(rawDraftID)
	if err != nil {
		return OpenedDraft{}, domain.ErrDraftNotFound
	}

	s.mu.RLock()
	rec, err := s.lookupActiveGrantByIDLocked(grantID)
	if err != nil {
		s.mu.RUnlock()
		return OpenedDraft{}, err
	}
	existing, exists := rec.draftByID[draftID]
	if !exists {
		s.mu.RUnlock()
		return OpenedDraft{}, domain.ErrDraftNotFound
	}
	grant := rec.grant
	binding := rec.byHandle[existing.ChatHandle]
	draftText := existing.Text
	s.mu.RUnlock()

	proof, err := domain.AuthorizeChat(grant, binding.primaryJID, s.clock.Now())
	if err != nil {
		return OpenedDraft{}, err
	}
	target, err := domain.BuildDraftURL(proof, binding.asDomainChat(), draftText)
	if err != nil {
		return OpenedDraft{}, err
	}
	if err := s.opener.Open(ctx, target.URL); err != nil {
		return OpenedDraft{}, err
	}
	return OpenedDraft{
		Opened: true,
		Mode:   target.Mode,
	}, nil
}

func (s *Service) AgentListChats(ctx context.Context, rawToken string) ([]AgentChatView, error) {
	rec, err := s.lookupActiveGrant(rawToken)
	if err != nil {
		return nil, err
	}
	proofs, err := domain.AuthorizeAllChats(rec.grant, s.clock.Now())
	if err != nil {
		return nil, err
	}
	chats, err := s.archive.ListScopedChats(ctx, proofs)
	if err != nil {
		return nil, err
	}

	byHandle := make(map[domain.ChatHandle]AgentChatView, len(rec.bindings))
	for _, c := range chats {
		handle, ok := rec.handleByJID[c.JID]
		if !ok {
			continue
		}
		binding := rec.byHandle[handle]
		view := AgentChatView{
			Handle:        handle,
			Name:          binding.name,
			Kind:          binding.kind,
			LastMessageAt: c.LastMessageAt,
			MessageCount:  c.MessageCount,
			UnreadCount:   c.UnreadCount,
		}
		if prev, exists := byHandle[handle]; exists {
			view.MessageCount += prev.MessageCount
			view.UnreadCount += prev.UnreadCount
			if prev.LastMessageAt.After(view.LastMessageAt) {
				view.LastMessageAt = prev.LastMessageAt
			}
		}
		byHandle[handle] = view
	}

	out := make([]AgentChatView, 0, len(byHandle))
	for _, v := range byHandle {
		out = append(out, v)
	}
	slices.SortFunc(out, func(a, b AgentChatView) int {
		if c := b.LastMessageAt.Compare(a.LastMessageAt); c != 0 {
			return c
		}
		return cmp.Compare(a.Handle.String(), b.Handle.String())
	})
	return out, nil
}

func (s *Service) AgentReadMessages(ctx context.Context, rawToken, rawHandle string, q ports.MessageQuery) ([]AgentMessageView, error) {
	rec, binding, proofs, err := s.authorizeHandleRequest(rawToken, rawHandle)
	if err != nil {
		return nil, err
	}
	msgs, err := s.archive.ReadScopedMessages(ctx, proofs, q)
	if err != nil {
		return nil, err
	}
	return projectMessages(rec, binding.handle, msgs), nil
}

func (s *Service) AgentSearchMessages(ctx context.Context, rawToken, query string, q ports.MessageQuery) ([]AgentMessageView, error) {
	rec, err := s.lookupActiveGrant(rawToken)
	if err != nil {
		return nil, err
	}
	proofs, err := domain.AuthorizeAllChats(rec.grant, s.clock.Now())
	if err != nil {
		return nil, err
	}
	msgs, err := s.archive.SearchScopedMessages(ctx, proofs, query, q)
	if err != nil {
		return nil, err
	}
	return projectMessages(rec, domain.ChatHandle{}, msgs), nil
}

func (s *Service) AgentStageMedia(ctx context.Context, rawToken, rawHandle, messageID string) (StagedMediaView, error) {
	_, binding, proofs, err := s.authorizeHandleRequest(rawToken, rawHandle)
	if err != nil {
		return StagedMediaView{}, err
	}
	desc, err := s.archive.ResolveScopedMedia(ctx, proofs, messageID)
	if err != nil {
		return StagedMediaView{}, err
	}
	stagedPath, err := s.copyToStageDir(proofs[0].GrantID(), messageID, desc.SourcePath)
	if err != nil {
		return StagedMediaView{}, err
	}
	return StagedMediaView{
		MessageID:  desc.MessageID,
		ChatHandle: binding.handle,
		Kind:       desc.Kind,
		StagedPath: stagedPath,
		SizeBytes:  desc.SizeBytes,
	}, nil
}

func (s *Service) AgentTranscribeAudio(ctx context.Context, rawToken, rawHandle, messageID string) (ports.Transcript, error) {
	_, _, proofs, err := s.authorizeHandleRequest(rawToken, rawHandle)
	if err != nil {
		return ports.Transcript{}, err
	}
	desc, err := s.archive.ResolveScopedMedia(ctx, proofs, messageID)
	if err != nil {
		return ports.Transcript{}, err
	}
	if desc.Kind != "audio" {
		return ports.Transcript{}, domain.ErrNotAudioMedia
	}
	return s.transcriber.Transcribe(ctx, desc.SourcePath)
}

func (s *Service) AgentGetDraft(_ context.Context, rawToken, rawHandle string) (*DraftView, error) {
	if !strings.HasPrefix(rawToken, "wa_cap_") {
		return nil, domain.ErrGrantNotFound
	}
	h := hashToken(rawToken)
	now := s.clock.Now()

	s.mu.RLock()
	defer s.mu.RUnlock()

	rec, ok := s.grantsByHash[h]
	if !ok {
		return nil, domain.ErrGrantNotFound
	}
	if !rec.grant.ExpiresAt.IsZero() && !now.Before(rec.grant.ExpiresAt) {
		return nil, domain.ErrGrantExpired
	}
	handle, err := domain.ParseChatHandle(rawHandle)
	if err != nil {
		return nil, domain.ErrChatNotInScope
	}
	if _, exists := rec.byHandle[handle]; !exists {
		return nil, domain.ErrChatNotInScope
	}
	if rec.grant.Tier != domain.TierDraftOnly {
		return nil, domain.ErrDraftNotAllowed
	}
	existing, exists := rec.draftByHandle[handle]
	if !exists {
		return nil, nil
	}
	snap := *existing
	return &snap, nil
}

func (s *Service) AgentUpsertDraft(_ context.Context, rawToken, rawHandle, text string, expectedRevision int) (DraftView, error) {
	if !strings.HasPrefix(rawToken, "wa_cap_") {
		return DraftView{}, domain.ErrGrantNotFound
	}
	h := hashToken(rawToken)
	now := s.clock.Now()

	s.mu.Lock()
	defer s.mu.Unlock()

	rec, ok := s.grantsByHash[h]
	if !ok {
		return DraftView{}, domain.ErrGrantNotFound
	}
	if !rec.grant.ExpiresAt.IsZero() && !now.Before(rec.grant.ExpiresAt) {
		return DraftView{}, domain.ErrGrantExpired
	}
	handle, err := domain.ParseChatHandle(rawHandle)
	if err != nil {
		return DraftView{}, domain.ErrChatNotInScope
	}
	binding, exists := rec.byHandle[handle]
	if !exists {
		return DraftView{}, domain.ErrChatNotInScope
	}
	if rec.grant.Tier != domain.TierDraftOnly {
		return DraftView{}, domain.ErrDraftNotAllowed
	}
	if err := domain.ValidateDraftText(text); err != nil {
		return DraftView{}, err
	}

	existing := rec.draftByHandle[handle]
	if existing == nil {
		if expectedRevision != 0 {
			return DraftView{}, &RevisionConflictError{Current: nil}
		}
		rawID, err := randomHex("dr_", 16)
		if err != nil {
			return DraftView{}, err
		}
		draftID, err := domain.ParseDraftID(rawID)
		if err != nil {
			return DraftView{}, err
		}
		created := &DraftView{
			DraftID:           draftID,
			ChatHandle:        binding.handle,
			ChatName:          binding.name,
			ChatKind:          binding.kind,
			Mode:              domain.DetermineDraftMode(binding.asDomainChat()),
			Text:              text,
			Revision:          1,
			UpdatedAt:         now,
			RequiresHumanSend: true,
		}
		rec.draftByHandle[handle] = created
		rec.draftByID[draftID] = created
		return *created, nil
	}

	if expectedRevision != existing.Revision {
		snap := *existing
		return DraftView{}, &RevisionConflictError{Current: &snap}
	}
	existing.Text = text
	existing.Revision++
	existing.UpdatedAt = now
	return *existing, nil
}

func (s *Service) lookupActiveGrantByIDLocked(grantID string) (*grantRecord, error) {
	hash, ok := s.hashByGrantID[grantID]
	if !ok {
		return nil, ErrAdminGrantNotFound
	}
	rec, ok := s.grantsByHash[hash]
	if !ok {
		return nil, ErrAdminGrantNotFound
	}
	now := s.clock.Now()
	if !rec.grant.ExpiresAt.IsZero() && !now.Before(rec.grant.ExpiresAt) {
		return nil, domain.ErrGrantExpired
	}
	return rec, nil
}

func (s *Service) lookupActiveGrant(rawToken string) (*grantRecord, error) {
	if !strings.HasPrefix(rawToken, "wa_cap_") {
		return nil, domain.ErrGrantNotFound
	}
	h := hashToken(rawToken)
	s.mu.RLock()
	rec, ok := s.grantsByHash[h]
	s.mu.RUnlock()
	if !ok {
		return nil, domain.ErrGrantNotFound
	}
	if !rec.grant.ExpiresAt.IsZero() && !s.clock.Now().Before(rec.grant.ExpiresAt) {
		return nil, domain.ErrGrantExpired
	}
	return rec, nil
}

func (s *Service) authorizeHandleRequest(rawToken, rawHandle string) (*grantRecord, chatBinding, []domain.AuthorizedChat, error) {
	rec, err := s.lookupActiveGrant(rawToken)
	if err != nil {
		return nil, chatBinding{}, nil, err
	}
	handle, err := domain.ParseChatHandle(rawHandle)
	if err != nil {
		return nil, chatBinding{}, nil, domain.ErrChatNotInScope
	}
	binding, ok := rec.byHandle[handle]
	if !ok {
		return nil, chatBinding{}, nil, domain.ErrChatNotInScope
	}
	now := s.clock.Now()
	proofs := make([]domain.AuthorizedChat, 0, len(binding.allJIDs))
	for _, jid := range binding.allJIDs {
		p, err := domain.AuthorizeChat(rec.grant, jid, now)
		if err != nil {
			return nil, chatBinding{}, nil, err
		}
		proofs = append(proofs, p)
	}
	return rec, binding, proofs, nil
}

func projectMessages(rec *grantRecord, forcedHandle domain.ChatHandle, msgs []domain.Message) []AgentMessageView {
	out := make([]AgentMessageView, 0, len(msgs))
	for _, m := range msgs {
		handle := forcedHandle
		if handle.String() == "" {
			var ok bool
			handle, ok = rec.handleByJID[m.ChatJID]
			if !ok {
				continue
			}
		}
		canonical := m.CanonicalSender
		if canonical == "" {
			if m.FromMe {
				canonical = "self"
			} else {
				canonical = m.ChatJID.String()
			}
		}
		senderName := m.SenderName
		if m.FromMe {
			senderName = "me"
		} else {
			senderName = domain.SanitizeDisplayName(senderName)
		}
		out = append(out, AgentMessageView{
			ID:           m.ID,
			ChatHandle:   handle,
			FromMe:       m.FromMe,
			SenderHandle: domain.DeriveSenderHandle(rec.grant.SenderSalt, canonical),
			SenderName:   senderName,
			Timestamp:    m.Timestamp,
			Text:         m.Text,
			MessageType:  m.MessageType,
			HasMedia:     m.HasMedia,
			MediaKind:    m.MediaKind,
			MediaSize:    m.MediaSize,
		})
	}
	return out
}

func resolveBindingMetadata(primary domain.ChatJID, allJIDs []domain.ChatJID, chatByJID map[domain.ChatJID]domain.Chat) (string, domain.ChatKind, string) {
	var name string
	var kind domain.ChatKind
	var phoneDigits string

	for _, jid := range allJIDs {
		if c, ok := chatByJID[jid]; ok {
			if kind == "" {
				kind = c.Kind
			}
			if name == "" && domain.IsHumanDisplayName(c.Name) {
				name = domain.SanitizeChatName(c.Name)
			}
			if phoneDigits == "" {
				phoneDigits = c.ResolvedPhoneDigits()
			}
		}
		if phoneDigits == "" {
			phoneDigits = jid.PhoneDigits()
		}
	}
	if kind == "" {
		if primary.IsGroup() {
			kind = domain.ChatKindGroup
		} else {
			kind = domain.ChatKindDM
		}
	}
	if name == "" {
		name = domain.SanitizeChatName("")
	}
	return name, kind, phoneDigits
}

func (s *Service) copyToStageDir(grantID, messageID, srcPath string) (string, error) {
	ext := filepath.Ext(srcPath)
	if ext == "" {
		ext = ".bin"
	}
	safeName := sanitizeFilename(messageID) + ext
	dir := filepath.Join(s.stageRoot, grantID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	dst := filepath.Join(dir, safeName)
	in, err := os.Open(srcPath)
	if err != nil {
		return "", err
	}
	defer func() { _ = in.Close() }()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return "", err
	}
	if err := out.Close(); err != nil {
		return "", err
	}
	return dst, nil
}

func sanitizeFilename(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "media"
	}
	return b.String()
}

func randomBytes(numBytes int) ([]byte, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	return buf, nil
}

func randomHex(prefix string, numBytes int) (string, error) {
	buf, err := randomBytes(numBytes)
	if err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}

func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}
