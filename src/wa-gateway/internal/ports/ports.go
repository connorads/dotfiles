package ports

import (
	"context"
	"time"

	"wa-gateway/internal/domain"
)

type MessageQuery struct {
	Limit         int
	Before        time.Time
	After         time.Time
	IncludeSystem bool
}

type MediaDescriptor struct {
	MessageID  string
	ChatJID    domain.ChatJID
	Kind       string // image, audio, video, document
	SourcePath string // absolute path inside container; never returned directly to agents
	SizeBytes  int64
}

type Transcript struct {
	Text   string `json:"text"`
	Engine string `json:"engine"`
	Cached bool   `json:"cached"`
}

// ChatArchive is the driven port for WhatsApp archive backends.
//
// v1 implementation: sqlitedesktop.Archive (reads macOS WhatsApp Desktop SQLite
// WAL snapshots and local media with zero WhatsApp network protocol traffic).
// v2 implementation: a future Beeper Desktop adapter can implement this exact
// interface without changing domain rules, grant scoping, or HTTP contracts.
//
// Every agent-plane read method requires domain.AuthorizedChat proofs minted
// exclusively by domain.AuthorizeChat or domain.AuthorizeAllChats.
type ChatArchive interface {
	// Human admin-only operations (never exposed on the agent data plane).
	ListAllChats(ctx context.Context) ([]domain.Chat, error)
	// ResolveAliases returns, for each requested ChatJID, all known alias JIDs
	// (including the requested JID itself, e.g. PN JID <-> LID JID).
	ResolveAliases(ctx context.Context, jids []domain.ChatJID) (map[domain.ChatJID][]domain.ChatJID, error)

	// Strictly scoped agent-plane operations requiring AuthorizedChat proofs.
	ListScopedChats(ctx context.Context, allowed []domain.AuthorizedChat) ([]domain.Chat, error)
	ReadScopedMessages(ctx context.Context, chatProofs []domain.AuthorizedChat, q MessageQuery) ([]domain.Message, error)
	SearchScopedMessages(ctx context.Context, allowed []domain.AuthorizedChat, query string, q MessageQuery) ([]domain.Message, error)
	ResolveScopedMedia(ctx context.Context, chatProofs []domain.AuthorizedChat, messageID string) (MediaDescriptor, error)
}

// PresenceVerifier confirms physical human presence (macOS Touch ID / password)
// before minting access grants.
type PresenceVerifier interface {
	Verify(ctx context.Context, reason string) error
}

// AudioTranscriber converts a local voice note into text on-device.
type AudioTranscriber interface {
	Transcribe(ctx context.Context, audioPath string) (Transcript, error)
}

// URLOpener launches validated whatsapp:// draft URLs or WhatsApp Desktop locally on the host.
// Real macOS adapter invokes /usr/bin/open; tests inject a fake that records invocations.
type URLOpener interface {
	Open(ctx context.Context, rawURL string) error
	OpenApp(ctx context.Context) error
}

// DesktopStatusChecker reports whether WhatsApp Desktop is running locally on the host.
type DesktopStatusChecker interface {
	IsRunning(ctx context.Context) bool
}

type Clock interface {
	Now() time.Time
}

type SystemClock struct{}

func (SystemClock) Now() time.Time { return time.Now().UTC() }
