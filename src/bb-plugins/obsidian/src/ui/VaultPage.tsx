import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { GraphEdge, GraphNode, rpcContract, SearchHit, VaultSummary } from '../../contracts.ts';
import { getTypeStyle } from './colors.ts';
import { useGraphControls } from './graphControls.ts';
import { GraphZoomButtons } from './GraphZoomButtons.tsx';
import {
  boxesOverlap,
  computeFitTransform,
  seedInitialPositions,
  stepForceLayout,
  type PhysicsNode,
  type RectBox,
} from './graphPhysics.ts';
import { arrowPan, clampZoom } from './graphView.ts';
import {
  openFileViaActiveSurface,
  registerSurfaceFileOpener,
  setQuickSwitcherOpen,
  updateVaultUi,
  useObsidianStore,
} from './store.ts';

interface CanvasNode extends GraphNode, PhysicsNode {
  displayLabel: string;
  color: string;
}

interface Camera {
  camX: number;
  camY: number;
  scale: number;
}

interface GraphPayload {
  vaultRoot: string;
  vaultName: string;
  hostId: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  totalNotes: number;
  totalLinked: number;
  truncated: boolean;
  typeCounts: Record<string, number>;
  topTags: Array<{ tag: string; count: number }>;
}

function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return true;
  return document.documentElement.classList.contains('dark');
}

function originBadgeForPath(relPath: string | null): string | null {
  if (!relPath) return null;
  if (relPath.startsWith('_dreaming/')) return 'dream';
  if (relPath.startsWith('inbox/')) return 'inbox';
  return null;
}

function trimLabel(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const clean = lastSpace > maxLen * 0.55 ? cut.slice(0, lastSpace) : cut;
  return `${clean.trimEnd()}…`;
}

