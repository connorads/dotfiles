import { useEffect, useRef, useState } from 'react';
import { useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract, SearchHit, VaultSummary } from '../../contracts.ts';
import { getTypeStyle } from './colors.ts';
import {
  openFileViaActiveSurface,
  setQuickSwitcherOpen,
  updateVaultUi,
  useObsidianStore,
} from './store.ts';

export function QuickSwitcherOverlay() {
  const store = useObsidianStore();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();

  const [vaults, setVaults] = useState<VaultSummary[]>([]);
  const [selectedVault, setSelectedVault] = useState<VaultSummary | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const open = store.quickSwitcherOpen;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIdx(0);
    let active = true;
    void rpc
      .call('listVaults', {})
      .then((res) => {
        if (!active) return;
        setVaults(res.vaults);
        const preferred =
          res.vaults.find((v) => v.vaultRoot === store.activeNote?.vaultRoot) ??
          res.vaults.find((v) => v.vaultRoot === store.vaultUi.selectedVaultRoot) ??
          res.vaults[0] ??
          null;
        setSelectedVault(preferred);
      })
      .catch(() => {});
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [open, rpc, store.activeNote?.vaultRoot, store.vaultUi.selectedVaultRoot]);

  useEffect(() => {
    if (!open || !selectedVault) return;
    let active = true;
    void rpc
      .call('searchVault', {
        vaultRoot: selectedVault.vaultRoot,
        query,
        limit: 25,
      })
      .then((res) => {
        if (!active) return;
        setHits(res.hits);
        setSelectedIdx(0);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, selectedVault, query, rpc]);

  if (!open) return null;

  function openHit(hit: SearchHit) {
    if (!selectedVault) return;
    setQuickSwitcherOpen(false);
    const target = {
      kind: 'host' as const,
      hostId: selectedVault.hostId,
      path: hit.absolutePath,
    };
    const opened =
      openFileViaActiveSurface(target) ||
      navigate.experimental_openFilePreview({ target, location: null });
    if (!opened) {
      updateVaultUi({
        selectedVaultRoot: selectedVault.vaultRoot,
        focusedNodeId: hit.relPath,
      });
      navigate.toPluginPanel('vault');
    }
  }

  return (
    <div
      className="obs-qs-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Obsidian Quick Switcher"
      onClick={() => setQuickSwitcherOpen(false)}
    >
      <div className="obs-qs-modal" onClick={(e) => e.stopPropagation()}>
        <div className="obs-qs-header">
          <input
            ref={inputRef}
            type="text"
            className="obs-qs-input"
            placeholder={
              selectedVault
                ? `Jump to note in ${selectedVault.vaultName}…`
                : 'No Obsidian vaults found…'
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setQuickSwitcherOpen(false);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(hits.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && hits[selectedIdx]) {
                e.preventDefault();
                openHit(hits[selectedIdx]!);
              }
            }}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="obs-qs-clear"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              Clear
            </button>
          )}
          {vaults.length > 1 && selectedVault ? (
            <select
              className="obs-select obs-qs-vault"
              value={selectedVault.vaultRoot}
              onChange={(e) => {
                const next = vaults.find((v) => v.vaultRoot === e.target.value) ?? null;
                setSelectedVault(next);
              }}
            >
              {vaults.map((v) => (
                <option key={v.vaultRoot} value={v.vaultRoot}>
                  {v.vaultName}
                </option>
              ))}
            </select>
          ) : (
            selectedVault && <span className="obs-qs-vault-badge">{selectedVault.vaultName}</span>
          )}
        </div>

        <ul className="obs-qs-list">
          {hits.length === 0 ? (
            <li className="obs-qs-empty">No matching notes.</li>
          ) : (
            hits.map((hit, idx) => {
              const st = hit.noteType ? getTypeStyle(hit.noteType) : null;
              const qLower = query.trim().toLowerCase();
              const matchedTags = qLower
                ? hit.tags.filter((t) => t.toLowerCase().includes(qLower)).slice(0, 3)
                : [];
              return (
                <li key={hit.relPath}>
                  <button
                    type="button"
                    className={idx === selectedIdx ? 'obs-qs-item obs-qs-item-active' : 'obs-qs-item'}
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => openHit(hit)}
                  >
                    <span className="obs-qs-item-top">
                      <span className="obs-qs-item-title">{hit.title}</span>
                      {st && (
                        <span
                          className="obs-type-pill obs-type-pill-sm"
                          style={{ color: st.color, background: st.softBg }}
                        >
                          {st.label}
                        </span>
                      )}
                      {matchedTags.map((t) => (
                        <span key={t} className="obs-qs-tag-match">
                          #{t}
                        </span>
                      ))}
                    </span>
                    <span className="obs-qs-item-path">{hit.relPath}</span>
                  </button>
                </li>
              );
            })
          )}
        </ul>

        <div className="obs-qs-footer">
          <div className="obs-qs-footer-hints">
            <span>↑↓ navigate</span>
            <span>↵ open</span>
            <span>esc close</span>
          </div>
          {selectedVault && (
            <span className="obs-qs-footer-count">
              {hits.length >= 25
                ? `Top 25 of ${selectedVault.noteCount.toLocaleString()}`
                : `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
