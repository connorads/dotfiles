package domain

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const MaxDraftChars = 16000

var (
	ErrInvalidChatJID      = errors.New("invalid chat JID")
	ErrInvalidChatHandle   = errors.New("invalid chat handle")
	ErrInvalidSenderHandle = errors.New("invalid sender handle")
	ErrInvalidDraftID      = errors.New("invalid draft ID")
	ErrInvalidTier         = errors.New("invalid grant tier")
	ErrInvalidTTL          = errors.New("invalid grant ttl")
	ErrInvalidDraft        = errors.New("invalid draft text")
	ErrInvalidDraftURL     = errors.New("invalid draft URL")
	ErrInvalidMediaPath    = errors.New("invalid media relative path")

	ErrGrantNotFound    = errors.New("grant not found")
	ErrGrantExpired     = errors.New("grant expired")
	ErrChatNotInScope   = errors.New("chat not in grant scope")
	ErrDraftNotAllowed  = errors.New("grant tier does not permit drafting")
	ErrDraftNotFound    = errors.New("draft not found")
	ErrRevisionConflict = errors.New("revision conflict")
	ErrMediaNotAllowed  = errors.New("grant does not permit media access")
	ErrMediaNotFound    = errors.New("media not found")
	ErrNotAudioMedia    = errors.New("message media is not audio")
	ErrDatalessStub     = errors.New("media file is not materialized locally (dataless stub)")
	ErrPresenceDenied   = errors.New("human presence verification denied")
)

// ChatJID is a parsed WhatsApp chat identifier (e.g. 447700900123@s.whatsapp.net, 123@g.us, 999@lid).
type ChatJID struct {
	raw string
}

func ParseChatJID(raw string) (ChatJID, error) {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return ChatJID{}, fmt.Errorf("%w: empty or padded", ErrInvalidChatJID)
	}
	if strings.ContainsAny(raw, "/\\\x00 \t\r\n") {
		return ChatJID{}, fmt.Errorf("%w: illegal character", ErrInvalidChatJID)
	}
	local, domainPart, ok := strings.Cut(raw, "@")
	if !ok || local == "" || domainPart == "" {
		return ChatJID{}, fmt.Errorf("%w: missing local or domain part", ErrInvalidChatJID)
	}
	if strings.Contains(local, "..") || strings.Contains(domainPart, "..") {
		return ChatJID{}, fmt.Errorf("%w: traversal sequence", ErrInvalidChatJID)
	}
	return ChatJID{raw: raw}, nil
}

func (j ChatJID) String() string { return j.raw }

func (j ChatJID) IsZero() bool { return j.raw == "" }

func (j ChatJID) IsGroup() bool { return strings.HasSuffix(j.raw, "@g.us") }

func (j ChatJID) PhoneDigits() string {
	if !strings.HasSuffix(j.raw, "@s.whatsapp.net") {
		return ""
	}
	local, _, _ := strings.Cut(j.raw, "@")
	return OnlyDigits(local)
}

func (j ChatJID) MarshalText() ([]byte, error) {
	return []byte(j.raw), nil
}

func (j *ChatJID) UnmarshalText(b []byte) error {
	parsed, err := ParseChatJID(string(b))
	if err != nil {
		return err
	}
	*j = parsed
	return nil
}

// ChatHandle is an opaque per-grant chat identifier ("chat_1", "chat_2", ...) exposed on /v1/*.
type ChatHandle struct {
	raw string
}

func NewChatHandle(index int) (ChatHandle, error) {
	if index <= 0 {
		return ChatHandle{}, fmt.Errorf("%w: index must be positive", ErrInvalidChatHandle)
	}
	return ChatHandle{raw: fmt.Sprintf("chat_%d", index)}, nil
}

