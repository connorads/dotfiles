import { MIN_ZOOM } from './graphView.ts';

export interface PhysicsNode {
  id: string;
  degree: number;
  noteType: string | null;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  pinned?: boolean;
}

export interface RectBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface QuadNode {
  cx: number;
  cy: number;
  halfSize: number;
  mass: number;
  comX: number;
  comY: number;
  body: PhysicsNode | null;
  children: [QuadNode | null, QuadNode | null, QuadNode | null, QuadNode | null] | null;
}

function createQuad(cx: number, cy: number, halfSize: number): QuadNode {
  return {
    cx,
    cy,
    halfSize,
    mass: 0,
    comX: 0,
    comY: 0,
    body: null,
    children: null,
  };
}

function quadrantIndex(q: QuadNode, x: number, y: number): 0 | 1 | 2 | 3 {
  const east = x >= q.cx ? 1 : 0;
  const south = y >= q.cy ? 2 : 0;
  return (east + south) as 0 | 1 | 2 | 3;
}

function getOrCreateChild(q: QuadNode, idx: 0 | 1 | 2 | 3): QuadNode {
  if (!q.children) q.children = [null, null, null, null];
  let child = q.children[idx];
  if (!child) {
    const hs = q.halfSize * 0.5;
    const dx = idx === 1 || idx === 3 ? hs : -hs;
    const dy = idx === 2 || idx === 3 ? hs : -hs;
    child = createQuad(q.cx + dx, q.cy + dy, hs);
    q.children[idx] = child;
  }
  return child;
}

function insertBody(q: QuadNode, body: PhysicsNode, depth: number): void {
  const m = 1 + Math.min(4, Math.sqrt(body.degree) * 0.35);

  if (q.mass === 0) {
    q.mass = m;
    q.comX = body.x;
    q.comY = body.y;
    q.body = body;
    return;
  }

  const nextMass = q.mass + m;
  q.comX = (q.comX * q.mass + body.x * m) / nextMass;
  q.comY = (q.comY * q.mass + body.y * m) / nextMass;
  q.mass = nextMass;

  if (depth >= 14 || q.halfSize < 0.5) {
    q.body = null;
    return;
  }

  if (q.body !== null) {
    const existing = q.body;
    q.body = null;
    const existingIdx = quadrantIndex(q, existing.x, existing.y);
    insertBody(getOrCreateChild(q, existingIdx), existing, depth + 1);
  }

  const bodyIdx = quadrantIndex(q, body.x, body.y);
  insertBody(getOrCreateChild(q, bodyIdx), body, depth + 1);
}

function buildQuadTree(nodes: PhysicsNode[]): QuadNode {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
  }
  const cx = Number.isFinite(minX) ? (minX + maxX) * 0.5 : 0;
  const cy = Number.isFinite(minY) ? (minY + maxY) * 0.5 : 0;
  const halfSize = Math.max(64, Math.max(maxX - minX, maxY - minY) * 0.55 + 16);
  const root = createQuad(cx, cy, halfSize);
  for (const n of nodes) {
    insertBody(root, n, 0);
  }
  return root;
}

interface RepulsionParams {
  repelStrength: number;
  theta: number;
  alpha: number;
}

function applyRepulsion(q: QuadNode, node: PhysicsNode, params: RepulsionParams): void {
  if (q.mass === 0 || q.body === node) return;

  let dx = node.x - q.comX;
  let dy = node.y - q.comY;
  let distSq = dx * dx + dy * dy;

  if (distSq < 4) {
    // Deterministic tiny jitter based on node id hash to break exact overlap
    const hash = node.id.charCodeAt(0) + node.id.length * 13;
    dx = ((hash % 7) - 3) * 0.5 || 0.7;
    dy = (((hash >> 2) % 7) - 3) * 0.5 || -0.7;
    distSq = dx * dx + dy * dy;
  }

  const dist = Math.sqrt(distSq);
  const width = q.halfSize * 2;

  if (!q.children || width / dist < params.theta) {
    const softenedSq = distSq + 90;
    const force = (params.repelStrength * q.mass * params.alpha) / softenedSq;
    const capped = Math.min(18, force);
    node.vx += (dx / dist) * capped;
    node.vy += (dy / dist) * capped;
    return;
  }

  for (const child of q.children) {
    if (child) applyRepulsion(child, node, params);
  }
}

export function seedInitialPositions<T extends PhysicsNode>(nodes: T[]): void {
  const count = nodes.length;
  if (count === 0) return;

  // Group by noteType then degree descending so related types begin gently clustered
  const order = nodes
    .map((n, idx) => ({ n, idx }))
    .sort((a, b) => {
      const ta = a.n.noteType ?? 'zzz';
      const tb = b.n.noteType ?? 'zzz';
      if (ta !== tb) return ta.localeCompare(tb);
      return b.n.degree - a.n.degree || a.n.id.localeCompare(b.n.id);
    });

  const spread = Math.max(160, Math.sqrt(count) * 32);
  const goldenAngle = 2.399963229728653;
  for (let rank = 0; rank < order.length; rank += 1) {
    const node = order[rank]!.n;
    const angle = rank * goldenAngle;
    // Place hubs slightly closer to the center, orphans in an outer halo
    const radialFactor = node.degree === 0 ? 0.82 + 0.18 * ((rank % 17) / 17) : Math.sqrt((rank + 1) / count) * 0.78;
    node.x = Math.cos(angle) * spread * radialFactor;
    node.y = Math.sin(angle) * spread * radialFactor;
    node.vx = 0;
    node.vy = 0;
  }
}

