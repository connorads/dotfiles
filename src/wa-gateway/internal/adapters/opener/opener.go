package opener

import (
	"context"
	"fmt"
	"os/exec"
	"strings"

	"wa-gateway/internal/domain"
)

const requiredPrefix = "whatsapp://send?"

// MacOSOpener launches strictly validated whatsapp://send? draft URLs via /usr/bin/open.
type MacOSOpener struct {
	openBinary string
}

func NewMacOS() *MacOSOpener {
	return &MacOSOpener{openBinary: "/usr/bin/open"}
}

func NewWithBinary(binary string) *MacOSOpener {
	return &MacOSOpener{openBinary: binary}
}

func ValidateWhatsAppURL(rawURL string) error {
	if !strings.HasPrefix(rawURL, requiredPrefix) {
		return fmt.Errorf("%w: must start with %s", domain.ErrInvalidDraftURL, requiredPrefix)
	}
	if len(rawURL) == len(requiredPrefix) {
		return fmt.Errorf("%w: empty query", domain.ErrInvalidDraftURL)
	}
	if strings.ContainsAny(rawURL, "\x00\r\n\t ") {
		return fmt.Errorf("%w: illegal whitespace or control character", domain.ErrInvalidDraftURL)
	}
	return nil
}

func (o *MacOSOpener) Open(ctx context.Context, rawURL string) error {
	if err := ValidateWhatsAppURL(rawURL); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, o.openBinary, rawURL)
	if err := cmd.Run(); err != nil {
		// Intentionally omit rawURL from error text so phone numbers and draft text are never logged.
		return fmt.Errorf("launch whatsapp draft url via %s: %w", o.openBinary, err)
	}
	return nil
}

// OpenApp launches WhatsApp Desktop using fixed literal arguments with zero caller input.
func (o *MacOSOpener) OpenApp(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, o.openBinary, "-a", "WhatsApp")
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("launch WhatsApp Desktop via %s: %w", o.openBinary, err)
	}
	return nil
}