func ParseChatHandle(raw string) (ChatHandle, error) {
	if !strings.HasPrefix(raw, "chat_") {
		return ChatHandle{}, ErrInvalidChatHandle
	}
	suffix := strings.TrimPrefix(raw, "chat_")
	n, err := strconv.Atoi(suffix)
	if err != nil || n <= 0 || strconv.Itoa(n) != suffix {
		return ChatHandle{}, ErrInvalidChatHandle
	}
	return ChatHandle{raw: raw}, nil
}

func (h ChatHandle) String() string { return h.raw }

func (h ChatHandle) MarshalText() ([]byte, error) {
	return []byte(h.raw), nil
}

func (h *ChatHandle) UnmarshalText(b []byte) error {
	parsed, err := ParseChatHandle(string(b))
	if err != nil {
		return err
	}
	*h = parsed
	return nil
}

// SenderHandle is an opaque per-grant salted sender identifier ("sender_<8hex>").
type SenderHandle struct {
	raw string
}

func DeriveSenderHandle(salt []byte, canonicalSender string) SenderHandle {
	mac := hmac.New(sha256.New, salt)
	_, _ = mac.Write([]byte(canonicalSender))
	sum := mac.Sum(nil)
	return SenderHandle{raw: "sender_" + hex.EncodeToString(sum[:4])}
}

func (h SenderHandle) String() string { return h.raw }

func (h SenderHandle) MarshalText() ([]byte, error) {
	return []byte(h.raw), nil
}

func ParseSenderHandle(raw string) (SenderHandle, error) {
	if !strings.HasPrefix(raw, "sender_") {
		return SenderHandle{}, ErrInvalidSenderHandle
	}
	suffix := strings.TrimPrefix(raw, "sender_")
	if len(suffix) != 8 {
		return SenderHandle{}, ErrInvalidSenderHandle
	}
	for _, r := range suffix {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return SenderHandle{}, ErrInvalidSenderHandle
		}
	}
	return SenderHandle{raw: raw}, nil
}

func (h *SenderHandle) UnmarshalText(b []byte) error {
	parsed, err := ParseSenderHandle(string(b))
	if err != nil {
		return err
	}
	*h = parsed
	return nil
}

// DraftID is a branded draft identifier ("dr_<hex>").
type DraftID struct {
	raw string
}

func ParseDraftID(raw string) (DraftID, error) {
	if !strings.HasPrefix(raw, "dr_") {
		return DraftID{}, ErrInvalidDraftID
	}
	suffix := strings.TrimPrefix(raw, "dr_")
	if len(suffix) < 8 || len(suffix) > 64 {
		return DraftID{}, ErrInvalidDraftID
	}
	for _, r := range suffix {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return DraftID{}, ErrInvalidDraftID
		}
	}
	return DraftID{raw: raw}, nil
}

func (d DraftID) String() string { return d.raw }

func (d DraftID) MarshalText() ([]byte, error) {
	return []byte(d.raw), nil
}

func (d *DraftID) UnmarshalText(b []byte) error {
	parsed, err := ParseDraftID(string(b))
	if err != nil {
		return err
	}
	*d = parsed
	return nil
}

type GrantTier string

const (
	TierReadOnly  GrantTier = "read-only"
	TierDraftOnly GrantTier = "draft-only"
)

func ParseGrantTier(raw string) (GrantTier, error) {
	switch GrantTier(raw) {
	case TierReadOnly:
		return TierReadOnly, nil
	case TierDraftOnly:
		return TierDraftOnly, nil
	default:
		return "", fmt.Errorf("%w: %q", ErrInvalidTier, raw)
	}
}

type ChatKind string

const (
	ChatKindDM         ChatKind = "dm"
	ChatKindGroup      ChatKind = "group"
	ChatKindNewsletter ChatKind = "newsletter"
	ChatKindStatus     ChatKind = "status"
)

