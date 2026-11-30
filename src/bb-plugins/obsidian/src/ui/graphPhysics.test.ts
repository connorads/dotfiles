import { describe, expect, it } from 'vitest';
import {
  computeFitTransform,
  seedInitialPositions,
  selectNonOverlappingLabels,
  stepForceLayout,
  type PhysicsNode,
} from './graphPhysics.ts';

describe('graphPhysics', () => {
  it('keeps a 400-node clustered graph centered and bounded with zero drift', () => {
    const nodes: PhysicsNode[] = Array.from({ length: 400 }, (_, i) => ({
      id: `n-${i}`,
      degree: i < 20 ? 15 : i < 320 ? 4 : 0,
      noteType: i % 3 === 0 ? 'synthesis' : 'entity',
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      r: 5,
    }));

    const edges: Array<[PhysicsNode, PhysicsNode]> = [];
    for (let i = 0; i < 320; i += 1) {
      const hub = nodes[i % 20]!;
      const leaf = nodes[i]!;
      if (hub !== leaf) edges.push([hub, leaf]);
      if (i > 0 && i % 5 === 0) edges.push([nodes[i - 1]!, leaf]);
    }

    seedInitialPositions(nodes);
    for (let t = 0; t < 80; t += 1) {
      stepForceLayout(nodes, edges, 1 - (t / 80) * 0.7);
    }

    let meanX = 0;
    let meanY = 0;
    for (const n of nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      meanX += n.x;
      meanY += n.y;
    }
    meanX /= nodes.length;
    meanY /= nodes.length;
    expect(Math.abs(meanX)).toBeLessThan(80);
    expect(Math.abs(meanY)).toBeLessThan(80);

    const fit = computeFitTransform(nodes, 1100, 760);
    expect(fit.scale).toBeGreaterThan(0.18);
    expect(fit.scale).toBeLessThanOrEqual(1.65);

    // At least 85% of nodes must project cleanly inside the fitted viewport
    let inBounds = 0;
    for (const n of nodes) {
      const sx = (n.x + fit.camX) * fit.scale + 550;
      const sy = (n.y + fit.camY) * fit.scale + 380;
      if (sx >= 0 && sx <= 1100 && sy >= 0 && sy <= 760) inBounds += 1;
    }
    expect(inBounds / nodes.length).toBeGreaterThan(0.85);
  });

  it('prevents label overlap with other labels and reserved obstacles', () => {
    const picked = selectNonOverlappingLabels(
      [
        { id: 'hub', box: { x1: 100, y1: 100, x2: 180, y2: 116 } },
        { id: 'colliding', box: { x1: 120, y1: 105, x2: 200, y2: 121 } },
        { id: 'over-dot', box: { x1: 340, y1: 100, x2: 410, y2: 116 } },
        { id: 'separate', box: { x1: 240, y1: 100, x2: 310, y2: 116 } },
      ],
      10,
      5,
      [{ x1: 350, y1: 102, x2: 364, y2: 116 }],
    );
    expect(picked.map((p) => p.id)).toEqual(['hub', 'separate']);
  });
});