function buildDisambiguatedLabels(nodes: GraphNode[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    const key = n.label.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  for (const n of nodes) {
    const key = n.label.trim().toLowerCase();
    if ((counts.get(key) ?? 0) > 1 && n.relPath) {
      const folder = n.relPath.includes('/') ? n.relPath.split('/')[0]! : '';
      const suffix = folder === '_dreaming' ? 'dream' : folder;
      out.set(n.id, suffix ? `${n.label} (${suffix})` : n.label);
    } else {
      out.set(n.id, n.label);
    }
  }
  return out;
}

export function VaultSidebar() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const store = useObsidianStore();
  const { vaultUi } = store;

  const [vaults, setVaults] = useState<VaultSummary[]>([]);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [totalIndexed, setTotalIndexed] = useState<number>(0);
  const [topTags, setTopTags] = useState<Array<{ tag: string; count: number }>>([]);
  const [showAllTags, setShowAllTags] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    void rpc
      .call('listVaults', {})
      .then((res) => {
        if (!active) return;
        setVaults(res.vaults);
        setLoading(false);
        if (!vaultUi.selectedVaultRoot && res.vaults[0]) {
          updateVaultUi({ selectedVaultRoot: res.vaults[0].vaultRoot });
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [rpc, vaultUi.selectedVaultRoot]);

  const activeVault =
    vaults.find((v) => v.vaultRoot === vaultUi.selectedVaultRoot) ?? vaults[0] ?? null;

  useEffect(() => {
    if (!activeVault) return;
    let active = true;
    const timer = setTimeout(() => {
      void rpc
        .call('searchVault', {
          vaultRoot: activeVault.vaultRoot,
          query: vaultUi.searchQuery,
          noteType: vaultUi.selectedType,
          tag: vaultUi.selectedTag,
          limit: 80,
        })
        .then((res) => {
          if (!active) return;
          setHits(res.hits);
          setTotalIndexed(res.totalIndexed);
        })
        .catch(() => {});
    }, 90);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [rpc, activeVault, vaultUi.searchQuery, vaultUi.selectedType, vaultUi.selectedTag]);

  useEffect(() => {
    if (!activeVault) return;
    let active = true;
    void rpc
      .call('getVaultGraph', {
        vaultRoot: activeVault.vaultRoot,
        mode: 'notes',
        maxNodes: 200,
      })
      .then((res) => {
        if (active) setTopTags(res.topTags.slice(0, 16));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [rpc, activeVault]);

  const isFiltered = Boolean(vaultUi.searchQuery.trim() || vaultUi.selectedTag || vaultUi.selectedType);
  const visibleTags = showAllTags ? topTags : topTags.slice(0, 8);
  const activeNoteOutsideHits = useMemo(() => {
    const active = store.activeNote;
    if (!active || !activeVault || active.vaultRoot !== activeVault.vaultRoot) return null;
    if (isFiltered) return null;
    if (hits.some((h) => h.relPath === active.relPath)) return null;
    return active;
  }, [store.activeNote, activeVault, isFiltered, hits]);

  return (
    <div className="obs-sidebar">
      <div className="obs-sidebar-section">
        <div className="obs-sidebar-label-row">
          <label className="obs-sidebar-label" htmlFor="obs-vault-select">
            Vault
          </label>
          {activeVault && (
            <button
              type="button"
              className="obs-link-subtle obs-quick-jump-btn"
              title="Open Quick Switcher (Option+O)"
              onClick={() => setQuickSwitcherOpen(true)}
            >
              Quick open · Alt+O
            </button>
          )}
        </div>
        {loading ? (
          <div className="obs-muted">Scanning vaults…</div>
        ) : vaults.length === 0 ? (
          <div className="obs-muted">
            No `.obsidian` vaults found yet. Open a note in a vault or add its path in Settings →
            Obsidian.
          </div>
        ) : (
          <select
            id="obs-vault-select"
            className="obs-select"
            value={activeVault?.vaultRoot ?? ''}
            onChange={(event) =>
              updateVaultUi({
                selectedVaultRoot: event.target.value,
                selectedTag: null,
                selectedType: null,
                focusedNodeId: null,
              })
            }
          >
            {vaults.map((v) => (
              <option key={v.vaultRoot} value={v.vaultRoot}>
                {v.vaultName} ({v.noteCount.toLocaleString()} notes)
              </option>
            ))}
          </select>
        )}
      </div>

      {activeVault && (
        <>
          <div className="obs-sidebar-section">
            <div className="obs-search-row">
              <input
                type="text"
                className="obs-search-input"
                placeholder="Filter notes, aliases, tags…"
                value={vaultUi.searchQuery}
                onChange={(event) => updateVaultUi({ searchQuery: event.target.value })}
              />
              {vaultUi.searchQuery && (
                <button
                  type="button"
                  className="obs-search-clear"
                  aria-label="Clear filter"
                  onClick={() => updateVaultUi({ searchQuery: '' })}
                >
                  ×
                </button>
              )}
            </div>
          </div>

          {topTags.length > 0 && (
            <div className="obs-sidebar-section">
              <div className="obs-sidebar-label-row">
                <span className="obs-sidebar-label">Top tags</span>
                {topTags.length > 8 && (
                  <button
                    type="button"
                    className="obs-link-subtle"
                    onClick={() => setShowAllTags((v) => !v)}
                  >
                    {showAllTags ? 'Less' : `+${topTags.length - 8} more`}
                  </button>
                )}
              </div>
              <div className="obs-sidebar-tags">
                {visibleTags.map((t) => {
                  const active = vaultUi.selectedTag === t.tag;
                  return (
                    <button
                      key={t.tag}
                      type="button"
                      className={active ? 'obs-tag obs-tag-active' : 'obs-tag'}
                      onClick={() => updateVaultUi({ selectedTag: active ? null : t.tag })}
                    >
                      #{t.tag}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="obs-sidebar-list-wrap">
            <div className="obs-sidebar-label">
              {isFiltered
                ? `Matches (${hits.length}${hits.length >= 80 ? '+' : ''})`
                : `Notes · top ${hits.length} of ${(totalIndexed || activeVault.noteCount).toLocaleString()}`}
            </div>
            <ul className="obs-sidebar-list">
              {activeNoteOutsideHits && (
                <li key={`active-${activeNoteOutsideHits.relPath}`} className="obs-sidebar-pinned">
                  <button
                    type="button"
                    className={
                      vaultUi.focusedNodeId === activeNoteOutsideHits.relPath
                        ? 'obs-sidebar-note obs-sidebar-note-active'
                        : 'obs-sidebar-note'
                    }
                    onClick={() => {
                      updateVaultUi({ focusedNodeId: activeNoteOutsideHits.relPath });
                      const target = {
                        kind: 'host' as const,
                        hostId: activeVault.hostId,
                        path: activeNoteOutsideHits.absolutePath,
                      };
                      if (!openFileViaActiveSurface(target)) {
                        navigate.experimental_openFilePreview({ target, location: null });
                      }
                    }}
                  >
                    <span className="obs-legend-dot" style={{ background: 'var(--obs-accent)' }} />
                    <span className="obs-sidebar-note-text">
                      <span className="obs-sidebar-note-head">
                        <span className="obs-sidebar-note-title">
                          {activeNoteOutsideHits.title}
                        </span>
                        <span className="obs-origin-pill obs-origin-pill-open">open</span>
                      </span>
                      <span className="obs-sidebar-note-path">{activeNoteOutsideHits.relPath}</span>
                    </span>
                  </button>
                </li>
              )}
              {hits.map((hit) => {
                const st = hit.noteType ? getTypeStyle(hit.noteType) : null;
                const focused = vaultUi.focusedNodeId === hit.relPath;
                const origin = originBadgeForPath(hit.relPath);
                return (
                  <li key={hit.relPath}>
                    <button
                      type="button"
                      className={focused ? 'obs-sidebar-note obs-sidebar-note-active' : 'obs-sidebar-note'}
                      onClick={() => {
                        updateVaultUi({ focusedNodeId: hit.relPath });
                        const target = {
                          kind: 'host' as const,
                          hostId: activeVault.hostId,
                          path: hit.absolutePath,
                        };
                        if (!openFileViaActiveSurface(target)) {
                          navigate.experimental_openFilePreview({ target, location: null });
                        }
                      }}
                    >
                      <span
                        className="obs-legend-dot"
                        style={{ background: st ? st.color : '#6366f1' }}
                      />
                      <span className="obs-sidebar-note-text">
                        <span className="obs-sidebar-note-head">
                          <span className="obs-sidebar-note-title">{hit.title}</span>
                          {origin && <span className="obs-origin-pill">{origin}</span>}
                        </span>
                        <span className="obs-sidebar-note-path">{hit.relPath}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

export function VaultPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const store = useObsidianStore();
  const { vaultUi } = store;

  const [vaults, setVaults] = useState<VaultSummary[]>([]);
  const [graph, setGraph] = useState<GraphPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hoveredNode, setHoveredNode] = useState<GraphNode | null>(null);
  const [zoomPct, setZoomPct] = useState(100);
  const [canvasWidth, setCanvasWidth] = useState(800);
  const [legendExpanded, setLegendExpanded] = useState(false);
  // Keep unfiltered type counts for the active scope so selecting a type does not hide sibling pills
  const [scopeTypeCounts, setScopeTypeCounts] = useState<Record<string, number>>({});

  useEffect(
    () =>
      registerSurfaceFileOpener((target) =>
        navigate.experimental_openFilePreview({ target, location: null }),
      ),
    [navigate],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const simRef = useRef<{
    nodes: CanvasNode[];
    byId: Map<string, CanvasNode>;
    edges: Array<[CanvasNode, CanvasNode]>;
    adjacency: Map<string, Set<string>>;
    alpha: number;
    camX: number;
    camY: number;
    scale: number;
    targetCam: Camera | null;
    userMovedCamera: boolean;
    hoveredId: string | null;
    focusedId: string | null;
    dragNode: CanvasNode | null;
    panStart: { x: number; y: number; camX: number; camY: number } | null;
    moved: boolean;
    rafId: number | null;
  }>({
    nodes: [],
    byId: new Map(),
    edges: [],
    adjacency: new Map(),
    alpha: 0,
    camX: 0,
    camY: 0,
    scale: 1,
    targetCam: null,
    userMovedCamera: false,
    hoveredId: null,
    focusedId: null,
    dragNode: null,
    panStart: null,
    moved: false,
    rafId: null,
  });

  const computeFocusCamera = useCallback(
    (targetNode: CanvasNode, width: number, height: number) => {
      const sim = simRef.current;
      const nbrIds = sim.adjacency.get(targetNode.id);
      const cluster: PhysicsNode[] = [targetNode];
      if (nbrIds) {
        for (const id of nbrIds) {
          const n = sim.byId.get(id);
          if (n) cluster.push(n);
        }
      }
      if (cluster.length >= 2 && width > 0 && height > 0) {
        const fit = computeFitTransform(cluster, width, height, Math.min(84, width * 0.16));
        return {
          camX: fit.camX,
          camY: fit.camY,
          scale: Math.max(0.62, Math.min(1.35, fit.scale)),
        };
      }
      return {
        camX: -targetNode.x,
        camY: -targetNode.y,
        scale: Math.max(sim.scale, 0.95),
      };
    },
    [],
  );

  useEffect(() => {
    const sim = simRef.current;
    sim.focusedId = vaultUi.focusedNodeId;
    if (vaultUi.focusedNodeId) {
      const targetNode = sim.byId.get(vaultUi.focusedNodeId);
      const rect = containerRef.current?.getBoundingClientRect();
      if (targetNode) {
        sim.targetCam = computeFocusCamera(targetNode, rect?.width ?? 0, rect?.height ?? 0);
      }
    }
  }, [vaultUi.focusedNodeId, computeFocusCamera]);

  useEffect(() => {
    let active = true;
    void rpc
      .call('listVaults', {})
      .then((res) => {
        if (!active) return;
        setVaults(res.vaults);
        if (!vaultUi.selectedVaultRoot && res.vaults[0]) {
          updateVaultUi({ selectedVaultRoot: res.vaults[0].vaultRoot });
        } else if (res.vaults.length === 0) {
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [rpc, vaultUi.selectedVaultRoot]);

  const activeVaultRoot = vaultUi.selectedVaultRoot ?? vaults[0]?.vaultRoot ?? null;

  useEffect(() => {
    if (!activeVaultRoot) return;
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    void rpc
      .call('getVaultGraph', {
        vaultRoot: activeVaultRoot,
        mode: vaultUi.mode,
        ...(vaultUi.selectedType ? { types: [vaultUi.selectedType] } : {}),
        tag: vaultUi.selectedTag,
        ...(vaultUi.searchQuery ? { query: vaultUi.searchQuery } : {}),
        maxNodes: 1500,
      })
      .then((res) => {
        if (!active) return;
        setGraph(res);
        if (!vaultUi.selectedType) {
          const counts: Record<string, number> = {};
          for (const n of res.nodes) {
            const k = n.noteType ?? 'untyped';
            counts[k] = (counts[k] ?? 0) + 1;
          }
          setScopeTypeCounts(counts);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [rpc, activeVaultRoot, vaultUi.mode, vaultUi.selectedType, vaultUi.selectedTag, vaultUi.searchQuery]);

  /** Forgets any camera move, and gives the camera that shows the whole graph if there is one to show. */
  const releaseCamera = useCallback((): Camera | null => {
    const sim = simRef.current;
    sim.userMovedCamera = false;
    sim.targetCam = null;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0 || sim.nodes.length === 0) return null;
    return computeFitTransform(sim.nodes, rect.width, rect.height, 64);
  }, []);

  const fitView = useCallback(() => {
    simRef.current.targetCam = releaseCamera();
  }, [releaseCamera]);

  const jumpTo = useCallback((camera: Camera) => {
    Object.assign(simRef.current, camera, { targetCam: null });
    setZoomPct(Math.round(camera.scale * 100));
  }, []);

  const zoomBy = useCallback((factor: number) => {
    const sim = simRef.current;
    const nextScale = clampZoom(sim.scale * factor);
    sim.userMovedCamera = true;
    sim.targetCam = { camX: sim.camX, camY: sim.camY, scale: nextScale };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? container.getBoundingClientRect().width;
      if (width > 0) setCanvasWidth(Math.round(width));
      const sim = simRef.current;
      if (!sim.userMovedCamera && sim.nodes.length > 0) {
        if (sim.focusedId) {
          const focusNode = sim.byId.get(sim.focusedId);
          const rect = container.getBoundingClientRect();
          if (focusNode && rect.width > 0 && rect.height > 0) {
            jumpTo(computeFocusCamera(focusNode, rect.width, rect.height));
            return;
          }
        }
        const fit = releaseCamera();
        if (fit) jumpTo(fit);
      }
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [releaseCamera, jumpTo, computeFocusCamera]);

  useEffect(() => {
    const sim = simRef.current;
    if (sim.rafId !== null) {
      cancelAnimationFrame(sim.rafId);
      sim.rafId = null;
    }

    if (!graph) {
      sim.nodes = [];
      sim.byId = new Map();
      sim.edges = [];
      sim.adjacency = new Map();
      return;
    }

    const disambiguated = buildDisambiguatedLabels(graph.nodes);
    const canvasNodes: CanvasNode[] = graph.nodes.map((node) => {
      const st = getTypeStyle(node.noteType);
      return {
        ...node,
        displayLabel: disambiguated.get(node.id) ?? node.label,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        r: Math.max(3.4, Math.min(11.5, 3 + Math.sqrt(node.degree) * 1.15)),
        color: st.color,
      };
    });

    seedInitialPositions(canvasNodes);

    const byId = new Map(canvasNodes.map((n) => [n.id, n]));
    const edgePairs: Array<[CanvasNode, CanvasNode]> = [];
    const adjacency = new Map<string, Set<string>>();

    for (const edge of graph.edges) {
      const a = byId.get(edge.source);
      const b = byId.get(edge.target);
      if (!a || !b) continue;
      edgePairs.push([a, b]);
      let setA = adjacency.get(a.id);
      if (!setA) adjacency.set(a.id, (setA = new Set()));
      setA.add(b.id);
      let setB = adjacency.get(b.id);
      if (!setB) adjacency.set(b.id, (setB = new Set()));
      setB.add(a.id);
    }

    const warmTicks = canvasNodes.length > 700 ? 55 : 95;
    for (let t = 0; t < warmTicks; t += 1) {
      stepForceLayout(canvasNodes, edgePairs, 1 - (t / warmTicks) * 0.72, { recenter: true });
    }

    sim.nodes = canvasNodes;
    sim.byId = byId;
    sim.edges = edgePairs;
    sim.adjacency = adjacency;
    sim.alpha = 0.22;
    const fit = releaseCamera();
    if (fit) jumpTo(fit);

    // If a focused node is already set and exists in this graph, smoothly frame its neighbourhood
    if (sim.focusedId) {
      const focusNode = byId.get(sim.focusedId);
      if (focusNode) {
        const rect = containerRef.current?.getBoundingClientRect();
        sim.targetCam = computeFocusCamera(focusNode, rect?.width ?? 0, rect?.height ?? 0);
      }
    }

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let lastScale = sim.scale;
    let lastZoomReport = Math.round(sim.scale * 100);
    const nodesByDegree = [...canvasNodes].sort(
      (a, b) => b.degree - a.degree || a.displayLabel.localeCompare(b.displayLabel),
    );

    const draw = () => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      if (sim.alpha > 0.004 || sim.dragNode) {
        stepForceLayout(sim.nodes, sim.edges, Math.max(0.05, sim.alpha), {
          dragNode: sim.dragNode,
          recenter: !sim.dragNode && !sim.userMovedCamera,
        });
        if (!sim.dragNode) sim.alpha *= 0.94;
      }

      if (sim.targetCam) {
        const ease = reducedMotion?.matches ? 1 : 0.2;
        sim.camX += (sim.targetCam.camX - sim.camX) * ease;
        sim.camY += (sim.targetCam.camY - sim.camY) * ease;
        sim.scale += (sim.targetCam.scale - sim.scale) * ease;
        if (
          Math.abs(sim.targetCam.camX - sim.camX) < 0.4 &&
          Math.abs(sim.targetCam.camY - sim.camY) < 0.4 &&
          Math.abs(sim.targetCam.scale - sim.scale) < 0.003
        ) {
          sim.camX = sim.targetCam.camX;
          sim.camY = sim.targetCam.camY;
          sim.scale = sim.targetCam.scale;
          sim.targetCam = null;
        }
      }

      // Every report renders the page, so a moving zoom reports in steps and the exact figure follows once it stops.
      const curZoom = Math.round(sim.scale * 100);
      const isStill = sim.scale === lastScale;
      lastScale = sim.scale;
      if (curZoom !== lastZoomReport && (isStill || Math.abs(curZoom - lastZoomReport) >= 3)) {
        lastZoomReport = curZoom;
        setZoomPct(curZoom);
      }

      const dark = isDarkTheme();
      const edgeBaseColor = dark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(51, 65, 85, 0.34)';
      const edgeDimColor = dark ? 'rgba(148, 163, 184, 0.055)' : 'rgba(71, 85, 105, 0.08)';
      const labelPrimaryColor = dark ? '#f8fafc' : '#0f172a';
      const labelSecondaryColor = dark ? '#cbd5e1' : '#334155';
      const labelBgColor = dark ? 'rgba(17, 17, 21, 0.88)' : 'rgba(255, 255, 255, 0.94)';
      const labelBorderColor = dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.16)';
      const ringColor = dark ? '#ffffff' : '#0f172a';

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, rect.width, rect.height);

      // Subtle atmospheric radial backdrop
      const bgGlow = ctx.createRadialGradient(
        rect.width * 0.5,
        rect.height * 0.5,
        20,
        rect.width * 0.5,
        rect.height * 0.5,
        Math.max(rect.width, rect.height) * 0.55,
      );
      bgGlow.addColorStop(0, dark ? 'rgba(139, 92, 246, 0.065)' : 'rgba(124, 58, 237, 0.04)');
      bgGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = bgGlow;
      ctx.fillRect(0, 0, rect.width, rect.height);

      const halfW = rect.width * 0.5;
      const halfH = rect.height * 0.5;
      const worldToScreenX = (wx: number) => (wx + sim.camX) * sim.scale + halfW;
      const worldToScreenY = (wy: number) => (wy + sim.camY) * sim.scale + halfH;

      const activeId = sim.hoveredId ?? sim.focusedId;
      const activeNode = activeId ? (sim.byId.get(activeId) ?? null) : null;
      const activeNeighbors = activeId ? (sim.adjacency.get(activeId) ?? null) : null;
      const hasSpotlight = Boolean(activeNode);

      // 1. Edges
      ctx.lineWidth = hasSpotlight ? 0.75 : 0.85;
      ctx.strokeStyle = hasSpotlight ? edgeDimColor : edgeBaseColor;
      ctx.beginPath();
      for (const [a, b] of sim.edges) {
        if (hasSpotlight && (a.id === activeId || b.id === activeId)) continue;
        ctx.moveTo(worldToScreenX(a.x), worldToScreenY(a.y));
        ctx.lineTo(worldToScreenX(b.x), worldToScreenY(b.y));
      }
      ctx.stroke();

      if (hasSpotlight && activeNode) {
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = activeNode.color;
        ctx.globalAlpha = dark ? 0.78 : 0.68;
        ctx.beginPath();
        for (const [a, b] of sim.edges) {
          if (a.id !== activeId && b.id !== activeId) continue;
          ctx.moveTo(worldToScreenX(a.x), worldToScreenY(a.y));
          ctx.lineTo(worldToScreenX(b.x), worldToScreenY(b.y));
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // 2. Nodes + radial glow
      for (const n of sim.nodes) {
        const sx = worldToScreenX(n.x);
        const sy = worldToScreenY(n.y);
        if (sx < -30 || sx > rect.width + 30 || sy < -30 || sy > rect.height + 30) continue;

        const isActive = n.id === activeId;
        const isNeighbor = !hasSpotlight || isActive || Boolean(activeNeighbors?.has(n.id));
        const sr = Math.max(2.4, Math.min(14, n.r * Math.pow(sim.scale, 0.55)));

        if ((isActive || (isNeighbor && n.degree >= 12)) && sr >= 3.5) {
          const glowR = isActive ? sr * 3.4 : sr * 2.2;
          const grad = ctx.createRadialGradient(sx, sy, sr * 0.3, sx, sy, glowR);
          grad.addColorStop(0, n.color);
          grad.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.globalAlpha = isActive ? (dark ? 0.42 : 0.28) : (dark ? 0.16 : 0.12);
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(sx, sy, glowR, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.globalAlpha = isNeighbor ? 0.96 : (dark ? 0.12 : 0.16);
        ctx.fillStyle = n.color;
        ctx.beginPath();
        ctx.arc(sx, sy, isActive ? sr + 2 : sr, 0, Math.PI * 2);
        ctx.fill();

        if (!dark && isNeighbor) {
          ctx.lineWidth = 0.75;
          ctx.strokeStyle = 'rgba(15, 23, 42, 0.18)';
          ctx.stroke();
        }

        if (isActive) {
          ctx.globalAlpha = 1;
          ctx.lineWidth = 2;
          ctx.strokeStyle = ringColor;
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      // 3. Collision-avoided 4-direction screen-space labels with anchor stems
      // When spotlighting an active node, show ONLY activeNode + its direct neighbours
      // so background hubs never cut across active edges.
      const fontSize = 11.5;
      ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const orderedCandidates: Array<{ node: CanvasNode; priority: number }> = [];
      const seen = new Set<string>();
      if (hasSpotlight && activeNode) {
        orderedCandidates.push({ node: activeNode, priority: 3 });
        seen.add(activeNode.id);
        if (activeNeighbors) {
          const nbrs = [...activeNeighbors]
            .map((id) => sim.byId.get(id))
            .filter((n): n is CanvasNode => Boolean(n))
            .sort((a, b) => b.degree - a.degree);
          for (const n of nbrs) {
            if (!seen.has(n.id)) {
              orderedCandidates.push({ node: n, priority: 2 });
              seen.add(n.id);
            }
          }
        }
      } else {
        for (const n of nodesByDegree) {
          if (sim.scale < 0.78 && n.degree < 8 && nodesByDegree.length > 60) continue;
          orderedCandidates.push({ node: n, priority: 1 });
        }
      }

      const maxLabels = hasSpotlight
        ? 28
        : sim.scale > 1.35
          ? 36
          : sim.scale > 0.85
            ? 18
            : 10;
      const labelPad = hasSpotlight ? 5 : sim.scale < 0.85 ? 16 : 10;

      // Reserve bottom strip (floating legend + zoom controls) so labels never collide with controls
      const bottomMargin = 54;
      const reservedZones: RectBox[] = [
        { x1: 0, y1: rect.height - bottomMargin, x2: rect.width, y2: rect.height },
      ];

      // Build circle obstacle list for visible spotlight nodes (or top hubs in overview) so pills never sit on dots
      const nodeObstacles: Array<{ id: string; box: RectBox }> = [];
      const obstacleSource = hasSpotlight
        ? orderedCandidates.map((c) => c.node)
        : nodesByDegree.slice(0, 24);
      for (const n of obstacleSource) {
        const nx = worldToScreenX(n.x);
        const ny = worldToScreenY(n.y);
        const nr = Math.max(3, Math.min(14, n.r * Math.pow(sim.scale, 0.55))) + 3;
        nodeObstacles.push({
          id: n.id,
          box: { x1: nx - nr, y1: ny - nr, x2: nx + nr, y2: ny + nr },
        });
      }

      const refX = hasSpotlight && activeNode ? worldToScreenX(activeNode.x) : halfW;
      const refY = hasSpotlight && activeNode ? worldToScreenY(activeNode.y) : halfH;

      interface PlacedLabel {
        node: CanvasNode;
        priority: number;
        text: string;
        nodeX: number;
        nodeY: number;
        nodeR: number;
        textX: number;
        textY: number;
        stemX: number;
        stemY: number;
        w: number;
        h: number;
        box: RectBox;
      }

      const chosenLabels: PlacedLabel[] = [];

      for (const { node, priority } of orderedCandidates) {
        if (chosenLabels.length >= maxLabels) break;
        const sx = worldToScreenX(node.x);
        const sy = worldToScreenY(node.y);
        if (sx < 6 || sx > rect.width - 6 || sy < 6 || sy > rect.height - bottomMargin) continue;

        const sr = Math.max(2.6, Math.min(14, node.r * Math.pow(sim.scale, 0.55)));
        const maxLen = priority >= 2 ? 26 : 22;
        const text = trimLabel(node.displayLabel, maxLen);
        const textW = ctx.measureText(text).width;
        const padX = 6.5;
        const boxW = textW + padX * 2;
        const boxH = 19;
        const gap = 7;

        const mkBelow = () => {
          const cy = sy + sr + gap + boxH * 0.5;
          return {
            textX: sx,
            textY: cy,
            stemX: sx,
            stemY: cy - boxH * 0.5,
            box: { x1: sx - boxW * 0.5, y1: cy - boxH * 0.5, x2: sx + boxW * 0.5, y2: cy + boxH * 0.5 },
          };
        };
        const mkAbove = () => {
          const cy = sy - sr - gap - boxH * 0.5;
          return {
            textX: sx,
            textY: cy,
            stemX: sx,
            stemY: cy + boxH * 0.5,
            box: { x1: sx - boxW * 0.5, y1: cy - boxH * 0.5, x2: sx + boxW * 0.5, y2: cy + boxH * 0.5 },
          };
        };
        const mkRight = () => {
          const cx = sx + sr + gap + boxW * 0.5;
          return {
            textX: cx,
            textY: sy,
            stemX: cx - boxW * 0.5,
            stemY: sy,
            box: { x1: cx - boxW * 0.5, y1: sy - boxH * 0.5, x2: cx + boxW * 0.5, y2: sy + boxH * 0.5 },
          };
        };
        const mkLeft = () => {
          const cx = sx - sr - gap - boxW * 0.5;
          return {
            textX: cx,
            textY: sy,
            stemX: cx + boxW * 0.5,
            stemY: sy,
            box: { x1: cx - boxW * 0.5, y1: sy - boxH * 0.5, x2: cx + boxW * 0.5, y2: sy + boxH * 0.5 },
          };
        };

        const dx = sx - refX;
        const dy = sy - refY;
        const attempts =
          priority === 3
            ? [mkBelow(), mkAbove(), mkRight(), mkLeft()]
            : Math.abs(dx) > Math.abs(dy) * 1.15
              ? dx >= 0
                ? [mkRight(), mkBelow(), mkAbove(), mkLeft()]
                : [mkLeft(), mkBelow(), mkAbove(), mkRight()]
              : dy < 0
                ? [mkAbove(), dx >= 0 ? mkRight() : mkLeft(), mkBelow(), dx >= 0 ? mkLeft() : mkRight()]
                : [mkBelow(), dx >= 0 ? mkRight() : mkLeft(), mkAbove(), dx >= 0 ? mkLeft() : mkRight()];

        for (const opt of attempts) {
          const { box } = opt;
          if (
            box.x1 < 8 ||
            box.x2 > rect.width - 8 ||
            box.y1 < 8 ||
            box.y2 > rect.height - bottomMargin
          ) {
            continue;
          }

          let collides = false;
          for (const z of reservedZones) {
            if (boxesOverlap(box, z, 2)) {
              collides = true;
              break;
            }
          }
          if (collides) continue;

          for (const obs of nodeObstacles) {
            if (obs.id === node.id) continue;
            if (boxesOverlap(box, obs.box, 2)) {
              collides = true;
              break;
            }
          }
          if (collides) continue;

          for (const placed of chosenLabels) {
            if (boxesOverlap(box, placed.box, labelPad)) {
              collides = true;
              break;
            }
          }
          if (!collides) {
            chosenLabels.push({
              node,
              priority,
              text,
              nodeX: sx,
              nodeY: sy,
              nodeR: sr,
              textX: opt.textX,
              textY: opt.textY,
              stemX: opt.stemX,
              stemY: opt.stemY,
              w: boxW,
              h: boxH,
              box,
            });
            break;
          }
        }
      }

      for (const item of chosenLabels) {
        const isPrimary = item.priority >= 2;

        // Crisp 1px anchor stem linking node dot to its label pill
        const dx = item.stemX - item.nodeX;
        const dy = item.stemY - item.nodeY;
        const dist = Math.hypot(dx, dy) || 1;
        const startX = item.nodeX + (dx / dist) * (item.nodeR + 1.5);
        const startY = item.nodeY + (dy / dist) * (item.nodeR + 1.5);
        ctx.strokeStyle = item.priority === 3 ? item.node.color : (dark ? 'rgba(203, 213, 225, 0.35)' : 'rgba(51, 65, 85, 0.35)');
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(startX, startY);
        ctx.lineTo(item.stemX, item.stemY);
        ctx.stroke();

        ctx.fillStyle = labelBgColor;
        ctx.beginPath();
        ctx.roundRect(item.box.x1, item.box.y1, item.w, item.h, 4.5);
        ctx.fill();

        ctx.strokeStyle = item.priority === 3 ? item.node.color : labelBorderColor;
        ctx.lineWidth = item.priority === 3 ? 1.25 : 0.85;
        ctx.stroke();

        ctx.fillStyle = isPrimary ? labelPrimaryColor : labelSecondaryColor;
        ctx.fillText(item.text, item.textX, item.textY + 0.5);
      }

      ctx.restore();
      sim.rafId = requestAnimationFrame(draw);
    };

    sim.rafId = requestAnimationFrame(draw);
    return () => {
      if (sim.rafId !== null) {
        cancelAnimationFrame(sim.rafId);
        sim.rafId = null;
      }
    };
  }, [graph]);

  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    const sim = simRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - rect.width * 0.5) / sim.scale - sim.camX,
      y: (clientY - rect.top - rect.height * 0.5) / sim.scale - sim.camY,
    };
  }, []);

  const hitTest = useCallback((worldX: number, worldY: number): CanvasNode | null => {
    const sim = simRef.current;
    const pad = 7 / sim.scale;
    let best: CanvasNode | null = null;
    let bestDistSq = Infinity;
    for (const n of sim.nodes) {
      const dx = n.x - worldX;
      const dy = n.y - worldY;
      const d2 = dx * dx + dy * dy;
      const hitR = n.r + pad;
      if (d2 <= hitR * hitR && d2 < bestDistSq) {
        best = n;
        bestDistSq = d2;
      }
    }
    return best;
  }, []);

  const hasDrawing = graph !== null && graph.nodes.length > 0;
  useGraphControls(canvasRef, containerRef, {
    enabled: hasDrawing,
    onZoom: (factor, client) => {
      const sim = simRef.current;
      sim.targetCam = null;
      sim.userMovedCamera = true;
      const before = screenToWorld(client.x, client.y);
      sim.scale = clampZoom(sim.scale * factor);
      const after = screenToWorld(client.x, client.y);
      sim.camX += after.x - before.x;
      sim.camY += after.y - before.y;
    },
    onPanKey: (key) => {
      const delta = canvasRef.current && arrowPan(key, canvasRef.current.getBoundingClientRect());
      if (!delta) return false;
      const sim = simRef.current;
      const from = sim.targetCam ?? sim;
      sim.userMovedCamera = true;
      sim.targetCam = {
        camX: from.camX + delta.x / from.scale,
        camY: from.camY + delta.y / from.scale,
        scale: from.scale,
      };
      return true;
    },
    onEscape: (focused) => {
      if (simRef.current.userMovedCamera) {
        fitView();
        return true;
      }
      if (!focused || !vaultUi.focusedNodeId) return false;
      updateVaultUi({ focusedNodeId: null });
      return true;
    },
  });

  const activeScopeTypes = useMemo(() => {
    return Object.entries(scopeTypeCounts)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [scopeTypeCounts]);

  const focusedNeighborCount = useMemo(() => {
    if (!graph || !vaultUi.focusedNodeId) return null;
    if (!graph.nodes.some((n) => n.id === vaultUi.focusedNodeId)) return null;
    const nbrs = new Set<string>();
    for (const e of graph.edges) {
      if (e.source === vaultUi.focusedNodeId) nbrs.add(e.target);
      else if (e.target === vaultUi.focusedNodeId) nbrs.add(e.source);
    }
    return nbrs.size;
  }, [graph, vaultUi.focusedNodeId]);

  const isCompactCanvas = canvasWidth < 540;
  const scopeName = vaultUi.mode === 'notes' ? 'Core' : vaultUi.mode === 'linked' ? 'Linked' : 'All';
  const hasActiveFilter = Boolean(vaultUi.selectedType || vaultUi.selectedTag || vaultUi.searchQuery);

  return (
    <div className="obs-vault-page">
      {/* Sleek Single-Line Scope & Status Bar */}
      <div className="obs-vault-bar">
        <div className="obs-vault-bar-left">
          <div className="obs-seg-group" role="group" aria-label="Graph scope">
            {(['notes', 'linked', 'all'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={vaultUi.mode === m ? 'obs-seg-btn obs-seg-active' : 'obs-seg-btn'}
                onClick={() => updateVaultUi({ mode: m, selectedType: null })}
              >
                {m === 'notes' ? 'Core' : m === 'linked' ? 'Linked' : 'All'}
              </button>
            ))}
          </div>

          {vaultUi.selectedTag && (
            <button
              type="button"
              className="obs-tag obs-tag-active"
              onClick={() => updateVaultUi({ selectedTag: null })}
              title="Clear tag filter"
            >
              #{vaultUi.selectedTag} ×
            </button>
          )}

          {hasActiveFilter && (
            <button
              type="button"
              className="obs-mini-btn"
              onClick={() => updateVaultUi({ selectedType: null, selectedTag: null, searchQuery: '' })}
            >
              Reset
            </button>
          )}

          {vaultUi.focusedNodeId && (
            <button
              type="button"
              className="obs-mini-btn obs-unfocus-btn"
              title="Return to full graph view"
              onClick={() => {
                updateVaultUi({ focusedNodeId: null });
                fitView();
              }}
            >
              Clear focus
            </button>
          )}
        </div>

        <div className="obs-vault-bar-right">
          {graph && (
            <span
              className="obs-count-pill"
              title={`${graph.nodes.length.toLocaleString()} notes and ${graph.edges.length.toLocaleString()} links in ${scopeName} (${graph.totalNotes.toLocaleString()} total in vault)`}
            >
              {focusedNeighborCount !== null
                ? isCompactCanvas
                  ? `${focusedNeighborCount} in ${scopeName}`
                  : `${focusedNeighborCount} linked in ${scopeName} · ${graph.nodes.length.toLocaleString()} total`
                : isCompactCanvas
                  ? `${graph.nodes.length.toLocaleString()} notes`
                  : `${graph.nodes.length.toLocaleString()} notes · ${graph.edges.length.toLocaleString()} links`}
            </span>
          )}
        </div>
      </div>

      <div ref={containerRef} className="obs-vault-canvas-wrap">
        {loading && <div className="obs-vault-empty">Indexing vault graph…</div>}
        {!loading && errorMsg && (
          <div className="obs-vault-empty">Failed to load vault graph: {errorMsg}</div>
        )}
        {!loading && !errorMsg && !hasDrawing && (
          <div className="obs-vault-empty">
            {activeVaultRoot
              ? 'No notes match the current filter.'
              : 'Open a note in an Obsidian vault or configure a vault path in Settings → Obsidian.'}
          </div>
        )}

        <canvas
          ref={canvasRef}
          className="obs-vault-canvas"
          tabIndex={0}
          role="group"
          aria-label="Vault graph. Scroll to zoom, Shift+Arrow to pan, double-click or Escape to reset."
          onDoubleClick={(event) => {
            const at = screenToWorld(event.clientX, event.clientY);
            if (!hitTest(at.x, at.y)) fitView();
          }}
          onPointerDown={(event) => {
            const sim = simRef.current;
            const pt = screenToWorld(event.clientX, event.clientY);
            const hit = hitTest(pt.x, pt.y);
            sim.moved = false;
            sim.targetCam = null;
            if (hit) {
              sim.dragNode = hit;
              sim.alpha = Math.max(sim.alpha, 0.16);
            } else {
              sim.panStart = {
                x: event.clientX,
                y: event.clientY,
                camX: sim.camX,
                camY: sim.camY,
              };
            }
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const sim = simRef.current;
            const pt = screenToWorld(event.clientX, event.clientY);
            if (sim.dragNode) {
              sim.dragNode.x = pt.x;
              sim.dragNode.y = pt.y;
              sim.moved = true;
              return;
            }
            if (sim.panStart) {
              const dx = event.clientX - sim.panStart.x;
              const dy = event.clientY - sim.panStart.y;
              if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
                sim.moved = true;
                sim.userMovedCamera = true;
              }
              sim.camX = sim.panStart.camX + dx / sim.scale;
              sim.camY = sim.panStart.camY + dy / sim.scale;
              return;
            }
            const hit = hitTest(pt.x, pt.y);
            sim.hoveredId = hit?.id ?? null;
            setHoveredNode((prev) => (prev?.id === hit?.id ? prev : hit));
          }}
          onPointerUp={(event) => {
            const sim = simRef.current;
            const clickedNode = !sim.moved ? sim.dragNode : null;
            const clickedBackground = !sim.moved && !sim.dragNode;
            sim.dragNode = null;
            sim.panStart = null;
            event.currentTarget.releasePointerCapture?.(event.pointerId);

            if (clickedBackground && vaultUi.focusedNodeId) {
              updateVaultUi({ focusedNodeId: null });
              return;
            }

            if (clickedNode && graph && clickedNode.absolutePath && clickedNode.relPath) {
              updateVaultUi({ focusedNodeId: clickedNode.relPath });
              navigate.experimental_openFilePreview({
                target: {
                  kind: 'host',
                  hostId: graph.hostId,
                  path: clickedNode.absolutePath,
                },
                location: null,
              });
            }
          }}
          onPointerLeave={() => {
            const sim = simRef.current;
            if (!sim.dragNode && !sim.panStart) {
              sim.hoveredId = null;
              setHoveredNode(null);
            }
          }}
        />

        {/* Bottom-left interactive type legend OR hover HUD (collapses cleanly on narrow canvases) */}
        {hoveredNode ? (
          <div className="obs-vault-hud">
            <span
              className="obs-legend-dot"
              style={{ background: getTypeStyle(hoveredNode.noteType).color }}
            />
            <strong>{hoveredNode.label}</strong>
            <span className="obs-vault-hud-path">{hoveredNode.relPath}</span>
            <span className="obs-count-pill">{hoveredNode.degree} links</span>
          </div>
        ) : (
          activeScopeTypes.length > 0 &&
          (isCompactCanvas ? (
            <div className="obs-vault-legend-compact">
              {legendExpanded && (
                <div className="obs-vault-legend-popover" role="group" aria-label="Filter graph by note type">
                  {activeScopeTypes.map(([typeKey, count]) => {
                    const st = getTypeStyle(typeKey === 'untyped' ? null : typeKey);
                    const active = vaultUi.selectedType === typeKey;
                    return (
                      <button
                        key={typeKey}
                        type="button"
                        aria-pressed={active}
                        className={active ? 'obs-type-filter obs-type-filter-active' : 'obs-type-filter'}
                        onClick={() => {
                          updateVaultUi({ selectedType: active ? null : typeKey });
                          setLegendExpanded(false);
                        }}
                      >
                        <span className="obs-legend-dot" style={{ background: st.color }} />
                        {st.label}
                        <span className="obs-filter-count">{count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <button
                type="button"
                className={
                  vaultUi.selectedType
                    ? 'obs-vault-legend-toggle obs-vault-legend-toggle-active'
                    : 'obs-vault-legend-toggle'
                }
                aria-expanded={legendExpanded}
                onClick={() => setLegendExpanded((v) => !v)}
              >
                <span className="obs-legend-dots-preview">
                  {activeScopeTypes.slice(0, 3).map(([typeKey]) => (
                    <span
                      key={typeKey}
                      className="obs-legend-dot"
                      style={{ background: getTypeStyle(typeKey === 'untyped' ? null : typeKey).color }}
                    />
                  ))}
                </span>
                {vaultUi.selectedType
                  ? getTypeStyle(vaultUi.selectedType === 'untyped' ? null : vaultUi.selectedType).label
                  : `Types (${activeScopeTypes.length})`}
                <span>{legendExpanded ? '▾' : '▴'}</span>
              </button>
            </div>
          ) : (
            <div className="obs-vault-legend" role="group" aria-label="Filter graph by note type">
              {activeScopeTypes.map(([typeKey, count]) => {
                const st = getTypeStyle(typeKey === 'untyped' ? null : typeKey);
                const active = vaultUi.selectedType === typeKey;
                return (
                  <button
                    key={typeKey}
                    type="button"
                    aria-pressed={active}
                    className={active ? 'obs-type-filter obs-type-filter-active' : 'obs-type-filter'}
                    onClick={() => updateVaultUi({ selectedType: active ? null : typeKey })}
                  >
                    <span className="obs-legend-dot" style={{ background: st.color }} />
                    {st.label}
                    <span className="obs-filter-count">{count}</span>
                  </button>
                );
              })}
            </div>
          ))
        )}

        {/* Bottom-right floating zoom controls */}
        {hasDrawing && (
          <GraphZoomButtons percent={zoomPct} onZoom={zoomBy} onReset={fitView}>
            <button type="button" className="obs-zoom-fit" onClick={fitView}>
              Fit
            </button>
          </GraphZoomButtons>
        )}
      </div>
    </div>
  );
}
