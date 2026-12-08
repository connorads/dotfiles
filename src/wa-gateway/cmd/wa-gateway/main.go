package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"wa-gateway/internal/adapters/desktopstatus"
	"wa-gateway/internal/adapters/opener"
	"wa-gateway/internal/adapters/presence"
	"wa-gateway/internal/adapters/sqlitedesktop"
	"wa-gateway/internal/adapters/transcribe"
	"wa-gateway/internal/gateway"
	"wa-gateway/internal/httpapi"
	"wa-gateway/internal/ports"
)

type alwaysAllowPresence struct{}

func (alwaysAllowPresence) Verify(context.Context, string) error { return nil }

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	addr := flag.String("addr", "127.0.0.1:47829", "loopback listen address (127.0.0.1:<port>)")
	container := flag.String("container", sqlitedesktop.DefaultContainerDir(), "WhatsApp Desktop shared container directory")
	stageDir := flag.String("stage-dir", "", "directory for scoped staged media copies (defaults to temp dir)")
	adminTokenFile := flag.String("admin-token-file", "", "if set, writes a fresh per-boot 0600 admin token required on /admin/* via X-WA-Admin-Token")
	grantsFile := flag.String("grants-file", "", "if set, persists grant hashes and metadata (mode 0600, never raw tokens) across restarts")
	fakePresence := flag.Bool("allow-fake-presence-for-test", false, "bypass Touch ID ONLY when running against a non-default synthetic container")
	flag.Parse()

	if err := ensureLoopback(*addr); err != nil {
		logger.Error("refusing non-loopback bind", "addr", *addr, "err", err)
		os.Exit(1)
	}

	var adminToken string
	if *adminTokenFile != "" {
		tok, err := writeAdminTokenFile(*adminTokenFile)
		if err != nil {
			logger.Error("write admin token file failed", "err", err)
			os.Exit(1)
		}
		adminToken = tok
	}

	var verifier ports.PresenceVerifier = presence.LocalAuth{}
	if *fakePresence {
		if err := ensureFakePresenceSafe(*container); err != nil {
			logger.Error("refusing fake presence flag", "err", err)
			os.Exit(1)
		}
		logger.Warn("Touch ID bypassed for synthetic test container", "container", filepath.Clean(*container))
		verifier = alwaysAllowPresence{}
	}

	staging := *stageDir
	var cleanupStaging bool
	if staging == "" {
		var err error
		staging, err = os.MkdirTemp("", "wa-gateway-stage-*")
		if err != nil {
			logger.Error("create stage dir failed", "err", err)
			os.Exit(1)
		}
		_ = os.Chmod(staging, 0o700)
		cleanupStaging = true
	}

	svc := gateway.New(
		sqlitedesktop.New(*container),
		verifier,
		transcribe.NewFluidAudio("", ""),
		opener.NewMacOS(),
		ports.SystemClock{},
		staging,
	)
	svc.SetDesktopStatusChecker(desktopstatus.NewMacOS())
	if *grantsFile != "" {
		svc.SetGrantsFile(*grantsFile)
		if err := svc.LoadGrants(); err != nil {
			logger.Error("load persisted grants failed", "path", *grantsFile, "err", err)
			os.Exit(1)
		}
	}
	if !*fakePresence {
		svc.SetPresenceCooldown(10 * time.Second)
	}

	srv := &http.Server{
		Addr:              *addr,
		Handler:           httpapi.NewHandlerWithOptions(svc, httpapi.Options{Logger: logger, AdminToken: adminToken}),
		ReadHeaderTimeout: 5 * time.Second,
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		logger.Error("listen failed", "addr", *addr, "err", err)
		os.Exit(1)
	}
	logger.Info("wa-gateway listening", "addr", ln.Addr().String(), "version", httpapi.Version, "backend", httpapi.BackendName)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		logger.Error("serve failed", "err", err)
		os.Exit(1)
	}
	if cleanupStaging {
		_ = os.RemoveAll(staging)
	}
}

func ensureLoopback(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if ip == nil {
		if host == "localhost" {
			return nil
		}
		return fmt.Errorf("host %q is not a loopback IP", host)
	}
	if !ip.IsLoopback() {
		return fmt.Errorf("IP %s is not loopback", ip)
	}
	return nil
}

func ensureFakePresenceSafe(container string) error {
	clean := filepath.Clean(container)
	candidates := []string{clean}
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		candidates = append(candidates, filepath.Clean(resolved))
	}
	for _, p := range candidates {
		if strings.Contains(strings.ToLower(p), "group.net.whatsapp.whatsapp") {
			return fmt.Errorf("cannot enable --allow-fake-presence-for-test on WhatsApp container path")
		}
	}
	return nil
}

func writeAdminTokenFile(path string) (string, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	token := "wa_adm_" + hex.EncodeToString(buf)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(token+"\n"), 0o600); err != nil {
		return "", err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return token, nil
}
