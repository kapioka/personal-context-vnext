import { stableJson } from './utils.js';

// Internal, fixed-table creation builders supply the SQL identifiers. All domain
// values are bound JSON, so maximum-size additions do not consume one query per
// source or exceed D1's bind limit. No client-provided SQL reaches this helper.
export function insertRows(db, table, columns, rows) {
  if (!rows.length) return [];
  return [db.prepare(`INSERT INTO ${table} (${columns.join(',')})
    SELECT ${columns.map((_, i) => `json_extract(value,'$[${i}]')`).join(',')}
    FROM json_each(?1)`).bind(stableJson(rows))];
}