// Chat is the internal domain representation of a WhatsApp chat.
// PhoneDigits is intentionally excluded from JSON serialization so raw phone numbers
// cannot leak even if Chat is logged or marshalled accidentally.
type Chat struct {
	JID           ChatJID
	Name          string
	Kind          ChatKind
	PhoneDigits   string `json:"-"`
	LastMessageAt time.Time
	MessageCount  int
	UnreadCount   int
	Archived      bool
}

func (c Chat) ResolvedPhoneDigits() string {
	digits := OnlyDigits(c.PhoneDigits)
	if digits == "" && c.Kind == ChatKindDM {
		digits = c.JID.PhoneDigits()
	}
	return digits
}

func (c Chat) CanDirectPrefill() bool {
	return c.Kind == ChatKindDM && c.ResolvedPhoneDigits() != ""
}

// Message is the internal domain representation of a WhatsApp message read from an archive.
type Message struct {
	ID              string
	ChatJID         ChatJID
	FromMe          bool
	CanonicalSender string // internal canonical identity for per-grant SenderHandle derivation; never exposed
	SenderName      string
	Timestamp       time.Time
	Text            string
	MessageType     string
	HasMedia        bool
	MediaKind       string
	MediaSize       int64
}

type Grant struct {
	ID          string
	TokenHash   string
	SenderSalt  []byte
	Label       string
	AllowedJIDs []ChatJID
	Tier        GrantTier
	AllowMedia  bool
	WindowDays  int
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

// AuthorizedChat is an unforgeable proof token minted only by AuthorizeChat / AuthorizeAllChats.
// Downstream archive adapters require AuthorizedChat instead of raw strings, eliminating boolean blindness.
type AuthorizedChat struct {
	grantID    string
	chatJID    ChatJID
	tier       GrantTier
	allowMedia bool
	since      time.Time
}

func (a AuthorizedChat) GrantID() string  { return a.grantID }
func (a AuthorizedChat) ChatJID() ChatJID { return a.chatJID }
func (a AuthorizedChat) Tier() GrantTier  { return a.tier }
func (a AuthorizedChat) AllowMedia() bool { return a.allowMedia }
func (a AuthorizedChat) Since() time.Time { return a.since }

func AuthorizeChat(grant Grant, requested ChatJID, now time.Time) (AuthorizedChat, error) {
	if !grant.ExpiresAt.IsZero() && !now.Before(grant.ExpiresAt) {
		return AuthorizedChat{}, ErrGrantExpired
	}
	if !slices.Contains(grant.AllowedJIDs, requested) {
		return AuthorizedChat{}, ErrChatNotInScope
	}
	return AuthorizedChat{
		grantID:    grant.ID,
		chatJID:    requested,
		tier:       grant.Tier,
		allowMedia: grant.AllowMedia,
		since:      windowCutoff(grant.WindowDays, now),
	}, nil
}

func AuthorizeAllChats(grant Grant, now time.Time) ([]AuthorizedChat, error) {
	if !grant.ExpiresAt.IsZero() && !now.Before(grant.ExpiresAt) {
		return nil, ErrGrantExpired
	}
	since := windowCutoff(grant.WindowDays, now)
	out := make([]AuthorizedChat, 0, len(grant.AllowedJIDs))
	for _, jid := range grant.AllowedJIDs {
		out = append(out, AuthorizedChat{
			grantID:    grant.ID,
			chatJID:    jid,
			tier:       grant.Tier,
			allowMedia: grant.AllowMedia,
			since:      since,
		})
	}
	return out, nil
}

func windowCutoff(windowDays int, now time.Time) time.Time {
	if windowDays <= 0 {
		return time.Time{}
	}
	return now.AddDate(0, 0, -windowDays)
}

type DraftMode string

const (
	DraftModeDMPrefill   DraftMode = "dm_prefill"
	DraftModeGroupPicker DraftMode = "group_picker"
)

type DraftTarget struct {
	Mode DraftMode
	URL  string
}

func DetermineDraftMode(chat Chat) DraftMode {
	if chat.CanDirectPrefill() {
		return DraftModeDMPrefill
	}
	return DraftModeGroupPicker
}

func ValidateDraftText(text string) error {
	if strings.TrimSpace(text) == "" {
		return fmt.Errorf("%w: empty text", ErrInvalidDraft)
	}
	if len([]rune(text)) > MaxDraftChars {
		return fmt.Errorf("%w: exceeds %d chars", ErrInvalidDraft, MaxDraftChars)
	}
	return nil
}

// BuildDraftURL constructs a validated whatsapp://send URL for internal local launch via URLOpener.
// The returned URL must never leave wa-gateway on /v1/* or /admin/* HTTP responses.
func BuildDraftURL(auth AuthorizedChat, chat Chat, text string) (DraftTarget, error) {
	if auth.tier != TierDraftOnly {
		return DraftTarget{}, ErrDraftNotAllowed
	}
	if auth.chatJID != chat.JID {
		return DraftTarget{}, ErrChatNotInScope
	}
	if err := ValidateDraftText(text); err != nil {
		return DraftTarget{}, err
	}

	encodedText := percentEncodeRFC3986(text)
	if chat.CanDirectPrefill() {
		return DraftTarget{
			Mode: DraftModeDMPrefill,
			URL:  fmt.Sprintf("whatsapp://send?phone=%s&text=%s", chat.ResolvedPhoneDigits(), encodedText),
		}, nil
	}

	return DraftTarget{
		Mode: DraftModeGroupPicker,
		URL:  fmt.Sprintf("whatsapp://send?text=%s", encodedText),
	}, nil
}

// SafeMediaRelPath is a validated, traversal-free relative path inside WhatsApp's container.
type SafeMediaRelPath struct {
	clean string
}

func ValidateMediaRelPath(raw string) (SafeMediaRelPath, error) {
	if raw == "" || strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return SafeMediaRelPath{}, ErrInvalidMediaPath
	}
	if strings.HasPrefix(raw, "/") {
		return SafeMediaRelPath{}, ErrInvalidMediaPath
	}
	cleaned := path.Clean(raw)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return SafeMediaRelPath{}, ErrInvalidMediaPath
	}
	return SafeMediaRelPath{clean: cleaned}, nil
}

