package transcribe

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"wa-gateway/internal/ports"
)

// FluidAudioTranscriber converts WhatsApp voice notes (.opus/.m4a) to 16 kHz mono WAV via ffmpeg
// and transcribes them locally on-device with fluidaudiocli (Parakeet v3 Core ML).
type FluidAudioTranscriber struct {
	ffmpegPath      string
	fluidAudioPath  string
	mu              sync.RWMutex
	cacheByFileHash map[string]string
}

func NewFluidAudio(ffmpegPath, fluidAudioPath string) *FluidAudioTranscriber {
	if ffmpegPath == "" {
		ffmpegPath = resolveBinary("ffmpeg")
	}
	if fluidAudioPath == "" {
		fluidAudioPath = resolveBinary("fluidaudiocli")
	}
	return &FluidAudioTranscriber{
		ffmpegPath:      ffmpegPath,
		fluidAudioPath:  fluidAudioPath,
		cacheByFileHash: map[string]string{},
	}
}

func resolveBinary(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	home, _ := os.UserHomeDir()
	user := os.Getenv("USER")
	candidates := []string{
		filepath.Join(home, ".local", "share", "mise", "shims", name),
		filepath.Join("/etc/profiles/per-user", user, "bin", name),
		filepath.Join("/opt/homebrew/bin", name),
		filepath.Join("/usr/local/bin", name),
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return name
}

func (t *FluidAudioTranscriber) Transcribe(ctx context.Context, audioPath string) (ports.Transcript, error) {
	hash, err := sha256File(audioPath)
	if err != nil {
		return ports.Transcript{}, fmt.Errorf("hash audio: %w", err)
	}
	t.mu.RLock()
	if cached, ok := t.cacheByFileHash[hash]; ok {
		t.mu.RUnlock()
		return ports.Transcript{Text: cached, Engine: "fluidaudiocli", Cached: true}, nil
	}
	t.mu.RUnlock()

	tmpDir, err := os.MkdirTemp("", "wa-gateway-asr-*")
	if err != nil {
		return ports.Transcript{}, err
	}
	_ = os.Chmod(tmpDir, 0o700)
	defer func() { _ = os.RemoveAll(tmpDir) }()

	wavPath := filepath.Join(tmpDir, "audio.wav")
	jsonPath := filepath.Join(tmpDir, "out.json")

	// 1. Convert to 16 kHz mono PCM WAV for FluidAudio.
	ffCmd := exec.CommandContext(ctx, t.ffmpegPath,
		"-y", "-hide_banner", "-loglevel", "error",
		"-i", audioPath,
		"-ac", "1", "-ar", "16000", "-f", "wav",
		wavPath,
	)
	if out, err := ffCmd.CombinedOutput(); err != nil {
		return ports.Transcript{}, fmt.Errorf("ffmpeg convert failed: %w: %s", err, strings.TrimSpace(string(out)))
	}

	// 2. Transcribe on-device with fluidaudiocli.
	asrCmd := exec.CommandContext(ctx, t.fluidAudioPath,
		"transcribe", wavPath,
		"--output-json", jsonPath,
	)
	if out, err := asrCmd.CombinedOutput(); err != nil {
		return ports.Transcript{}, fmt.Errorf("fluidaudiocli failed: %w: %s", err, strings.TrimSpace(string(out)))
	}

	raw, err := os.ReadFile(jsonPath)
	if err != nil {
		return ports.Transcript{}, fmt.Errorf("read transcript json: %w", err)
	}
	text, err := ParseFluidAudioJSON(raw)
	if err != nil {
		return ports.Transcript{}, err
	}

	t.mu.Lock()
	t.cacheByFileHash[hash] = text
	t.mu.Unlock()

	return ports.Transcript{Text: text, Engine: "fluidaudiocli", Cached: false}, nil
}

func ParseFluidAudioJSON(raw []byte) (string, error) {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return "", fmt.Errorf("parse fluidaudio json: %w", err)
	}
	if s, ok := obj["text"].(string); ok {
		return strings.TrimSpace(s), nil
	}
	if s, ok := obj["transcript"].(string); ok {
		return strings.TrimSpace(s), nil
	}
	if segs, ok := obj["segments"].([]any); ok {
		var parts []string
		for _, item := range segs {
			if m, ok := item.(map[string]any); ok {
				if txt, ok := m["text"].(string); ok && strings.TrimSpace(txt) != "" {
					parts = append(parts, strings.TrimSpace(txt))
				}
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, " "), nil
		}
	}
	return "", fmt.Errorf("fluidaudio json missing text field")
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
