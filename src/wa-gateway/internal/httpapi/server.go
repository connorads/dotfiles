package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"wa-gateway/internal/domain"
	"wa-gateway/internal/gateway"
	"wa-gateway/internal/ports"
)

const (
	Version             = "0.2.0"
	BackendName         = "sqlite-desktop"
	AdminTokenHeader    = "X-WA-Admin-Token"
	StaleDesktopWarning = "WhatsApp Desktop is not running on this Mac; messages may not include recent activity."
)

type Options struct {
	Logger     *slog.Logger
	AdminToken string
}

func NewHandler(svc *gateway.Service, logger *slog.Logger) http.Handler {
	return NewHandlerWithOptions(svc, Options{Logger: logger})
}

func NewHandlerWithOptions(svc *gateway.Service, opts Options) http.Handler {
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	mux := http.NewServeMux()

	handleErr := func(w http.ResponseWriter, r *http.Request, route string, err error) {
		writeDomainError(w, r, logger, route, err)
	}

	// Health
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                     true,
			"version":                Version,
			"backend":                BackendName,
			"whatsappDesktopRunning": svc.IsWhatsAppDesktopRunning(r.Context()),
		})
	})

	// Human Admin Plane (/admin/* - called ONLY by BB UI/server, NEVER exposed as an agent tool)
	mux.HandleFunc("POST /admin/open-app", func(w http.ResponseWriter, r *http.Request) {
		if err := svc.AdminOpenApp(r.Context()); err != nil {
			handleErr(w, r, "POST /admin/open-app", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"opened": true})
	})

	mux.HandleFunc("GET /admin/chats", func(w http.ResponseWriter, r *http.Request) {
		chats, err := svc.AdminListChats(r.Context())
		if err != nil {
			handleErr(w, r, "GET /admin/chats", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"chats": chats})
	})

	mux.HandleFunc("GET /admin/grants", func(w http.ResponseWriter, r *http.Request) {
		grants := svc.AdminListGrants(r.Context())
		writeJSON(w, http.StatusOK, map[string]any{"grants": grants})
	})

	mux.HandleFunc("POST /admin/grants", func(w http.ResponseWriter, r *http.Request) {
		var req gateway.MintGrantRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
			return
		}
		minted, err := svc.AdminMintGrant(r.Context(), req)
		if err != nil {
			handleErr(w, r, "POST /admin/grants", err)
			return
		}
		writeJSON(w, http.StatusCreated, minted)
	})

	mux.HandleFunc("DELETE /admin/grants/{grantId}", func(w http.ResponseWriter, r *http.Request) {
		if err := svc.AdminRevokeGrant(r.Context(), r.PathValue("grantId")); err != nil {
			handleErr(w, r, "DELETE /admin/grants/{grantId}", err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})

	mux.HandleFunc("GET /admin/grants/{grantId}/drafts", func(w http.ResponseWriter, r *http.Request) {
		drafts, err := svc.AdminListDrafts(r.Context(), r.PathValue("grantId"))
		if err != nil {
			handleErr(w, r, "GET /admin/grants/{grantId}/drafts", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"drafts": drafts})
	})

	mux.HandleFunc("PUT /admin/grants/{grantId}/drafts/{draftId}", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Text     string `json:"text"`
			Revision int    `json:"revision"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
			return
		}
		draft, err := svc.AdminUpdateDraft(
			r.Context(),
			r.PathValue("grantId"),
			r.PathValue("draftId"),
			body.Text,
			body.Revision,
		)
		if err != nil {
			handleErr(w, r, "PUT /admin/grants/{grantId}/drafts/{draftId}", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"draft": draft})
	})

	mux.HandleFunc("POST /admin/grants/{grantId}/drafts/{draftId}/open", func(w http.ResponseWriter, r *http.Request) {
		opened, err := svc.AdminOpenDraft(r.Context(), r.PathValue("grantId"), r.PathValue("draftId"))
		if err != nil {
			handleErr(w, r, "POST /admin/grants/{grantId}/drafts/{draftId}/open", err)
			return
		}
		writeJSON(w, http.StatusOK, opened)
	})

	// Agent Data Plane (/v1/* - requires Authorization: Bearer wa_cap_...)
	mux.HandleFunc("GET /v1/chats", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		chats, err := svc.AgentListChats(r.Context(), token)
		if err != nil {
			handleErr(w, r, "GET /v1/chats", err)
			return
		}
		writeJSON(w, http.StatusOK, withFreshness(r.Context(), svc, map[string]any{"chats": chats}))
	})

	mux.HandleFunc("GET /v1/chats/{handle}/messages", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		includeSystem := parseBoolParam(r.URL.Query().Get("includeSystem"))
		after, err := parseAfterParam(r.URL.Query().Get("after"))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		msgs, err := svc.AgentReadMessages(r.Context(), token, r.PathValue("handle"), ports.MessageQuery{
			Limit:         limit,
			After:         after,
			IncludeSystem: includeSystem,
		})
		if err != nil {
			handleErr(w, r, "GET /v1/chats/{handle}/messages", err)
			return
		}
		writeJSON(w, http.StatusOK, withFreshness(r.Context(), svc, map[string]any{"messages": msgs}))
	})

	mux.HandleFunc("GET /v1/search", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		includeSystem := parseBoolParam(r.URL.Query().Get("includeSystem"))
		msgs, err := svc.AgentSearchMessages(r.Context(), token, r.URL.Query().Get("q"), ports.MessageQuery{
			Limit:         limit,
			IncludeSystem: includeSystem,
		})
		if err != nil {
			handleErr(w, r, "GET /v1/search", err)
			return
		}
		writeJSON(w, http.StatusOK, withFreshness(r.Context(), svc, map[string]any{"messages": msgs}))
	})

	mux.HandleFunc("GET /v1/chats/{handle}/messages/{msgId}/media", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		staged, err := svc.AgentStageMedia(r.Context(), token, r.PathValue("handle"), r.PathValue("msgId"))
		if err != nil {
			handleErr(w, r, "GET /v1/chats/{handle}/messages/{msgId}/media", err)
			return
		}
		writeJSON(w, http.StatusOK, staged)
	})

	mux.HandleFunc("POST /v1/chats/{handle}/messages/{msgId}/transcribe", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		tr, err := svc.AgentTranscribeAudio(r.Context(), token, r.PathValue("handle"), r.PathValue("msgId"))
		if err != nil {
			handleErr(w, r, "POST /v1/chats/{handle}/messages/{msgId}/transcribe", err)
			return
		}
		writeJSON(w, http.StatusOK, tr)
	})

	mux.HandleFunc("GET /v1/chats/{handle}/draft", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		draft, err := svc.AgentGetDraft(r.Context(), token, r.PathValue("handle"))
		if err != nil {
			handleErr(w, r, "GET /v1/chats/{handle}/draft", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"draft": draft})
	})

	mux.HandleFunc("POST /v1/chats/{handle}/draft", func(w http.ResponseWriter, r *http.Request) {
		token := bearerToken(r)
		var body struct {
			Text     string `json:"text"`
			Revision int    `json:"revision"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
			return
		}
		draft, err := svc.AgentUpsertDraft(r.Context(), token, r.PathValue("handle"), body.Text, body.Revision)
		if err != nil {
			handleErr(w, r, "POST /v1/chats/{handle}/draft", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"draft": draft})
	})

	return withSecurityMiddleware(mux, opts.AdminToken)
}

