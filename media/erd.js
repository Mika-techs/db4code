'use strict';
// ER diagram webview: tables as boxes, relations as curves, laid out once with ELK (layered). Tables can be dragged
// (positions go back to the host), the view zoomed and panned; hovering a table highlights its neighbours. Colors are
// written into the SVG as attributes, so the exported SVG / PNG looks like the screen.
/* global acquireVsCodeApi, document, window, ELK, ErdLayout, XMLSerializer, Image, performance, MutationObserver */

(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const NS = 'http://www.w3.org/2000/svg';
    const { ROW, HEAD } = ErdLayout;
    const PAD = 8;
    const GAP = 16;
    const MIN_WIDTH = 120;

    const state = {
        nodes: [],
        edges: [],
        pos: new Map(), // id -> {x, y}
        size: new Map(), // id -> {w, h, rows: visible column names}
        // edge id -> {key, a, b, pts}: ELK's route, valid while the edge's key (tables, columns, column mode) and
        // both table positions (a, b) are unchanged
        routes: new Map(),
        mode: 'all', // all | keys | none
        view: { x: 20, y: 20, k: 1 },
        selectedEdge: null,
        selectedNode: null,
        layoutMs: null,
        colors: null,
        title: '',
    };

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) {
            e.className = cls;
        }
        if (text !== undefined) {
            e.textContent = text;
        }
        return e;
    }

    function svgEl(tag, attrs, text) {
        const e = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            e.setAttribute(k, String(v));
        }
        if (text !== undefined) {
            e.textContent = text;
        }
        return e;
    }

    function button(text, title, onClick) {
        const b = el('button', 'secondary small', text);
        b.title = title;
        b.addEventListener('click', onClick);
        return b;
    }

    // ---------------------------------------------------------------- layout of the page

    const bar = el('div', 'bar');
    const modeBtn = button('Columns: all', 'Show all columns, only key columns, or none', async () => {
        // a diagram nobody rearranged is laid out again for the new box sizes; moved tables stay where they are
        const untouched = state.edges.every(e => e.from === e.to || route(e));
        state.mode = { all: 'keys', keys: 'none', none: 'all' }[state.mode];
        modeBtn.textContent = `Columns: ${state.mode}`;
        if (untouched && state.nodes.length) {
            await layout(true);
            drawAll();
            fit();
        } else {
            drawAll();
        }
    });
    const removeBtn = button('Remove Relation', 'Remove the selected virtual relation (Delete)', () => removeEdge());
    bar.append(
        button('Fit', 'Show the whole diagram', () => fit()),
        button('−', 'Zoom out', () => zoomBy(1 / 1.25)),
        button('+', 'Zoom in', () => zoomBy(1.25)),
        modeBtn,
        button('Re-layout', 'Lay all tables out again', () => relayout()),
        button('Add Relation…', 'Add a virtual relation (a foreign key that is not declared)', () =>
            vscode.postMessage({ type: 'addRelation', from: state.selectedNode })),
        removeBtn,
        button('Export SVG…', 'Save the diagram as SVG', () => exportSvg()),
        button('Export PNG…', 'Save the diagram as PNG', () => exportPng()),
        button('Refresh', 'Load the tables and relations again', () => vscode.postMessage({ type: 'refresh' })),
    );
    const status = el('div', 'status');
    bar.append(status);
    const banner = el('div', 'banner error');
    banner.style.display = 'none';
    const host = el('div', 'canvas');
    const svg = svgEl('svg', { class: 'erd' });
    const defs = svgEl('defs');
    const viewport = svgEl('g');
    const edgeLayer = svgEl('g');
    const nodeLayer = svgEl('g');
    viewport.append(edgeLayer, nodeLayer);
    svg.append(defs, viewport);
    host.append(svg);
    app.append(bar, banner, host);

    // ---------------------------------------------------------------- colors and text

    function readColors() {
        const css = window.getComputedStyle(document.documentElement);
        const v = (name, fallback) => (css.getPropertyValue(name) || '').trim() || fallback;
        const body = window.getComputedStyle(document.body);
        return {
            background: v('--vscode-editor-background', '#1e1e1e'),
            box: v('--vscode-editorWidget-background', '#252526'),
            border: v('--vscode-editorWidget-border', v('--vscode-panel-border', '#454545')),
            head: v('--vscode-editorGroupHeader-tabsBackground', v('--vscode-sideBar-background', '#2d2d2d')),
            text: v('--vscode-editor-foreground', v('--vscode-foreground', '#cccccc')),
            muted: v('--vscode-descriptionForeground', '#999999'),
            key: v('--vscode-charts-yellow', '#cca700'),
            fk: v('--vscode-charts-blue', '#3794ff'),
            edge: v('--vscode-textLink-foreground', '#3794ff'),
            virtual: v('--vscode-charts-orange', '#d18616'),
            focus: v('--vscode-focusBorder', '#007fd4'),
            font: v('--vscode-editor-font-family', 'monospace'),
            fontSize: parseFloat(v('--vscode-editor-font-size', '13')) || 13,
            uiFont: body.fontFamily,
        };
    }

    let measureCtx = null;
    function textWidth(s, bold) {
        if (!measureCtx) {
            measureCtx = document.createElement('canvas').getContext('2d');
        }
        const c = state.colors;
        measureCtx.font = `${bold ? '600 ' : ''}${c.fontSize - 1}px ${c.font}`;
        return measureCtx.measureText(s).width;
    }

    function visibleColumns(n) {
        if (state.mode === 'none') {
            return [];
        }
        return state.mode === 'keys' ? n.columns.filter(c => c.pk || c.fk) : n.columns;
    }

    function measure(n) {
        const cols = visibleColumns(n);
        let w = textWidth(n.name, true) + 2 * PAD;
        for (const c of cols) {
            w = Math.max(w, 14 + textWidth(c.name) + GAP + textWidth(c.type) + 2 * PAD);
        }
        const size = { w: Math.ceil(Math.max(MIN_WIDTH, w)), h: HEAD + cols.length * ROW + (cols.length ? 6 : 0),
            rows: cols.map(c => c.name) };
        state.size.set(n.id, size);
        return size;
    }

    function defineMarkers() {
        const c = state.colors;
        defs.replaceChildren();
        for (const [id, color] of [['arrow', c.edge], ['arrow-v', c.virtual], ['arrow-s', c.focus]]) {
            const m = svgEl('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8,
                orient: 'auto-start-reverse' });
            m.append(svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: color }));
            defs.append(m);
        }
    }

    // ---------------------------------------------------------------- drawing

    const nodeEls = new Map();
    const edgeEls = new Map();

    function drawNode(n) {
        const c = state.colors;
        const size = measure(n);
        const p = state.pos.get(n.id) || { x: 0, y: 0 };
        const g = svgEl('g', { class: 'node', transform: `translate(${p.x},${p.y})` });
        g.dataset.id = n.id;
        g.append(svgEl('rect', { width: size.w, height: size.h, rx: 3, fill: c.box, stroke: c.border,
            'stroke-width': 1, class: 'box' }));
        g.append(svgEl('rect', { width: size.w, height: HEAD, rx: 3, fill: c.head }));
        const title = svgEl('text', { x: PAD, y: HEAD / 2 + 4, fill: c.text, 'font-weight': 600,
            'font-family': c.font, 'font-size': c.fontSize - 1 }, n.name);
        if (n.view) {
            title.setAttribute('font-style', 'italic');
        }
        g.append(title);
        visibleColumns(n).forEach((col, i) => {
            const y = HEAD + 4 + i * ROW + ROW / 2 + 4;
            if (col.pk || col.fk) {
                g.append(svgEl('text', { x: PAD, y, fill: col.pk ? c.key : c.fk, 'font-family': c.font,
                    'font-size': c.fontSize - 2 }, col.pk ? '◆' : '◇'));
            }
            g.append(svgEl('text', { x: PAD + 14, y, fill: c.text, 'font-family': c.font,
                'font-size': c.fontSize - 1, 'font-weight': col.pk ? 600 : 400 }, col.name));
            g.append(svgEl('text', { x: size.w - PAD, y, fill: c.muted, 'text-anchor': 'end', 'font-family': c.font,
                'font-size': c.fontSize - 2 }, col.type));
        });
        const tip = svgEl('title', {}, n.name + (n.comment ? `\n${n.comment}` : '') +
            '\nDouble-click opens the table.');
        g.append(tip);
        return g;
    }

    function anchorY(id, col) {
        return ErdLayout.anchorY(state.size.get(id), col);
    }

    function routeKey(e) {
        return [e.from, e.fromCols[0], e.to, e.toCols[0], state.mode].join('\u0000');
    }

    const samePos = (p, q) => Boolean(p && q) && Math.round(p.x) === Math.round(q.x) &&
        Math.round(p.y) === Math.round(q.y);

    /** ELK's points for `e`, or null when the edge or one of its tables changed since the layout. */
    function route(e) {
        const r = state.routes.get(e.id);
        return r && r.key === routeKey(e) && samePos(r.a, state.pos.get(e.from)) &&
            samePos(r.b, state.pos.get(e.to)) ? r.pts : null;
    }

    function edgePath(e) {
        const a = state.pos.get(e.from);
        const b = state.pos.get(e.to);
        const sa = state.size.get(e.from);
        const sb = state.size.get(e.to);
        if (!a || !b || !sa || !sb) {
            return '';
        }
        const ay = a.y + anchorY(e.from, e.fromCols[0]);
        const by = b.y + anchorY(e.to, e.toCols[0]);
        if (e.from === e.to) {
            const x = a.x + sa.w;
            return `M ${x} ${ay} C ${x + 40} ${ay}, ${x + 40} ${by}, ${x} ${by}`;
        }
        return ErdLayout.roundedPath(route(e) || ErdLayout.fallbackPoints(a, sa, ay, b, sb, by));
    }

    function drawEdge(e) {
        const c = state.colors;
        const g = svgEl('g', { class: 'edge' });
        g.dataset.id = e.id;
        const d = edgePath(e);
        const selected = state.selectedEdge === e.id;
        const line = svgEl('path', {
            d, fill: 'none', 'stroke-width': selected ? 2.5 : 1.5,
            stroke: selected ? c.focus : e.virtual ? c.virtual : c.edge,
            'marker-end': `url(#${selected ? 'arrow-s' : e.virtual ? 'arrow-v' : 'arrow'})`,
        });
        if (e.virtual) {
            line.setAttribute('stroke-dasharray', '6 4');
        }
        const hit = svgEl('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 10, class: 'hit' });
        g.append(line, hit, svgEl('title', {}, `${e.from} (${e.fromCols.join(', ')}) → ${e.to} ` +
            `(${e.toCols.join(', ')})${e.virtual ? '\nVirtual relation' : `\n${e.name}`}`));
        return g;
    }

    function drawAll() {
        state.colors = readColors();
        svg.style.background = state.colors.background;
        defineMarkers();
        nodeEls.clear();
        edgeEls.clear();
        nodeLayer.replaceChildren(...state.nodes.map(n => {
            const g = drawNode(n);
            nodeEls.set(n.id, g);
            return g;
        }));
        edgeLayer.replaceChildren(...state.edges.map(e => {
            const g = drawEdge(e);
            edgeEls.set(e.id, g);
            return g;
        }));
        applyView();
        renderStatus();
    }

    function redrawEdgesOf(id) {
        for (const e of state.edges) {
            if (e.from === id || e.to === id) {
                const g = drawEdge(e);
                edgeEls.get(e.id).replaceWith(g);
                edgeEls.set(e.id, g);
            }
        }
    }

    function applyView() {
        const v = state.view;
        viewport.setAttribute('transform', `translate(${v.x},${v.y}) scale(${v.k})`);
    }

    function renderStatus() {
        const virtual = state.edges.filter(e => e.virtual).length;
        status.textContent = `${state.nodes.length} table${state.nodes.length === 1 ? '' : 's'} · ` +
            `${state.edges.length} relation${state.edges.length === 1 ? '' : 's'}` +
            (virtual ? ` (${virtual} virtual)` : '') +
            (state.layoutMs !== null ? ` · layout ${Math.round(state.layoutMs)} ms` : '');
        const edge = state.edges.find(e => e.id === state.selectedEdge);
        removeBtn.disabled = !(edge && edge.virtual);
    }

    // ---------------------------------------------------------------- layout

    /** Places the tables without a position (all of them when `all`) with ELK; the others stay where they are. */
    async function layout(all) {
        const missing = state.nodes.filter(n => all || !state.pos.has(n.id));
        if (!missing.length) {
            return;
        }
        state.colors = state.colors || readColors();
        for (const n of state.nodes) {
            measure(n);
        }
        const graph = ErdLayout.elkGraph(state.nodes, state.edges, state.size);
        const started = performance.now();
        const res = await new ELK().layout(graph);
        state.layoutMs = performance.now() - started;
        // tables placed by hand keep their place; new ones go right of them when the diagram already has positions
        const offset = all || missing.length === state.nodes.length ? 0
            : Math.max(0, ...[...state.pos.entries()].map(([id, p]) => p.x + (state.size.get(id) || { w: 0 }).w)) + 80;
        const ids = new Set(missing.map(n => n.id));
        for (const c of res.children) {
            if (ids.has(c.id)) {
                state.pos.set(c.id, { x: c.x + offset, y: c.y });
            }
        }
        // ELK's routes fit only edges whose two tables both took ELK's positions
        const routes = ErdLayout.routesOf(res);
        for (const e of state.edges) {
            const pts = routes.get(e.id);
            if (pts && ids.has(e.from) && ids.has(e.to)) {
                state.routes.set(e.id, { key: routeKey(e), a: state.pos.get(e.from), b: state.pos.get(e.to),
                    pts: pts.map(p => ({ x: p.x + offset, y: p.y })) });
            }
        }
        savePositions();
    }

    async function relayout() {
        vscode.postMessage({ type: 'resetLayout' });
        await layout(true);
        drawAll();
        fit();
    }

    let saveTimer = null;
    function savePositions() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            const positions = {};
            for (const n of state.nodes) {
                const p = state.pos.get(n.id);
                if (p) {
                    positions[n.id] = { x: Math.round(p.x), y: Math.round(p.y) };
                }
            }
            const routes = {};
            for (const e of state.edges) {
                const pts = route(e);
                if (pts) {
                    const r = state.routes.get(e.id);
                    routes[e.id] = { key: r.key, a: r.a, b: r.b, pts };
                }
            }
            vscode.postMessage({ type: 'positions', positions, routes });
        }, 300);
    }

    function bounds() {
        let x1 = Infinity;
        let y1 = Infinity;
        let x2 = -Infinity;
        let y2 = -Infinity;
        for (const n of state.nodes) {
            const p = state.pos.get(n.id);
            const s = state.size.get(n.id);
            if (p && s) {
                x1 = Math.min(x1, p.x);
                y1 = Math.min(y1, p.y);
                x2 = Math.max(x2, p.x + s.w + 40);
                y2 = Math.max(y2, p.y + s.h);
            }
        }
        // routed edges may run round the outside of the tables
        for (const e of state.edges) {
            for (const p of route(e) || []) {
                x1 = Math.min(x1, p.x);
                y1 = Math.min(y1, p.y);
                x2 = Math.max(x2, p.x);
                y2 = Math.max(y2, p.y);
            }
        }
        return x1 === Infinity ? { x1: 0, y1: 0, x2: 100, y2: 100 } : { x1, y1, x2, y2 };
    }

    function fit() {
        const b = bounds();
        const w = svg.clientWidth || 800;
        const h = svg.clientHeight || 600;
        const k = Math.min(1.5, Math.max(0.05, Math.min((w - 40) / (b.x2 - b.x1), (h - 40) / (b.y2 - b.y1))));
        state.view = { k, x: (w - (b.x2 - b.x1) * k) / 2 - b.x1 * k, y: 20 - b.y1 * k };
        applyView();
    }

    function zoomBy(f, cx, cy) {
        const v = state.view;
        const k = Math.min(4, Math.max(0.05, v.k * f));
        const x = cx === undefined ? svg.clientWidth / 2 : cx;
        const y = cy === undefined ? svg.clientHeight / 2 : cy;
        state.view = { k, x: x - (x - v.x) * (k / v.k), y: y - (y - v.y) * (k / v.k) };
        applyView();
    }

    // ---------------------------------------------------------------- interaction

    let drag = null; // { kind: 'node' | 'pan', id, sx, sy, ox, oy, moved }

    function graphPoint(e) {
        const r = svg.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    svg.addEventListener('mousedown', e => {
        if (e.button !== 0) {
            return;
        }
        const nodeG = e.target.closest('.node');
        const edgeG = e.target.closest('.edge');
        const p = graphPoint(e);
        if (nodeG) {
            const id = nodeG.dataset.id;
            const pos = state.pos.get(id);
            drag = { kind: 'node', id, sx: p.x, sy: p.y, ox: pos.x, oy: pos.y, moved: false };
            selectNode(id);
            nodeLayer.append(nodeG); // on top
        } else if (edgeG) {
            selectEdge(edgeG.dataset.id);
        } else {
            drag = { kind: 'pan', sx: p.x, sy: p.y, ox: state.view.x, oy: state.view.y, moved: false };
            selectNode(null);
            selectEdge(null);
        }
        e.preventDefault();
    });

    window.addEventListener('mousemove', e => {
        if (!drag) {
            return;
        }
        if (!(e.buttons & 1)) {
            drag = null;
            return;
        }
        const p = graphPoint(e);
        const dx = p.x - drag.sx;
        const dy = p.y - drag.sy;
        if (Math.abs(dx) + Math.abs(dy) > 2) {
            drag.moved = true;
        }
        if (drag.kind === 'pan') {
            state.view.x = drag.ox + dx;
            state.view.y = drag.oy + dy;
            applyView();
        } else {
            const pos = { x: drag.ox + dx / state.view.k, y: drag.oy + dy / state.view.k };
            state.pos.set(drag.id, pos);
            nodeEls.get(drag.id).setAttribute('transform', `translate(${pos.x},${pos.y})`);
            redrawEdgesOf(drag.id);
        }
    });

    window.addEventListener('mouseup', () => {
        if (drag && drag.kind === 'node' && drag.moved) {
            savePositions();
        }
        drag = null;
    });

    svg.addEventListener('dblclick', e => {
        const nodeG = e.target.closest('.node');
        if (nodeG) {
            const n = state.nodes.find(x => x.id === nodeG.dataset.id);
            vscode.postMessage({ type: 'openTable', table: n.name, view: n.view });
        }
    });

    svg.addEventListener('wheel', e => {
        e.preventDefault();
        const p = graphPoint(e);
        zoomBy(Math.exp(-e.deltaY * 0.0015), p.x, p.y);
    }, { passive: false });

    svg.addEventListener('mouseover', e => {
        const nodeG = e.target.closest('.node');
        highlight(nodeG ? nodeG.dataset.id : null);
    });

    function highlight(id) {
        if (drag && drag.kind === 'node') {
            return;
        }
        const near = new Set(id ? [id] : []);
        for (const e of state.edges) {
            if (e.from === id || e.to === id) {
                near.add(e.from);
                near.add(e.to);
            }
        }
        for (const [nid, g] of nodeEls) {
            g.classList.toggle('dim', Boolean(id) && !near.has(nid));
        }
        for (const e of state.edges) {
            edgeEls.get(e.id).classList.toggle('dim', Boolean(id) && e.from !== id && e.to !== id);
        }
    }

    function selectNode(id) {
        state.selectedNode = id;
        for (const [nid, g] of nodeEls) {
            g.querySelector('.box').setAttribute('stroke', nid === id ? state.colors.focus : state.colors.border);
            g.querySelector('.box').setAttribute('stroke-width', nid === id ? 2 : 1);
        }
    }

    function selectEdge(id) {
        const before = state.selectedEdge;
        state.selectedEdge = id;
        for (const eid of [before, id]) {
            const e = state.edges.find(x => x.id === eid);
            if (e) {
                const g = drawEdge(e);
                edgeEls.get(e.id).replaceWith(g);
                edgeEls.set(e.id, g);
            }
        }
        renderStatus();
    }

    function removeEdge() {
        const e = state.edges.find(x => x.id === state.selectedEdge);
        if (e && e.virtual) {
            vscode.postMessage({ type: 'removeRelation', index: e.index });
            state.selectedEdge = null;
        }
    }

    window.addEventListener('keydown', e => {
        if (e.key === 'Delete') {
            removeEdge();
        }
    });

    // ---------------------------------------------------------------- export

    /** The diagram as a standalone SVG document with its own background. */
    function svgText() {
        highlight(null);
        const sel = state.selectedEdge;
        if (sel) {
            selectEdge(null);
        }
        const b = bounds();
        const m = 20;
        const w = Math.ceil(b.x2 - b.x1 + 2 * m);
        const h = Math.ceil(b.y2 - b.y1 + 2 * m);
        const out = svgEl('svg', { xmlns: NS, width: w, height: h, viewBox: `0 0 ${w} ${h}` });
        out.append(defs.cloneNode(true), svgEl('rect', { width: w, height: h, fill: state.colors.background }));
        const g = svgEl('g', { transform: `translate(${m - b.x1},${m - b.y1})` });
        g.append(edgeLayer.cloneNode(true), nodeLayer.cloneNode(true));
        out.append(g);
        const text = new XMLSerializer().serializeToString(out);
        if (sel) {
            selectEdge(sel);
        }
        return { text, w, h };
    }

    function exportSvg() {
        vscode.postMessage({ type: 'export', format: 'svg', data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
            svgText().text });
    }

    function exportPng() {
        const { text, w, h } = svgText();
        const scale = Math.min(2, 16000 / Math.max(w, h));
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(w * scale);
            canvas.height = Math.round(h * scale);
            const ctx = canvas.getContext('2d');
            ctx.scale(scale, scale);
            ctx.drawImage(img, 0, 0);
            const data = canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
            vscode.postMessage({ type: 'export', format: 'png', data });
        };
        img.onerror = () => showError('The diagram could not be turned into a PNG.');
        img.src = 'data:image/svg+xml;base64,' + window.btoa(unescape(encodeURIComponent(text)));
    }

    function showError(text) {
        banner.textContent = text;
        banner.style.display = text ? '' : 'none';
    }

    // ---------------------------------------------------------------- messages

    async function show(msg, keepView) {
        state.nodes = msg.nodes;
        state.edges = msg.edges;
        state.title = msg.title;
        const keep = new Map(keepView ? state.pos : []);
        const keepRoutes = new Map(keepView ? state.routes : []);
        state.routes = new Map();
        for (const e of state.edges) {
            const r = keepRoutes.get(e.id) || (msg.routes || {})[e.id];
            if (r) {
                state.routes.set(e.id, r);
            }
        }
        state.pos = new Map();
        for (const n of state.nodes) {
            const p = keep.get(n.id) || msg.positions[n.id];
            if (p) {
                state.pos.set(n.id, { x: p.x, y: p.y });
            }
        }
        if (state.selectedEdge && !state.edges.some(e => e.id === state.selectedEdge)) {
            state.selectedEdge = null;
        }
        showError(null);
        try {
            await layout(false);
        } catch (err) {
            showError(`Layout failed: ${err && err.message}`);
        }
        drawAll();
        if (!keepView) {
            fit();
        }
    }

    window.addEventListener('message', e => {
        const msg = e.data;
        if (msg.type === 'init') {
            show(msg, false);
        } else if (msg.type === 'data') {
            show(msg, true);
        } else if (msg.type === 'error') {
            showError(msg.text);
        }
    });

    // theme switches change the colors written into the SVG
    new MutationObserver(() => {
        if (state.nodes.length) {
            drawAll();
        }
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

    vscode.postMessage({ type: 'ready' });
})();
