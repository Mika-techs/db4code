'use strict';
// ER diagram layout helpers without DOM access, so the unit tests can run them with the vendored ELK in Node.
// Each relation gets a port at its column's row (FK side on the right edge of the child table, key side on the left
// edge of the parent), and ELK routes the edges orthogonally between the layers. Long edges then run in the channels
// between tables instead of straight through them.

(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.ErdLayout = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    const HEAD = 24;
    const ROW = 18;

    /** y of a column's row inside its box, or the middle of the header when the column is not shown. */
    function anchorY(size, col) {
        const i = size.rows.indexOf(col);
        return i < 0 ? HEAD / 2 : HEAD + 4 + i * ROW + ROW / 2;
    }

    function portId(node, side, y) {
        return `${node}\u0000${side}\u0000${y}`;
    }

    /**
     * The ELK graph for `nodes` ({id}), `edges` ({id, from, to, fromCols, toCols}) and `sizes` (id -> {w, h, rows}).
     * Self relations are left out: they are drawn as a loop next to their table.
     */
    function elkGraph(nodes, edges, sizes) {
        const ports = new Map(nodes.map(n => [n.id, new Map()]));
        const port = (node, side, col) => {
            const size = sizes.get(node);
            const y = anchorY(size, col);
            const id = portId(node, side, y);
            ports.get(node).set(id, {
                id, width: 0, height: 0, x: side === 'EAST' ? size.w : 0, y,
                layoutOptions: { 'elk.port.side': side },
            });
            return id;
        };
        const elkEdges = edges.filter(e => e.from !== e.to && ports.has(e.from) && ports.has(e.to)).map(e => ({
            id: e.id, sources: [port(e.from, 'EAST', e.fromCols[0])], targets: [port(e.to, 'WEST', e.toCols[0])],
        }));
        return {
            id: 'root',
            layoutOptions: {
                'elk.algorithm': 'layered',
                'elk.direction': 'RIGHT',
                'elk.edgeRouting': 'ORTHOGONAL',
                'elk.spacing.nodeNode': '30',
                'elk.spacing.edgeNode': '16',
                'elk.spacing.edgeEdge': '8',
                'elk.layered.spacing.nodeNodeBetweenLayers': '60',
                'elk.layered.spacing.edgeNodeBetweenLayers': '16',
                'elk.layered.spacing.edgeEdgeBetweenLayers': '8',
                'elk.spacing.componentComponent': '50',
                'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
                'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
                'elk.layered.thoroughness': '20',
                // several FKs to the same key share one trunk into it
                'elk.layered.mergeEdges': 'true',
            },
            children: nodes.map(n => {
                const s = sizes.get(n.id);
                return {
                    id: n.id, width: s.w, height: s.h, ports: [...ports.get(n.id).values()],
                    layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
                };
            }),
            edges: elkEdges,
        };
    }

    /** Edge id -> list of points ({x, y}) from a laid out graph, in the same coordinates as the tables. */
    function routesOf(res) {
        const routes = new Map();
        for (const e of res.edges || []) {
            const s = e.sections && e.sections[0];
            if (s) {
                routes.set(e.id, [s.startPoint, ...(s.bendPoints || []), s.endPoint].map(p => ({ x: p.x, y: p.y })));
            }
        }
        return routes;
    }

    /** SVG path through `points` with the corners rounded off. */
    function roundedPath(points, radius) {
        const r0 = radius === undefined ? 6 : radius;
        const pts = points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
        if (pts.length < 2) {
            return '';
        }
        let d = `M ${pts[0].x} ${pts[0].y}`;
        for (let i = 1; i < pts.length - 1; i++) {
            const [a, b, c] = [pts[i - 1], pts[i], pts[i + 1]];
            const l1 = Math.hypot(b.x - a.x, b.y - a.y);
            const l2 = Math.hypot(c.x - b.x, c.y - b.y);
            const r = Math.min(r0, l1 / 2, l2 / 2);
            const p1 = { x: b.x - (b.x - a.x) / l1 * r, y: b.y - (b.y - a.y) / l1 * r };
            const p2 = { x: b.x + (c.x - b.x) / l2 * r, y: b.y + (c.y - b.y) / l2 * r };
            d += ` L ${p1.x} ${p1.y} Q ${b.x} ${b.y}, ${p2.x} ${p2.y}`;
        }
        const last = pts[pts.length - 1];
        return `${d} L ${last.x} ${last.y}`;
    }

    /**
     * Points of an edge between tables at `a` / `b` (positions) with sizes `sa` / `sb`, for edges ELK did not route
     * (a table was moved by hand): out of the nearer side, along a vertical channel, into the other table.
     */
    function fallbackPoints(a, sa, ay, b, sb, by) {
        const out = 20;
        if (b.x >= a.x + sa.w + 2 * out) {
            const mx = (a.x + sa.w + b.x) / 2;
            return [{ x: a.x + sa.w, y: ay }, { x: mx, y: ay }, { x: mx, y: by }, { x: b.x, y: by }];
        }
        if (a.x >= b.x + sb.w + 2 * out) {
            const mx = (b.x + sb.w + a.x) / 2;
            return [{ x: a.x, y: ay }, { x: mx, y: ay }, { x: mx, y: by }, { x: b.x + sb.w, y: by }];
        }
        // the boxes overlap horizontally: go round them on the side the target leans to
        if (b.x + sb.w / 2 >= a.x + sa.w / 2) {
            const mx = Math.max(a.x + sa.w, b.x + sb.w) + out;
            return [{ x: a.x + sa.w, y: ay }, { x: mx, y: ay }, { x: mx, y: by }, { x: b.x + sb.w, y: by }];
        }
        const mx = Math.min(a.x, b.x) - out;
        return [{ x: a.x, y: ay }, { x: mx, y: ay }, { x: mx, y: by }, { x: b.x, y: by }];
    }

    return { HEAD, ROW, anchorY, elkGraph, routesOf, roundedPath, fallbackPoints };
}));
