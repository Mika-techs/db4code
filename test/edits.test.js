'use strict';
// The pending-changes model of media/edits.js, shared by the table editor and editable console results. Runs in
// plain Node with a stand-in grid; the DOM parts (preview dialog) are not used here.
const test = require('node:test');
const assert = require('node:assert');
require('../media/edits');

const { Editor, DEF } = globalThis.DbEdits;

function fakeGrid(sel) {
    return {
        cursor: sel ? { r: sel.rows[0], c: sel.cols[0] } : null,
        selection: () => sel,
        select(r, c) {
            this.cursor = { r, c };
        },
        focus() {},
        invalidate() {},
    };
}

function editor(cols, keyCols, sel) {
    const notices = [];
    const ed = new Editor(fakeGrid(sel), { changed: () => {}, notice: t => notices.push(t), openValue: () => {},
        submit: () => {} });
    ed.configure({ cols, keyCols, editable: true });
    ed.notices = notices;
    return ed;
}

// result columns: nr (alias of id), label (name), computed x
const COLS = [{ source: 'id', editKind: 'text', autoIncrement: true }, { source: 'name', editKind: 'text' }, null];

test('updates name table columns by source and identify rows by the original key', () => {
    const ed = editor(COLS, ['id'], { rows: [0], cols: [1] });
    ed.append([['1', 'a', '9'], ['2', 'b', '9']]);
    ed.setCell(ed.rows[0], 1, 'z');
    ed.setCell(ed.rows[1], 1, 'b'); // unchanged value: no change
    assert.deepStrictEqual(ed.changes(), [{ rowId: 1, row: 1, kind: 'update', key: { id: '1' },
        values: { name: 'z' } }]);
});

test('NULL is not set on computed columns; new rows write only table columns', () => {
    const ed = editor(COLS, ['id'], { rows: [0], cols: [0, 1, 2] });
    ed.append([['1', 'a', '9']]);
    ed.setSelected(null);
    assert.deepStrictEqual(ed.changes()[0].values, { id: null, name: null });
    ed.revertAll();
    ed.addRow();
    assert.deepStrictEqual(ed.changes(), [{ rowId: 2, row: 2, kind: 'insert', values: { id: DEF, name: DEF } }]);
});

test('Delete marks loaded rows, a second Delete takes the mark away', () => {
    const ed = editor(COLS, ['id'], { rows: [0], cols: [0] });
    ed.append([['1', 'a', '9']]);
    ed.deleteRows();
    assert.deepStrictEqual(ed.changes(), [{ rowId: 1, row: 1, kind: 'delete', key: { id: '1' } }]);
    ed.deleteRows();
    assert.deepStrictEqual(ed.changes(), []);
});

test('rows loaded later go before new rows', () => {
    const ed = editor(COLS, ['id'], null);
    ed.append([['1', 'a', '9']]);
    ed.addRow();
    assert.strictEqual(ed.append([['2', 'b', '9']]), false);
    assert.deepStrictEqual(ed.view.map(r => r[0]), ['1', '2', DEF]);
});

test('pasted TSV skips computed columns; a read-only editor explains why', () => {
    const ed = editor(COLS, ['id'], { rows: [0], cols: [1] });
    ed.append([['1', 'a', '9'], ['2', 'b', '9']]);
    ed.grid.cursor = { r: 0, c: 1 };
    ed.paste('x\ty\nu\tv');
    assert.deepStrictEqual(ed.view.map(r => r.slice()), [['1', 'x', '9'], ['2', 'u', '9']]);
    ed.configure({ cols: COLS, keyCols: ['id'], editable: false, reason: 'Read-only: because' });
    ed.addRow();
    assert.deepStrictEqual(ed.notices, ['Read-only: because']);
});
