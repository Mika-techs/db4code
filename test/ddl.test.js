'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/dialect/mysql');

const B = '`';
const q = s => s.replace(/~/g, B); // write ~ for backticks

function col(name, o = {}) {
    return { id: 'c:' + name, name, type: 'int', nullable: true, defaultSql: null, autoIncrement: false,
        onUpdate: null, invisible: false, comment: '', collation: null, generated: null, ...o };
}

function base() {
    return {
        schema: 's', name: 't', isNew: false, engine: 'InnoDB', collation: 'utf8mb4_0900_ai_ci', comment: '',
        columns: [
            col('id', { nullable: false, autoIncrement: true }),
            col('name', { type: 'varchar(20)', collation: 'utf8mb4_bin', defaultSql: "'it''s'" }),
            col('pid'),
            col('g', { generated: '(`id` * 2)' }),
            col('ts', { type: 'timestamp', defaultSql: 'CURRENT_TIMESTAMP', onUpdate: 'CURRENT_TIMESTAMP' }),
        ],
        indexes: [
            { id: 'i:PRIMARY', name: 'PRIMARY', kind: 'primary', parts: 'id', comment: '', editable: true },
            { id: 'i:ix_name', name: 'ix_name', kind: 'index', parts: 'name(10)', comment: '', editable: true },
            { id: 'i:ix_expr', name: 'ix_expr', kind: 'index', parts: '(expression)', comment: '', editable: false },
        ],
        foreignKeys: [{ id: 'f:fk_p', name: 'fk_p', columns: 'pid', refTable: 't', refColumns: 'id',
            onUpdate: 'RESTRICT', onDelete: 'CASCADE' }],
    };
}

const copy = x => JSON.parse(JSON.stringify(x));
const sql = (orig, model) => {
    const r = d.designStatements(orig, model);
    assert.deepStrictEqual(r.errors, []);
    return r.statements.map(s => s.sql);
};

test('nothing changed, nothing to run', () => {
    assert.deepStrictEqual(sql(base(), base()), []);
});

test('rename only uses RENAME COLUMN; a changed definition MODIFY or CHANGE with the full definition', () => {
    const m = copy(base());
    m.columns[1].name = 'title';
    assert.deepStrictEqual(sql(base(), m), [q('ALTER TABLE ~s~.~t~\n    RENAME COLUMN ~name~ TO ~title~')]);
    m.columns[1].nullable = false;
    assert.deepStrictEqual(sql(base(), m), [q("ALTER TABLE ~s~.~t~\n    CHANGE COLUMN ~name~ ~title~ varchar(20) " +
        "COLLATE utf8mb4_bin NOT NULL DEFAULT 'it''s'")]);
    const m2 = copy(base());
    m2.columns[4].comment = 'changed at';
    assert.deepStrictEqual(sql(base(), m2), [q('ALTER TABLE ~s~.~t~\n    MODIFY COLUMN ~ts~ timestamp NULL ' +
        "DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'changed at'")]);
});

test('new columns are placed after the column before them; dropped ones go', () => {
    const m = copy(base());
    m.columns.splice(0, 0, col('first', { id: 'new:1' }));
    m.columns.splice(2, 0, col('mid', { id: 'new:2', type: 'decimal(10,2)', nullable: false, defaultSql: '0' }));
    m.columns = m.columns.filter(c => c.name !== 'ts');
    assert.deepStrictEqual(sql(base(), m), [q('ALTER TABLE ~s~.~t~\n    DROP COLUMN ~ts~,\n' +
        '    ADD COLUMN ~first~ int NULL FIRST,\n' +
        '    ADD COLUMN ~mid~ decimal(10,2) NOT NULL DEFAULT 0 AFTER ~id~')]);
});

test('indexes: rename, rebuild, primary key, expression indexes stay', () => {
    const m = copy(base());
    m.indexes[1].name = 'ix_title';
    assert.deepStrictEqual(sql(base(), m), [q('ALTER TABLE ~s~.~t~\n    RENAME INDEX ~ix_name~ TO ~ix_title~')]);
    m.indexes[1].parts = 'name, pid DESC';
    m.indexes[0].parts = 'id, pid';
    m.indexes.push({ id: 'new:1', name: 'uq', kind: 'unique', parts: 'pid', comment: 'one', editable: true });
    assert.deepStrictEqual(sql(base(), m), [q('ALTER TABLE ~s~.~t~\n    DROP PRIMARY KEY,\n' +
        '    DROP INDEX ~ix_name~,\n    ADD PRIMARY KEY (~id~, ~pid~),\n' +
        '    ADD INDEX ~ix_title~ (~name~, ~pid~ DESC),\n' +
        "    ADD UNIQUE INDEX ~uq~ (~pid~) COMMENT 'one'")]);
    const dropExpr = copy(base());
    dropExpr.indexes.pop();
    assert.deepStrictEqual(sql(base(), dropExpr), [q('ALTER TABLE ~s~.~t~\n    DROP INDEX ~ix_expr~')]);
});