export function stepForceLayout(
  nodes: PhysicsNode[],
  edges: Array<[PhysicsNode, PhysicsNode]>,
  alpha: number,
  options: { dragNode?: PhysicsNode | null; recenter?: boolean } = {},
): void {
  const count = nodes.length;
  if (count === 0) return;

  const tree = buildQuadTree(nodes);
  const repelStrength = count > 800 ? 680 : count > 250 ? 920 : 1250;
  const theta = count > 500 ? 0.85 : 0.7;

  const repulsionParams: RepulsionParams = { repelStrength, theta, alpha };
  for (const n of nodes) {
    if (n === options.dragNode || n.pinned) continue;
    applyRepulsion(tree, n, repulsionParams);
  }

  // Degree-aware spring attraction so hubs have breathing room
  const baseIdeal = count > 800 ? 48 : count > 250 ? 66 : 82;
  for (const [a, b] of edges) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 1;
    const ideal = baseIdeal * (1 + 0.12 * Math.min(8, Math.sqrt(a.degree + b.degree)));
    // Weaken springs slightly for mega-hubs so they don't collapse clusters into a solid dot
    const hubDamp = 1 / (1 + Math.max(a.degree, b.degree) * 0.035);
    const pull = (dist - ideal) * 0.055 * hubDamp * alpha;
    const fx = (dx / dist) * pull;
    const fy = (dy / dist) * pull;
    if (a !== options.dragNode && !a.pinned) {
      a.vx += fx;
      a.vy += fy;
    }
    if (b !== options.dragNode && !b.pinned) {
      b.vx -= fx;
      b.vy -= fy;
    }
  }

  // Center gravity + velocity damping + coordinate integration
  let sumX = 0;
  let sumY = 0;
  let weightSum = 0;
  const maxStep = 28;

  for (const n of nodes) {
    if (n === options.dragNode || n.pinned) {
      n.vx = 0;
      n.vy = 0;
    } else {
      const gravity = n.degree === 0 ? 0.032 : 0.018;
      n.vx += -n.x * gravity * alpha;
      n.vy += -n.y * gravity * alpha;
      n.vx *= 0.74;
      n.vy *= 0.74;
      n.x += Math.max(-maxStep, Math.min(maxStep, n.vx));
      n.y += Math.max(-maxStep, Math.min(maxStep, n.vy));
    }
    const w = 1 + Math.min(6, n.degree * 0.25);
    sumX += n.x * w;
    sumY += n.y * w;
    weightSum += w;
  }

  // Pin weighted centroid to (0, 0) so clusters NEVER drift off-screen
  if (options.recenter !== false && !options.dragNode && weightSum > 0) {
    const meanX = sumX / weightSum;
    const meanY = sumY / weightSum;
    for (const n of nodes) {
      if (!n.pinned) {
        n.x -= meanX;
        n.y -= meanY;
      }
    }
  }
}

export function computeFitTransform(
  nodes: PhysicsNode[],
  viewportWidth: number,
  viewportHeight: number,
  padding = 64,
): { camX: number; camY: number; scale: number } {
  if (nodes.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { camX: 0, camY: 0, scale: 1 };
  }

  // Use 2nd-98th percentile bounds when >30 nodes so a single outlier cannot shrink the whole graph
  const xs = nodes.map((n) => n.x).sort((a, b) => a - b);
  const ys = nodes.map((n) => n.y).sort((a, b) => a - b);
  const trim = nodes.length > 30 ? Math.floor(nodes.length * 0.015) : 0;
  const minX = xs[trim]!;
  const maxX = xs[xs.length - 1 - trim]!;
  const minY = ys[trim]!;
  const maxY = ys[ys.length - 1 - trim]!;

  const spanX = Math.max(120, maxX - minX);
  const spanY = Math.max(120, maxY - minY);
  const availW = Math.max(120, viewportWidth - padding * 2);
  const availH = Math.max(120, viewportHeight - padding * 2);
  const scale = Math.max(MIN_ZOOM, Math.min(1.65, Math.min(availW / spanX, availH / spanY)));

  return {
    camX: -(minX + maxX) * 0.5,
    camY: -(minY + maxY) * 0.5,
    scale,
  };
}

export function boxesOverlap(a: RectBox, b: RectBox, pad = 4): boolean {
  return !(
    a.x2 + pad < b.x1 ||
    a.x1 - pad > b.x2 ||
    a.y2 + pad < b.y1 ||
    a.y1 - pad > b.y2
  );
}

/**
 * Greedily selects non-overlapping label boxes in priority order so canvas/SVG
 * labels never collide with each other or with reserved obstacles (node dots, HUDs).
 */
export function selectNonOverlappingLabels<T extends { box: RectBox }>(
  candidates: T[],
  maxLabels: number,
  pad = 5,
  obstacles: RectBox[] = [],
): T[] {
  const placed: T[] = [];
  for (const cand of candidates) {
    if (placed.length >= maxLabels) break;
    let collides = false;
    for (const obs of obstacles) {
      if (boxesOverlap(cand.box, obs, 2)) {
        collides = true;
        break;
      }
    }
    if (collides) continue;
    for (const existing of placed) {
      if (boxesOverlap(cand.box, existing.box, pad)) {
        collides = true;
        break;
      }
    }
    if (!collides) placed.push(cand);
  }
  return placed;
}
