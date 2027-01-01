import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphEdge, GraphNode } from '../../contracts.ts';
import { getTypeStyle } from './colors.ts';
import { useGraphControls } from './graphControls.ts';
import { GraphZoomButtons } from './GraphZoomButtons.tsx';
import { boxesOverlap, type RectBox } from './graphPhysics.ts';
import {
  FIT_VIEW,
  arrowPan,
  isMoved,
  panBy,
  svgFit,
  svgPoint,
  zoomAt,
  type GraphView,
  type Point,
} from './graphView.ts';

interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface LocalGraphProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  hops: 1 | 2;
  onChangeHops: (hops: 1 | 2) => void;
  onSelectNode: (node: GraphNode) => void;
  onOpenFullGraph?: () => void;
  onClose?: () => void;
}

const WIDTH = 580;
const HEIGHT = 300;
const VIEW_BOX = { width: WIDTH, height: HEIGHT };
const CENTRE: Point = { x: WIDTH / 2, y: HEIGHT / 2 };

function runLocalLayout(nodes: GraphNode[], edges: GraphEdge[]): SimNode[] {
  const cx = WIDTH / 2;
  const cy = HEIGHT / 2;

  const hop1Nodes = nodes.filter((n) => n.hop === 1);
  const hop1Index = new Map(hop1Nodes.map((n, idx) => [n.id, idx]));
  const simNodes: SimNode[] = nodes.map((node, index) => {
    if (node.hop === 0) {
      return { ...node, x: cx, y: cy, vx: 0, vy: 0 };
    }
    if (node.hop === 1) {
      const slot = hop1Index.get(node.id) ?? index;
      const angle = (slot / Math.max(1, hop1Nodes.length)) * Math.PI * 2 - Math.PI * 0.5;
      const stagger = slot % 2 === 0 ? 1.0 : 0.86;
      return {
        ...node,
        x: cx + Math.cos(angle) * 185 * stagger,
        y: cy + Math.sin(angle) * 102 * stagger,
        vx: 0,
        vy: 0,
      };
    }
    const golden = index * 2.399963229728653;
    return {
      ...node,
      x: cx + Math.cos(golden) * 215,
      y: cy + Math.sin(golden) * 116,
      vx: 0,
      vy: 0,
    };
  });

  const byId = new Map(simNodes.map((n) => [n.id, n]));
  const linkPairs: Array<[SimNode, SimNode]> = [];
  for (const edge of edges) {
    const a = byId.get(edge.source);
    const b = byId.get(edge.target);
    if (a && b) linkPairs.push([a, b]);
  }

  const iterations = Math.min(130, Math.max(60, simNodes.length * 3));
  const repulsion = simNodes.length > 35 ? 1600 : 3400;
  const idealLen = simNodes.length > 35 ? 76 : 128;

  for (let iter = 0; iter < iterations; iter += 1) {
    const cooling = 1 - (iter / iterations) * 0.78;

    for (let i = 0; i < simNodes.length; i += 1) {
      const a = simNodes[i]!;
      for (let j = i + 1; j < simNodes.length; j += 1) {
        const b = simNodes[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 4) {
          dx = 1.5;
          dy = -1.5;
          distSq = 4.5;
        }
        const dist = Math.sqrt(distSq);
        const force = (repulsion / (distSq + 70)) * cooling;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (a.hop !== 0) {
          a.vx -= fx;
          a.vy -= fy;
        }
        if (b.hop !== 0) {
          b.vx += fx;
          b.vy += fy;
        }
      }
    }

    for (const [a, b] of linkPairs) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const targetLen = a.hop !== 0 && b.hop !== 0 ? idealLen * 0.85 : idealLen;
      const diff = (dist - targetLen) * 0.045 * cooling;
      const fx = (dx / dist) * diff;
      const fy = (dy / dist) * diff;
      if (a.hop !== 0) {
        a.vx += fx;
        a.vy += fy;
      }
      if (b.hop !== 0) {
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    for (const n of simNodes) {
      if (n.hop === 0) {
        n.x = cx;
        n.y = cy;
        continue;
      }
      // Elliptical gravity: keep wide horizontal spread across the 580x300 canvas
      n.vx += (cx - n.x) * 0.0045 * cooling;
      n.vy += (cy - n.y) * 0.018 * cooling;
      n.vx *= 0.72;
      n.vy *= 0.72;
      n.x = Math.max(76, Math.min(WIDTH - 76, n.x + n.vx));
      n.y = Math.max(28, Math.min(HEIGHT - 28, n.y + n.vy));
    }
  }

  return simNodes;
}

export function LocalGraph({
  nodes,
  edges,
  hops,
  onChangeHops,
  onSelectNode,
  onOpenFullGraph,
  onClose,
}: LocalGraphProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({});
  const dragRef = useRef<{ id: string; moved: boolean } | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [view, setView] = useState<GraphView>(FIT_VIEW);
  /** Buttons, keys and resets glide. The wheel and a drag follow the hand. */
  const [isGliding, setIsGliding] = useState(false);
  const panRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  const glide = (next: (current: GraphView) => GraphView) => {
    setIsGliding(true);
    setView(next);
  };
  const follow = (next: (current: GraphView) => GraphView) => {
    setIsGliding(false);
    setView(next);
  };
  const resetView = () => glide(() => FIT_VIEW);

  /** A window position in the drawing's units, before zoom and pan. */
  const toViewBox = (client: Point): Point | null =>
    svgRef.current && svgPoint(client, svgRef.current.getBoundingClientRect(), VIEW_BOX);

  const hasDrawing = nodes.length > 1;
  useGraphControls(svgRef, cardRef, {
    enabled: hasDrawing,
    onZoom: (factor, client) => {
      const anchor = toViewBox(client);
      if (anchor) follow((current) => zoomAt(current, current.scale * factor, anchor, VIEW_BOX));
    },
    onPanKey: (key) => {
      const delta = arrowPan(key, VIEW_BOX);
      if (delta) glide((current) => panBy(current, delta, VIEW_BOX));
      return delta !== null;
    },
    onEscape: (focused) => {
      if (isMoved(view)) {
        resetView();
        return true;
      }
      if (!focused || !onClose) return false;
      onClose();
      return true;
    },
  });

  const layout = useMemo(() => runLocalLayout(nodes, edges), [nodes, edges]);

  useEffect(() => {
    setDragPositions({});
    setView(FIT_VIEW);
  }, [nodes, edges]);

  const positioned = useMemo(
    () =>
      layout.map((n) => {
        const override = dragPositions[n.id];
        return override ? { ...n, x: override.x, y: override.y } : n;
      }),
    [layout, dragPositions],
  );

  const byId = useMemo(() => new Map(positioned.map((n) => [n.id, n])), [positioned]);
  const hoveredNode = hoveredId ? (byId.get(hoveredId) ?? null) : null;

  const neighborIds = useMemo(() => {
    if (!hoveredId) return null;
    const set = new Set<string>([hoveredId]);
    for (const edge of edges) {
      if (edge.source === hoveredId) set.add(edge.target);
      if (edge.target === hoveredId) set.add(edge.source);
    }
    return set;
  }, [hoveredId, edges]);

  // Radially outward 4-direction label placement (below/above/right/left) avoiding all node circles and other pills
  const labelPlacement = useMemo(() => {
    const nodeCircles: Array<{ id: string; box: RectBox }> = positioned.map((n) => {
      const r = (n.hop === 0 ? 8.5 : Math.min(7.2, 4.4 + Math.sqrt(n.degree) * 0.9)) + 3;
      return {
        id: n.id,
        box: { x1: n.x - r, y1: n.y - r, x2: n.x + r, y2: n.y + r },
      };
    });

    const ordered = [...positioned].sort((a, b) => {
      const pa = a.id === hoveredId ? 4 : a.hop === 0 ? 3 : neighborIds?.has(a.id) ? 2 : 1;
      const pb = b.id === hoveredId ? 4 : b.hop === 0 ? 3 : neighborIds?.has(b.id) ? 2 : 1;
      if (pa !== pb) return pb - pa;
      if (a.hop !== b.hop) return a.hop - b.hop;
      return b.degree - a.degree;
    });

    const placedBoxes: RectBox[] = [];
    const placement = new Map<
      string,
      {
        x: number;
        y: number;
        textAnchor: 'start' | 'middle' | 'end';
        box: RectBox;
        text: string;
      }
    >();

    const cx = WIDTH / 2;
    const cy = HEIGHT / 2;

    for (const n of ordered) {
      if (placement.size >= 20) break;
      const radius = n.hop === 0 ? 8 : Math.min(7.2, 4.4 + Math.sqrt(n.degree) * 0.9);
      const maxChars = n.hop === 0 ? 28 : 22;
      const text = n.label.length > maxChars ? `${n.label.slice(0, maxChars - 1).trimEnd()}…` : n.label;
      const textW = text.length * 5.6;
      const padX = 5;
      const pillW = textW + padX * 2;
      const pillH = 16;

      type Candidate = {
        x: number;
        y: number;
        textAnchor: 'start' | 'middle' | 'end';
        box: RectBox;
      };

      const below: Candidate = {
        x: n.x,
        y: n.y + radius + 12,
        textAnchor: 'middle',
        box: {
          x1: n.x - pillW / 2,
          y1: n.y + radius + 12 - pillH * 0.7,
          x2: n.x + pillW / 2,
          y2: n.y + radius + 12 + pillH * 0.3,
        },
      };
      const above: Candidate = {
        x: n.x,
        y: n.y - radius - 8,
        textAnchor: 'middle',
        box: {
          x1: n.x - pillW / 2,
          y1: n.y - radius - 8 - pillH * 0.7,
          x2: n.x + pillW / 2,
          y2: n.y - radius - 8 + pillH * 0.3,
        },
      };
      const right: Candidate = {
        x: n.x + radius + 7,
        y: n.y + 3.2,
        textAnchor: 'start',
        box: {
          x1: n.x + radius + 7 - padX,
          y1: n.y - pillH * 0.5,
          x2: n.x + radius + 7 - padX + pillW,
          y2: n.y + pillH * 0.5,
        },
      };
      const left: Candidate = {
        x: n.x - radius - 7,
        y: n.y + 3.2,
        textAnchor: 'end',
        box: {
          x1: n.x - radius - 7 + padX - pillW,
          y1: n.y - pillH * 0.5,
          x2: n.x - radius - 7 + padX,
          y2: n.y + pillH * 0.5,
        },
      };

      let options: Candidate[];
      if (n.hop === 0) {
        options = [below, above, right, left];
      } else {
        const dx = n.x - cx;
        const dy = n.y - cy;
        if (Math.abs(dx) > Math.abs(dy) * 1.15) {
          options = dx >= 0 ? [right, above, below, left] : [left, above, below, right];
        } else {
          options = dy < 0 ? [above, dx >= 0 ? right : left, below] : [below, dx >= 0 ? right : left, above];
        }
      }

      for (const opt of options) {
        const { box } = opt;
        if (box.x1 < 4 || box.x2 > WIDTH - 4 || box.y1 < 4 || box.y2 > HEIGHT - 4) continue;

        let collides = false;
        for (const circle of nodeCircles) {
          if (circle.id === n.id) continue;
          if (boxesOverlap(box, circle.box, 2)) {
            collides = true;
            break;
          }
        }
        if (collides) continue;

        for (const existing of placedBoxes) {
          if (boxesOverlap(box, existing, 3)) {
            collides = true;
            break;
          }
        }
        if (!collides) {
          placedBoxes.push(box);
          placement.set(n.id, { ...opt, text });
          break;
        }
      }
    }

    return placement;
  }, [positioned, hoveredId, neighborIds]);

  const presentTypes = useMemo(() => {
    const types = new Set<string>();
    for (const n of nodes) types.add(n.noteType ?? 'note');
    return [...types].slice(0, 6);
  }, [nodes]);

  const alreadyOnVaultPage =
    typeof window !== 'undefined' && window.location.pathname.startsWith('/plugins/obsidian/vault');

  function clientToDrawing(clientX: number, clientY: number): Point | null {
    const point = toViewBox({ x: clientX, y: clientY });
    if (!point) return null;
    return {
      x: Math.max(24, Math.min(WIDTH - 24, (point.x - view.x) / view.scale)),
      y: Math.max(20, Math.min(HEIGHT - 20, (point.y - view.y) / view.scale)),
    };
  }

  return (
    <div ref={cardRef} className="obs-local-graph">
      <div className="obs-local-graph-bar">
        <div className="obs-local-graph-meta">
          <span className="obs-local-graph-title">Local graph</span>
          <span className="obs-count-pill">
            {nodes.length} {nodes.length === 1 ? 'node' : 'nodes'} · {edges.length} links
          </span>
        </div>
        <div className="obs-local-graph-controls">
          <div className="obs-seg-group" role="group" aria-label="Graph depth">
            <button
              type="button"
              className={hops === 1 ? 'obs-seg-btn obs-seg-active' : 'obs-seg-btn'}
              onClick={() => onChangeHops(1)}
            >
              1-hop
            </button>
            <button
              type="button"
              className={hops === 2 ? 'obs-seg-btn obs-seg-active' : 'obs-seg-btn'}
              onClick={() => onChangeHops(2)}
            >
              2-hop
            </button>
          </div>
          {onOpenFullGraph && !alreadyOnVaultPage && (
            <button type="button" className="obs-mini-btn obs-local-graph-open-full" onClick={onOpenFullGraph}>
              Vault graph ↗
            </button>
          )}
          {onClose && (
            <button
              type="button"
              className="obs-mini-btn obs-local-graph-close"
              aria-label="Hide local graph"
              title="Hide local graph"
              onClick={onClose}
            >
              ×
            </button>
          )}
        </div>
      </div>

      {!hasDrawing ? (
        <div className="obs-local-graph-empty">No linked notes yet.</div>
      ) : (
        <div className="obs-local-graph-stage">
          <svg
            ref={svgRef}
            className="obs-local-graph-svg"
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            tabIndex={0}
            role="group"
            aria-label="Local graph. Scroll to zoom, Shift+Arrow to pan, double-click or Escape to reset."
            onDoubleClick={resetView}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => {
              const pan = panRef.current;
              if (pan && pan.pointerId === event.pointerId) {
                const fit = svgFit(event.currentTarget.getBoundingClientRect(), VIEW_BOX);
                if (!(fit > 0)) return;
                const delta = { x: (event.clientX - pan.x) / fit, y: (event.clientY - pan.y) / fit };
                panRef.current = { ...pan, x: event.clientX, y: event.clientY };
                follow((current) => panBy(current, delta, VIEW_BOX));
                return;
              }
              if (!dragRef.current) return;
              const pt = clientToDrawing(event.clientX, event.clientY);
              if (!pt) return;
              dragRef.current.moved = true;
              const id = dragRef.current.id;
              setDragPositions((prev) => ({ ...prev, [id]: pt }));
            }}
            onPointerUp={() => {
              dragRef.current = null;
              panRef.current = null;
            }}
            onPointerCancel={() => {
              dragRef.current = null;
              panRef.current = null;
            }}
            onPointerLeave={() => {
              dragRef.current = null;
              setHoveredId(null);
            }}
          >
            <defs>
              <radialGradient id="obs-center-glow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="var(--obs-accent)" stopOpacity="0.32" />
                <stop offset="100%" stopColor="var(--obs-accent)" stopOpacity="0" />
              </radialGradient>
            </defs>

            <g
              data-graph-view=""
              className={isGliding ? 'obs-graph-view obs-graph-view-gliding' : 'obs-graph-view'}
              style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
            >
              <g className="obs-graph-edges">
                {edges.map((edge) => {
                  const a = byId.get(edge.source);
                  const b = byId.get(edge.target);
                  if (!a || !b) return null;
                  const active = hoveredId ? edge.source === hoveredId || edge.target === hoveredId : false;
                  const dimmed = hoveredId ? !active : false;
                  return (
                    <line
                      key={`${edge.source}->${edge.target}`}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke={active ? 'var(--obs-accent)' : 'var(--muted-foreground)'}
                      strokeWidth={active ? 1.8 : 1.05}
                      strokeOpacity={dimmed ? 0.14 : active ? 0.88 : 0.34}
                    />
                  );
                })}
              </g>

              <g className="obs-graph-nodes">
                {positioned.map((node) => {
                  const style = getTypeStyle(node.noteType);
                  const isCenter = node.hop === 0;
                  const isHovered = hoveredId === node.id;
                  const isNeighbor = neighborIds ? neighborIds.has(node.id) : true;
                  const radius = isCenter ? 8 : Math.min(7.2, 4.4 + Math.sqrt(node.degree) * 0.9);

                  return (
                    <g
                      key={node.id}
                      transform={`translate(${node.x}, ${node.y})`}
                      className={node.exists ? 'obs-graph-node obs-graph-node-clickable' : 'obs-graph-node'}
                      opacity={isNeighbor ? 1 : 0.2}
                      onPointerEnter={() => setHoveredId(node.id)}
                      onPointerLeave={() => setHoveredId((prev) => (prev === node.id ? null : prev))}
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        dragRef.current = { id: node.id, moved: false };
                        (event.currentTarget as SVGGElement).setPointerCapture?.(event.pointerId);
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (dragRef.current?.moved) return;
                        if (node.exists && node.relPath && !isCenter) {
                          onSelectNode(node);
                        }
                      }}
                    >
                      {isCenter && <circle r={radius * 3.1} fill="url(#obs-center-glow)" />}
                      <circle
                        r={isHovered ? radius + 1.8 : radius}
                        fill={node.exists ? style.color : 'transparent'}
                        stroke={isCenter || isHovered ? 'var(--foreground)' : style.color}
                        strokeWidth={node.exists ? (isCenter ? 2 : 1) : 1.5}
                        strokeDasharray={node.exists ? undefined : '2 2'}
                      />
                    </g>
                  );
                })}
              </g>

              {/* Separate top layer of opaque pill labels so radial spokes never slice through text */}
              <g className="obs-graph-labels">
                {positioned.map((node) => {
                  const placed = labelPlacement.get(node.id);
                  if (!placed) return null;
                  const isCenter = node.hop === 0;
                  const isHovered = hoveredId === node.id;
                  const isNeighbor = neighborIds ? neighborIds.has(node.id) : true;
                  if (hoveredId && !isNeighbor) return null;
                  const style = getTypeStyle(node.noteType);
                  return (
                    <g
                      key={`lbl-${node.id}`}
                      className="obs-graph-label-group"
                      opacity={isNeighbor ? 1 : 0.2}
                      style={{ pointerEvents: 'none' }}
                    >
                      <rect
                        x={placed.box.x1}
                        y={placed.box.y1}
                        width={placed.box.x2 - placed.box.x1}
                        height={placed.box.y2 - placed.box.y1}
                        rx={4}
                        className={
                          isCenter || isHovered
                            ? 'obs-graph-label-pill obs-graph-label-pill-strong'
                            : 'obs-graph-label-pill'
                        }
                        stroke={isCenter || isHovered ? style.color : undefined}
                      />
                      <text
                        x={placed.x}
                        y={placed.y}
                        textAnchor={placed.textAnchor}
                        className={
                          isCenter || isHovered
                            ? 'obs-graph-label obs-graph-label-strong'
                            : 'obs-graph-label'
                        }
                      >
                        {placed.text}
                      </text>
                    </g>
                  );
                })}
              </g>
            </g>
          </svg>

          <GraphZoomButtons
            className={isMoved(view) ? 'obs-local-graph-zoom obs-local-graph-zoom-on' : 'obs-local-graph-zoom'}
            percent={Math.round(view.scale * 100)}
            onZoom={(factor) => glide((current) => zoomAt(current, current.scale * factor, CENTRE, VIEW_BOX))}
            onReset={resetView}
          />

          {hoveredNode && hoveredNode.hop !== 0 && (
            <div className="obs-local-graph-hover-pill">
              <span
                className="obs-legend-dot"
                style={{ background: getTypeStyle(hoveredNode.noteType).color }}
              />
              <span>{hoveredNode.label}</span>
              {hoveredNode.relPath && (
                <span className="obs-local-graph-hover-path">{hoveredNode.relPath}</span>
              )}
            </div>
          )}
        </div>
      )}

      {presentTypes.length > 0 && (
        <div className="obs-local-graph-legend">
          {presentTypes.map((typeKey) => {
            const st = getTypeStyle(typeKey === 'note' ? null : typeKey);
            return (
              <span key={typeKey} className="obs-legend-item">
                <span className="obs-legend-dot" style={{ background: st.color }} />
                {st.label}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