func (p SafeMediaRelPath) String() string { return p.clean }

var whatsappJIDDomains = []string{
	"@s.whatsapp.net",
	"@lid",
	"@g.us",
	"@c.us",
	"@broadcast",
	"@newsletter",
	"@status",
}

// IsHumanDisplayName reports whether raw is a usable human name rather than
// empty text, a WhatsApp JID, or a raw phone/LID number.
func IsHumanDisplayName(raw string) bool {
	cleaned := cleanDisplayCandidate(raw)
	if cleaned == "" {
		return false
	}
	if containsWhatsAppJID(cleaned) {
		return false
	}
	if looksLikePhoneOrNumericID(cleaned) {
		return false
	}
	return true
}

// SanitizeDisplayName returns a safe human display name and never leaks raw phone numbers
// or WhatsApp JIDs. When raw is empty, a JID, or looks like a raw phone/LID number,
// it substitutes "Member".
func SanitizeDisplayName(raw string) string {
	cleaned := cleanDisplayCandidate(raw)
	if !IsHumanDisplayName(cleaned) {
		return "Member"
	}
	return cleaned
}

// SanitizeChatName returns a safe chat display name for agent-facing responses,
// substituting "Chat" when the raw name is empty, a JID, or a raw phone number.
func SanitizeChatName(raw string) string {
	cleaned := cleanDisplayCandidate(raw)
	if !IsHumanDisplayName(cleaned) {
		return "Chat"
	}
	return cleaned
}

