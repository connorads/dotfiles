package gateway

import (
	"cmp"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"wa-gateway/internal/domain"
)

const grantsFileVersion = 1

type persistedGrantsFile struct {
	Version int              `json:"version"`
	Grants  []persistedGrant `json:"grants"`
}

type persistedBinding struct {
	Handle      domain.ChatHandle `json:"handle"`
	PrimaryJID  domain.ChatJID    `json:"primaryJid"`
	AllJIDs     []domain.ChatJID  `json:"allJids"`
	Name        string            `json:"name"`
	Kind        domain.ChatKind   `json:"kind"`
	PhoneDigits string            `json:"phoneDigits,omitempty"`
}

type persistedGrant struct {
	GrantID    string             `json:"grantId"`
	TokenHash  string             `json:"tokenHash"`
	SenderSalt string             `json:"senderSalt"`
	Label      string             `json:"label"`
	Tier       domain.GrantTier   `json:"tier"`
	AllowMedia bool               `json:"allowMedia"`
	WindowDays int                `json:"windowDays"`
	CreatedAt  time.Time          `json:"createdAt"`
	ExpiresAt  *time.Time         `json:"expiresAt"`
	Bindings   []persistedBinding `json:"bindings"`
}

// SetGrantsFile configures an optional 0600 JSON file for persisting grant hashes and metadata
// across restarts. Raw wa_cap_ capability tokens are never written to disk.
func (s *Service) SetGrantsFile(path string) {
	s.mu.Lock()
	s.grantsFile = path
	s.mu.Unlock()
}

// LoadGrants reloads non-expired persisted grants from the configured grants file.
// Missing files are ignored cleanly so first boot starts with an empty store.
func (s *Service) LoadGrants() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.grantsFile == "" {
		return nil
	}
	raw, err := os.ReadFile(s.grantsFile)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read grants file: %w", err)
	}

	var file persistedGrantsFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return fmt.Errorf("decode grants file: %w", err)
	}

	now := s.clock.Now()
	loadedByHash := make(map[string]*grantRecord, len(file.Grants))
	loadedByID := make(map[string]string, len(file.Grants))

	for _, pg := range file.Grants {
		var expiresAt time.Time
		if pg.ExpiresAt != nil {
			expiresAt = pg.ExpiresAt.UTC()
		}
		if !expiresAt.IsZero() && !now.Before(expiresAt) {
			continue
		}
		if pg.GrantID == "" || pg.TokenHash == "" {
			return fmt.Errorf("decode grants file: grant missing grantId or tokenHash")
		}
		tier, err := domain.ParseGrantTier(string(pg.Tier))
		if err != nil {
			return fmt.Errorf("decode grants file grant %s: %w", pg.GrantID, err)
		}
		salt, err := base64.StdEncoding.DecodeString(pg.SenderSalt)
		if err != nil {
			return fmt.Errorf("decode grants file grant %s senderSalt: %w", pg.GrantID, err)
		}

		bindings := make([]chatBinding, 0, len(pg.Bindings))
		byHandle := make(map[domain.ChatHandle]chatBinding, len(pg.Bindings))
		handleByJID := make(map[domain.ChatJID]domain.ChatHandle, len(pg.Bindings)*2)
		allowedJIDs := make([]domain.ChatJID, 0, len(pg.Bindings)*2)

		for _, pb := range pg.Bindings {
			allJIDs := pb.AllJIDs
			if len(allJIDs) == 0 && !pb.PrimaryJID.IsZero() {
				allJIDs = []domain.ChatJID{pb.PrimaryJID}
			}
			b := chatBinding{
				handle:      pb.Handle,
				primaryJID:  pb.PrimaryJID,
				allJIDs:     slices.Clone(allJIDs),
				name:        pb.Name,
				kind:        pb.Kind,
				phoneDigits: pb.PhoneDigits,
			}
			bindings = append(bindings, b)
			byHandle[b.handle] = b
			for _, j := range b.allJIDs {
				if _, exists := handleByJID[j]; exists {
					continue
				}
				handleByJID[j] = b.handle
				allowedJIDs = append(allowedJIDs, j)
			}
		}

		rec := &grantRecord{
			grant: domain.Grant{
				ID:          pg.GrantID,
				TokenHash:   pg.TokenHash,
				SenderSalt:  salt,
				Label:       pg.Label,
				AllowedJIDs: allowedJIDs,
				Tier:        tier,
				AllowMedia:  pg.AllowMedia,
				WindowDays:  pg.WindowDays,
				CreatedAt:   pg.CreatedAt.UTC(),
				ExpiresAt:   expiresAt,
			},
			bindings:      bindings,
			byHandle:      byHandle,
			handleByJID:   handleByJID,
			draftByHandle: map[domain.ChatHandle]*DraftView{},
			draftByID:     map[domain.DraftID]*DraftView{},
		}
		loadedByHash[pg.TokenHash] = rec
		loadedByID[pg.GrantID] = pg.TokenHash
	}

	s.grantsByHash = loadedByHash
	s.hashByGrantID = loadedByID
	return nil
}

func (s *Service) persistGrantsLocked() error {
	if s.grantsFile == "" {
		return nil
	}
	now := s.clock.Now()
	grants := make([]persistedGrant, 0, len(s.grantsByHash))
	for _, rec := range s.grantsByHash {
		if !rec.grant.ExpiresAt.IsZero() && !now.Before(rec.grant.ExpiresAt) {
			continue
		}
		var exp *time.Time
		if !rec.grant.ExpiresAt.IsZero() {
			t := rec.grant.ExpiresAt.UTC()
			exp = &t
		}
		bindings := make([]persistedBinding, 0, len(rec.bindings))
		for _, b := range rec.bindings {
			bindings = append(bindings, persistedBinding{
				Handle:      b.handle,
				PrimaryJID:  b.primaryJID,
				AllJIDs:     slices.Clone(b.allJIDs),
				Name:        b.name,
				Kind:        b.kind,
				PhoneDigits: b.phoneDigits,
			})
		}
		grants = append(grants, persistedGrant{
			GrantID:    rec.grant.ID,
			TokenHash:  rec.grant.TokenHash,
			SenderSalt: base64.StdEncoding.EncodeToString(rec.grant.SenderSalt),
			Label:      rec.grant.Label,
			Tier:       rec.grant.Tier,
			AllowMedia: rec.grant.AllowMedia,
			WindowDays: rec.grant.WindowDays,
			CreatedAt:  rec.grant.CreatedAt.UTC(),
			ExpiresAt:  exp,
			Bindings:   bindings,
		})
	}
	slices.SortFunc(grants, func(a, b persistedGrant) int {
		if c := a.CreatedAt.Compare(b.CreatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.GrantID, b.GrantID)
	})

	payload, err := json.MarshalIndent(persistedGrantsFile{
		Version: grantsFileVersion,
		Grants:  grants,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode grants file: %w", err)
	}
	payload = append(payload, '\n')

	return writeFileAtomic0600(s.grantsFile, payload)
}

func writeFileAtomic0600(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create grants dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".grants-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp grants file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		cleanup()
		return fmt.Errorf("chmod temp grants file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return fmt.Errorf("write temp grants file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("sync temp grants file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp grants file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("rename grants file: %w", err)
	}
	return nil
}
