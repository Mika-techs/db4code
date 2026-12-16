'use strict';
// Query plans as a tree for the visual Explain: MySQL / MariaDB `EXPLAIN FORMAT=JSON` and PostgreSQL
// `EXPLAIN (FORMAT JSON)` turned into the same node shape. The readers are tolerant: keys they do not know become
// properties or child nodes, so newer server versions still show something sensible.

/**
 * @typedef {object} PlanNode
 * @property {string} label
 * @property {string} [detail]   the most telling extra (condition, key), one line
 * @property {number|null} cost  cumulative cost as the server estimates it
 * @property {string|null} rows  estimated (or actual) rows, as the server's text
 * @property {boolean} warn      full scan, file sort or temporary table
 * @property {[string, string][]} props  every scalar property, for the tooltip
 * @property {PlanNode[]} children
 */

function num(v) {
    if (v === undefined || v === null || v === '') {
        return null;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function text(v) {
    return v === undefined || v === null ? null : String(v);
}

function humanize(key) {
    const s = String(key).replace(/_/g, ' ');
    return s[0].toUpperCase() + s.slice(1);
}

function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function scalarText(v) {
    if (Array.isArray(v)) {
        return v.every(x => !x || typeof x !== 'object') ? v.join(', ') : null;
    }
    return v !== null && typeof v === 'object' ? null : String(v);
}

/** Scalar properties of an object; `cost_info` is flattened into it. */
function scalarProps(obj) {
    const props = [];
    for (const [k, v] of Object.entries(obj)) {
        if (k === 'cost_info' && isObject(v)) {
            for (const [ck, cv] of Object.entries(v)) {
                props.push([ck, String(cv)]);
            }
            continue;
        }
        const t = scalarText(v);
        if (t !== null) {
            props.push([k, t]);
        }
    }
    return props;
}

function maxCost(node) {
    return Math.max(node.cost || 0, ...node.children.map(maxCost));
}

// ---------------------------------------------------------------- MySQL / MariaDB

const MYSQL_COST_KEYS = ['query_cost', 'prefix_cost', 'sort_cost', 'read_cost'];

function mysqlCost(obj) {
    const c = isObject(obj.cost_info) ? obj.cost_info : {};
    for (const k of MYSQL_COST_KEYS) {
        if (num(c[k]) !== null) {
            return num(c[k]);
        }
    }
    // explain_json_format_version 2 (MySQL 9)
    return num(obj.estimated_total_cost);
}

function mysqlRows(obj) {
    return text(obj.rows_examined_per_scan ?? obj.rows ?? obj.estimated_rows ?? obj.rows_produced_per_join);
}

/** One node for an object under `key`; objects and arrays inside it become children. */
function mysqlNode(key, obj, extraProps) {
    let label;
    let detail = null;
    let warn = false;
    if (typeof obj.operation === 'string') {
        // format version 2: every node says what it does
        label = obj.operation;
        warn = /^Table scan\b/i.test(obj.operation) || /\btemporary\b|\bsort\b/i.test(obj.operation);
        detail = text(obj.condition);
    } else if (key === 'table') {
        const access = obj.access_type ? ` (${obj.access_type})` : '';
        label = `${obj.table_name || 'table'}${access}`;
        const keyText = obj.key ? `key ${obj.key}` : '';
        detail = [keyText, obj.attached_condition ? `where ${obj.attached_condition}` : ''].filter(Boolean)
            .join('; ') || null;
        warn = obj.access_type === 'ALL';
    } else if (key === 'query_block') {
        label = `Query block${obj.select_id !== undefined ? ' #' + obj.select_id : ''}`;
        detail = text(obj.message);
    } else {
        label = humanize(key);
    }
    if (obj.using_filesort === true || obj.using_temporary_table === true) {
        warn = true;
    }
    const children = [];
    for (const [k, v] of Object.entries(obj)) {
        if (k === 'cost_info') {
            continue;
        }
        if (isObject(v)) {
            children.push(mysqlNode(k, v));
        } else if (Array.isArray(v) && v.some(isObject)) {
            const items = v.filter(isObject).map(item => mysqlItem(k, item));
            // a list of steps (nested loop, union parts) gets a node of its own; `inputs` are plain children
            if (k === 'inputs' || items.length === 1) {
                children.push(...items);
            } else {
                children.push({ label: humanize(k), detail: null, cost: null, rows: null, warn: false, props: [],
                    children: items });
            }
        }
    }
    return {
        label, detail, cost: mysqlCost(obj), rows: mysqlRows(obj), warn,
        props: [...(extraProps || []), ...scalarProps(obj)], children,
    };
}

/** An array element: `{table: {…}}` and `{dependent: true, query_block: {…}}` wrap the node in one key. */
function mysqlItem(key, item) {
    const objectKeys = Object.keys(item).filter(k => isObject(item[k]));
    if (objectKeys.length === 1 && typeof item.operation !== 'string') {
        const inner = objectKeys[0];
        const rest = Object.fromEntries(Object.entries(item).filter(([k]) => k !== inner));
        return mysqlNode(inner, item[inner], scalarProps(rest));
    }
    return mysqlNode(key.replace(/s$/, ''), item);
}

/** @returns {{root: PlanNode, maxCost: number}} */
function parseMysqlPlan(json) {
    const obj = JSON.parse(json);
    if (!isObject(obj)) {
        throw new Error('The server returned no plan.');
    }
    const root = obj.query_block ? mysqlNode('query_block', obj.query_block) : mysqlNode('plan', obj);
    return { root, maxCost: maxCost(root) };
}

// ---------------------------------------------------------------- PostgreSQL

function pgNode(plan) {
    const type = plan['Node Type'] || 'Plan';
    let label = type;
    if (plan['Relation Name']) {
        label += ` on ${plan['Relation Name']}`;
        if (plan.Alias && plan.Alias !== plan['Relation Name']) {
            label += ` ${plan.Alias}`;
        }
    } else if (plan['CTE Name']) {
        label += ` on ${plan['CTE Name']}`;
    } else if (plan['Function Name']) {
        label += ` on ${plan['Function Name']}`;
    }
    if (plan['Index Name']) {
        label += ` using ${plan['Index Name']}`;
    }
    const cond = plan['Index Cond'] || plan['Hash Cond'] || plan['Merge Cond'] || plan['Join Filter'] ||
        plan.Filter || plan['Recheck Cond'];
    const sortKey = plan['Sort Key'] ? `by ${[].concat(plan['Sort Key']).join(', ')}` : null;
    const actual = plan['Actual Rows'];
    return {
        label,
        detail: text(cond) || sortKey,
        cost: num(plan['Total Cost']),
        rows: text(actual !== undefined ? actual : plan['Plan Rows']),
        warn: type === 'Seq Scan' || (type === 'Sort' && /Disk/i.test(String(plan['Sort Space Type'] || ''))),
        props: Object.entries(plan).filter(([k]) => k !== 'Plans').map(([k, v]) => [k, scalarText(v)])
            .filter(([, v]) => v !== null),
        children: (plan.Plans || []).map(pgNode),
    };
}

/** @returns {{root: PlanNode, maxCost: number}} */
function parsePgPlan(json) {
    const parsed = JSON.parse(json);
    const top = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!isObject(top) || !isObject(top.Plan)) {
        throw new Error('The server returned no plan.');
    }
    const root = pgNode(top.Plan);
    for (const k of ['Planning Time', 'Execution Time']) {
        if (top[k] !== undefined) {
            root.props.push([k, `${top[k]} ms`]);
        }
    }
    return { root, maxCost: maxCost(root) };
}

module.exports = { parseMysqlPlan, parsePgPlan };