test('foreign keys are dropped first and added last, around the other changes', () => {
    const m = copy(base());
    m.foreignKeys[0].onDelete = 'SET NULL';
    m.columns[2].type = 'bigint';
    assert.deepStrictEqual(sql(base(), m), [
        q('ALTER TABLE ~s~.~t~\n    DROP FOREIGN KEY ~fk_p~'),
        q('ALTER TABLE ~s~.~t~\n    MODIFY COLUMN ~pid~ bigint NULL'),
        q('ALTER TABLE ~s~.~t~\n    ADD CONSTRAINT ~fk_p~ FOREIGN KEY (~pid~) REFERENCES ~s~.~t~ (~id~) ' +
            'ON DELETE SET NULL ON UPDATE RESTRICT'),
    ]);
});

test('options and renaming the table', () => {
    const m = copy(base());
    m.comment = 'Tarife';
    m.engine = 'MyISAM';
    m.name = 'tarif';
    m.foreignKeys.push({ id: 'new:1', name: 'fk_o', columns: 'pid', refTable: 'other.p', refColumns: 'id',
        onUpdate: 'NO ACTION', onDelete: 'RESTRICT' });
    assert.deepStrictEqual(sql(base(), m), [
        q("ALTER TABLE ~s~.~t~\n    ENGINE = MyISAM,\n    COMMENT = 'Tarife',\n    RENAME TO ~s~.~tarif~"),
        q('ALTER TABLE ~s~.~tarif~\n    ADD CONSTRAINT ~fk_o~ FOREIGN KEY (~pid~) REFERENCES ~other~.~p~ (~id~) ' +
            'ON DELETE RESTRICT ON UPDATE NO ACTION'),
    ]);
});

test('generated columns can be renamed but not redefined', () => {
    const m = copy(base());
    m.columns[3].name = 'g2';
    assert.deepStrictEqual(sql(base(), m), [q('ALTER TABLE ~s~.~t~\n    RENAME COLUMN ~g~ TO ~g2~')]);
    m.columns[3].comment = 'x';
    assert.match(d.designStatements(base(), m).errors[0], /generated column/);
});

test('mistakes are reported before anything is generated', () => {
    const m = copy(base());
    m.columns.push(col('ID', { id: 'new:1' }));
    m.columns.push(col('', { id: 'new:2' }));
    m.indexes.push({ id: 'new:3', name: 'bad', kind: 'index', parts: 'nope, id(x)', comment: '', editable: true });
    m.foreignKeys.push({ id: 'new:4', name: 'fk2', columns: 'id, pid', refTable: 't', refColumns: 'id',
        onUpdate: 'RESTRICT', onDelete: 'CASCADE' });
    const r = d.designStatements(base(), m);
    assert.deepStrictEqual(r.statements, []);
    assert.deepStrictEqual(r.errors, ['Column ID appears twice.', 'A column has no name.',
        'Index bad: "id(x)" is not a column (name, name(length) or name DESC).',
        'Foreign key fk2: 2 column(s) cannot reference 1.']);
});

test('CREATE TABLE for a new table', () => {
    const m = d.newTableModel('s');
    m.name = 'neu';
    m.columns.push(col('name', { id: 'new:9', type: 'varchar(50)', nullable: false, comment: 'Name' }));
    m.indexes.push({ id: 'new:10', name: 'uq_name', kind: 'unique', parts: 'name', comment: '', editable: true });
    m.comment = 'neu';
    assert.deepStrictEqual(sql(null, m), [q('CREATE TABLE ~s~.~neu~ (\n    ~id~ int NOT NULL AUTO_INCREMENT,\n' +
        "    ~name~ varchar(50) NOT NULL COMMENT 'Name',\n    PRIMARY KEY (~id~),\n" +
        "    UNIQUE INDEX ~uq_name~ (~name~)\n) COMMENT = 'neu'")]);
});

test('drop and truncate name the object', () => {
    assert.strictEqual(d.dropStatement('table', 's', 't'), q('DROP TABLE ~s~.~t~'));
    assert.strictEqual(d.dropStatement('procedure', 's', 'p'), q('DROP PROCEDURE ~s~.~p~'));
    assert.strictEqual(d.dropStatement('schema', 's'), q('DROP DATABASE ~s~'));
    assert.strictEqual(d.truncateStatement('s', 't'), q('TRUNCATE TABLE ~s~.~t~'));
    assert.throws(() => d.dropStatement('column', 's', 'c'));
});

test('COLLATE only where it differs from the table, or when the table collation changes', () => {
    const o = copy(base());
    o.columns[1].collation = o.collation;
    const m = copy(o);
    m.columns[1].nullable = false;
    assert.doesNotMatch(sql(o, m)[0], /COLLATE/);
    m.collation = 'utf8mb4_bin';
    assert.match(sql(o, m)[0], /varchar\(20\) COLLATE utf8mb4_0900_ai_ci NOT NULL/);
});