// withSecurityMiddleware blocks browser CSRF (any Origin header), DNS rebinding (non-loopback Host),
// and unauthorised local callers on /admin/* when a per-boot 0600 AdminToken is configured.
func withSecurityMiddleware(next http.Handler, adminToken string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin requests forbidden"})
			return
		}
		if !isLoopbackHostHeader(r.Host) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "non-loopback host forbidden"})
			return
		}
		if adminToken != "" && strings.HasPrefix(r.URL.Path, "/admin/") {
			supplied := strings.TrimSpace(r.Header.Get(AdminTokenHeader))
			if subtle.ConstantTimeCompare([]byte(supplied), []byte(adminToken)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing or invalid admin token"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func isLoopbackHostHeader(hostHeader string) bool {
	if hostHeader == "" {
		return true
	}
	host := hostHeader
	if h, _, err := net.SplitHostPort(hostHeader); err == nil {
		host = h
	}
	host = strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func bearerToken(r *http.Request) string {
	h := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(h, "Bearer ") {
		return ""
	}
	return strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
}

func parseBoolParam(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func parseAfterParam(raw string) (time.Time, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, nil
	}
	t, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return time.Time{}, errors.New("invalid after timestamp: expected RFC3339")
	}
	return t.UTC(), nil
}

func withFreshness(ctx context.Context, svc *gateway.Service, payload map[string]any) map[string]any {
	running := svc.IsWhatsAppDesktopRunning(ctx)
	payload["whatsappDesktopRunning"] = running
	if !running {
		payload["staleWarning"] = StaleDesktopWarning
	}
	return payload
}

func writeDomainError(w http.ResponseWriter, r *http.Request, logger *slog.Logger, route string, err error) {
	var conflict *gateway.RevisionConflictError
	if errors.As(err, &conflict) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "revision conflict",
			"draft": conflict.Current,
		})
		return
	}

	switch {
	case errors.Is(err, domain.ErrGrantNotFound), errors.Is(err, domain.ErrGrantExpired):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid or expired grant"})
	case errors.Is(err, domain.ErrChatNotInScope):
		// Byte-identical body for every unscoped or unknown handle (zero existence oracle).
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "chat not in grant scope"})
	case errors.Is(err, domain.ErrPresenceDenied):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "human presence verification denied"})
	case errors.Is(err, domain.ErrDraftNotAllowed):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "grant tier does not permit drafting"})
	case errors.Is(err, domain.ErrMediaNotAllowed):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "grant does not permit media access"})
	case errors.Is(err, gateway.ErrAdminGrantNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "grant not found"})
	case errors.Is(err, domain.ErrDraftNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "draft not found"})
	case errors.Is(err, domain.ErrMediaNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "media not found"})
	case errors.Is(err, domain.ErrDatalessStub):
		writeJSON(w, http.StatusConflict, map[string]string{"error": "media not downloaded locally in WhatsApp Desktop"})
	case errors.Is(err, domain.ErrInvalidChatJID),
		errors.Is(err, domain.ErrInvalidTier),
		errors.Is(err, domain.ErrInvalidTTL),
		errors.Is(err, domain.ErrInvalidDraft),
		errors.Is(err, domain.ErrInvalidDraftURL),
		errors.Is(err, domain.ErrInvalidMediaPath),
		errors.Is(err, domain.ErrNotAudioMedia):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	default:
		logger.Error("internal gateway error",
			"method", r.Method,
			"route", route,
			"status", http.StatusInternalServerError,
			"err", redactErrorForLog(err.Error()),
		)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal gateway error"})
	}
}

var (
	logURLPattern   = regexp.MustCompile(`whatsapp://\S+`)
	logJIDPattern   = regexp.MustCompile(`(?i)[0-9a-z._-]+@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)`)
	logDigitPattern = regexp.MustCompile(`\b\d{7,20}\b`)
)

func redactErrorForLog(msg string) string {
	msg = logURLPattern.ReplaceAllString(msg, "whatsapp://[redacted]")
	msg = logJIDPattern.ReplaceAllString(msg, "[redacted-jid]")
	msg = logDigitPattern.ReplaceAllString(msg, "[redacted-num]")
	return msg
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}