func cleanDisplayCandidate(raw string) string {
	// Strip invisible Unicode format/bidi control marks (e.g. U+202A, U+202C, U+200E).
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		b.WriteRune(r)
	}
	s := strings.TrimSpace(b.String())
	// WhatsApp sometimes prefixes unknown push names with "~" or "~ ".
	if strings.HasPrefix(s, "~") {
		s = strings.TrimSpace(strings.TrimPrefix(s, "~"))
	}
	return s
}

func containsWhatsAppJID(s string) bool {
	lower := strings.ToLower(s)
	for _, suffix := range whatsappJIDDomains {
		if strings.Contains(lower, suffix) {
			return true
		}
	}
	return false
}

var embeddedPhonePattern = regexp.MustCompile(`(?:\+\s*\d[\d\s\-().\x{00A0}]{6,}\d|\b\d{10,20}\b)`)

func looksLikePhoneOrNumericID(s string) bool {
	digits := 0
	letters := 0
	for _, r := range s {
		switch {
		case unicode.IsDigit(r):
			digits++
		case unicode.IsLetter(r):
			letters++
		}
	}
	if digits >= 7 && letters == 0 {
		return true
	}
	return embeddedPhonePattern.MatchString(s)
}

var (
	// Matches inline @<7..20 digits> mentions (optionally with @lid or @s.whatsapp.net suffix),
	// including sentence-final mentions before "." without matching domain names like "@1234567.com".
	atMentionPattern = regexp.MustCompile(`(^|[^\p{L}\p{N}_.%+-])@([0-9]{7,20})(?:@(?:lid|s\.whatsapp\.net))?(\.[^\p{L}\p{N}]|\.$|[^\p{L}\p{N}.]|$)`)
	// Matches bare JIDs like 111222333444@lid or 447700900123@s.whatsapp.net inside text.
	bareJIDPattern = regexp.MustCompile(`(?i)\b([0-9]{5,20})@(?:lid|s\.whatsapp\.net)\b`)
)

// ResolveMentions replaces inline @<digits> LID/phone mentions and bare WhatsApp JIDs in message text
// with sanitized display names from namesByLID. Unresolved or phone-only entries resolve to "Member"
// so raw LIDs, phone numbers, and JIDs never leak in message text.
func ResolveMentions(text string, namesByLID map[string]string) string {
	if text == "" {
		return ""
	}
	lookup := func(digits string) string {
		if namesByLID != nil {
			for _, key := range []string{digits, digits + "@lid", digits + "@s.whatsapp.net"} {
				if name, ok := namesByLID[key]; ok && IsHumanDisplayName(name) {
					return SanitizeDisplayName(name)
				}
			}
		}
		return "Member"
	}

	// Run repeatedly in case two adjacent mentions share a single separator character
	// (e.g. "@111222333444 @222333444555").
	out := text
	for {
		next := atMentionPattern.ReplaceAllStringFunc(out, func(match string) string {
			sub := atMentionPattern.FindStringSubmatch(match)
			if len(sub) < 4 {
				return match
			}
			prefix, digits, suffix := sub[1], sub[2], sub[3]
			return prefix + "@" + lookup(digits) + suffix
		})
		if next == out {
			break
		}
		out = next
	}

	out = bareJIDPattern.ReplaceAllStringFunc(out, func(match string) string {
		sub := bareJIDPattern.FindStringSubmatch(match)
		if len(sub) < 2 {
			return "Member"
		}
		return lookup(sub[1])
	})
	return out
}

func OnlyDigits(s string) string {
	var b strings.Builder
	for _, r := range s {
		if unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// percentEncodeRFC3986 encodes spaces as %20 (not +) and encodes !, ', (, ), * safely for macOS URL schemes.
func percentEncodeRFC3986(s string) string {
	escaped := url.QueryEscape(s)
	replacer := strings.NewReplacer(
		"+", "%20",
		"!", "%21",
		"'", "%27",
		"(", "%28",
		")", "%29",
		"*", "%2A",
	)
	return replacer.Replace(escaped)
}
