#!/usr/bin/env node

// Read-only, one-shot evaluation. No runtime counters or personal-data reports.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getContextPacket } from '../src/context/service.js';
import { getRelatedContext } from '../src/daily-review/service.js';

const byteLength = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 200;

export function readOnlyD1(sqlite) {
  const stats = { queries: 0 };
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    async all() {
      stats.queries++;
      return { results: sqlite.prepare(sql).all(...args) };
    },
    async first(column) {
      stats.queries++;
      const row = sqlite.prepare(sql).get(...args) ?? null;
      return column && row ? row[column] : row;
    }
  });
  return {
    stats,
    prepare(sql) {
      if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new Error('Evaluation attempted a non-read query');
      return statement(sql);
    },
    async batch(statements) { return Promise.all(statements.map(item => item.all())); }
  };
}

function validateCase(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || !validId(item.id))
    throw new Error(`Case ${index + 1} needs a short id`);
  if (!['knowledge', 'daily'].includes(item.route)) throw new Error(`${item.id}: invalid route`);
  if (!Array.isArray(item.expected_ids) || !item.expected_ids.length ||
      item.expected_ids.some(id => !validId(id)) || new Set(item.expected_ids).size !== item.expected_ids.length)
    throw new Error(`${item.id}: expected_ids must be nonempty and unique`);
  if (item.route === 'knowledge' &&
      (typeof item.query !== 'string' || !item.query.trim() || item.query.length > 200 ||
       (item.mode !== undefined && !['normal', 'low_load'].includes(item.mode)) ||
       (item.sensitivity !== undefined && !['normal', 'sensitive'].includes(item.sensitivity))))
    throw new Error(`${item.id}: invalid knowledge query or sensitivity`);
  if (item.route === 'daily' &&
      (!Array.isArray(item.event_ids) || !item.event_ids.length || item.event_ids.length > 5 ||
       item.event_ids.some(id => !validId(id)) || new Set(item.event_ids).size !== item.event_ids.length))
    throw new Error(`${item.id}: event_ids must contain 1–5 unique IDs`);
  if (item.limit !== undefined && (item.route !== 'daily' || !Number.isInteger(item.limit) ||
      item.limit < 1 || item.limit > 50))
    throw new Error(`${item.id}: daily limit must be 1–50`);
  if (item.expected_sources !== undefined &&
      (item.route !== 'knowledge' || !Array.isArray(item.expected_sources) ||
       !item.expected_sources.length || item.expected_sources.length > 20 ||
       item.expected_sources.some(pair => !pair || !item.expected_ids.includes(pair.knowledge_id) || !validId(pair.event_id)) ||
       new Set(item.expected_sources.map(pair => JSON.stringify([pair.knowledge_id, pair.event_id]))).size !== item.expected_sources.length))
    throw new Error(`${item.id}: expected_sources must contain 1–20 unique Knowledge/Event pairs for expected_ids`);
  if (item.expected_clues !== undefined &&
      (item.route !== 'knowledge' || !Array.isArray(item.expected_clues) ||
       !item.expected_clues.length || item.expected_clues.length > 20 ||
       item.expected_clues.some(clue => !clue ||
         !Number.isSafeInteger(clue.version) || clue.version < 1 ||
         typeof clue.text !== 'string' || !clue.text.trim() || clue.text.length > 200 ||
         !item.expected_sources?.some(pair => pair.knowledge_id === clue.knowledge_id && pair.event_id === clue.event_id)) ||
       new Set(item.expected_clues.map(clue => JSON.stringify([clue.knowledge_id, clue.text]))).size !== item.expected_clues.length))
    throw new Error(`${item.id}: expected_clues must contain 1–20 unique text markers with a reviewed version and supporting pair`);
  return item;
}

function checkGold(sqlite, item) {
  for (const id of item.expected_ids) {
    const row = sqlite.prepare('SELECT status,sensitivity FROM knowledge WHERE knowledge_id=?').get(id);
    const permitted = item.route === 'knowledge' ? (item.sensitivity ?? 'normal') : 'sensitive';
    if (!row || !['active', 'candidate', 'needs_review'].includes(row.status) ||
        row.sensitivity === 'restricted' || (permitted === 'normal' && row.sensitivity !== 'normal'))
      throw new Error(`${item.id}: gold target is absent or outside the selected read scope`);
  }
  if (item.route === 'daily') for (const id of item.event_ids) {
    const row = sqlite.prepare('SELECT sensitivity FROM events WHERE event_id=?').get(id);
    if (!row || row.sensitivity === 'restricted')
      throw new Error(`${item.id}: source Event is absent or restricted`);
  }
  for (const {knowledge_id, event_id} of item.expected_sources ?? []) {
    const source = sqlite.prepare(`SELECT e.sensitivity FROM knowledge_sources s
      JOIN events e ON e.event_id=s.event_id WHERE s.knowledge_id=? AND s.event_id=? AND s.relation='supports'`)
      .get(knowledge_id, event_id);
    if (!source || source.sensitivity === 'restricted' ||
        ((item.sensitivity ?? 'normal') === 'normal' && source.sensitivity !== 'normal'))
      throw new Error(`${item.id}: gold source is outside the selected read scope or is not a supporting link`);
  }
}

const clueStages = ['missing_in_saved_statement', 'knowledge_not_returned',
  'support_not_returned', 'missing_in_returned_statement', 'present'];

function prepareClues(sqlite, item) {
  if (!item.expected_clues) return null;
  const read = sqlite.prepare('SELECT statement,version FROM knowledge WHERE knowledge_id=?');
  return item.expected_clues.map(clue => {
    const row = read.get(clue.knowledge_id);
    if (row?.version !== clue.version)
      throw new Error(`${item.id}: clue version does not match reviewed snapshot`);
    return { ...clue, saved: row.statement.includes(clue.text) };
  });
}

function summarizeClues(clues, packet) {
  const counts = Object.fromEntries(clueStages.map(stage => [stage, 0]));
  for (const clue of clues) {
    const row = packet.knowledge.find(item => item.knowledge_id === clue.knowledge_id && item.version === clue.version);
    const stage = !clue.saved ? 'missing_in_saved_statement' :
      !row ? 'knowledge_not_returned' :
      !row.sources.some(source => source.event_id === clue.event_id && source.relation === 'supports') ? 'support_not_returned' :
      !row.statement.includes(clue.text) ? 'missing_in_returned_statement' : 'present';
    counts[stage]++;
  }
  return { expected: clues.length, ...counts, all_present: counts.present === clues.length };
}

async function fetchCase(db, item, related) {
  if (item.route === 'knowledge') {
    const packet = await getContextPacket(db, {
      target_type: 'knowledge', query: item.query, sensitivity: item.sensitivity ?? 'normal',
      mode: item.mode ?? 'normal', ...(related ? { related: 'one_hop' } : {})
    }, { relatedKnowledgeEnabled: related });
    return {
      ids: packet.knowledge.map(row => row.knowledge_id),
      response: packet,
      truncated: packet.bounds.has_more || packet.omitted.knowledge > 0
    };
  }
  const context = await getRelatedContext(db, { event_ids: item.event_ids, limit: item.limit ?? 20 });
  const direct = context.directly_related.knowledge.map(row => row.knowledge_id);
  const recent = context.recent_context.knowledge.map(row => row.knowledge_id);
  return {
    ids: recent,
    direct_ids: direct,
    response: context,
    fallback: context.bounds.knowledge_retrieval === 'recent_fallback_no_lexical_match'
  };
}

export async function evaluateCases(sqlite, cases, { related = false } = {}) {
  if (!Array.isArray(cases) || !cases.length || cases.length > 20)
    throw new Error('Provide 1–20 reviewed cases');
  const ids = new Set(), rows = [];
  for (const [index, raw] of cases.entries()) {
    const item = validateCase(raw, index);
    if (ids.has(item.id)) throw new Error(`Duplicate case id: ${item.id}`);
    ids.add(item.id);
    checkGold(sqlite, item);
    const clues = prepareClues(sqlite, item);
    const db = readOnlyD1(sqlite);
    const first = await fetchCase(db, item, related);
    const firstQueries = db.stats.queries;
    const second = await fetchCase(db, item, related);
    const repeatedQueries = db.stats.queries - firstQueries;
    // A snapshot is fixed for the two reads; volatile retrieval timestamps are excluded.
    const stable = response => JSON.stringify(response, (key, value) => key === 'retrieved_at' ? null : value);
    const found = item.expected_ids.filter(id => first.ids.includes(id));
    const expectedSources = item.expected_sources ?? [];
    const foundSources = expectedSources.filter(({knowledge_id, event_id}) =>
      first.response.knowledge.some(row => row.knowledge_id === knowledge_id &&
        row.sources.some(source => source.event_id === event_id && source.relation === 'supports')));
    rows.push({
      id: item.id, route: item.route, known_targets: item.expected_ids.length,
      found_targets: found.length, known_target_recall: found.length / item.expected_ids.length,
      ...(expectedSources.length ? { known_source_targets: expectedSources.length, found_source_targets: foundSources.length } : {}),
      ...(clues ? { clue_coverage: summarizeClues(clues, first.response) } : {}),
      returned_candidates: first.ids.length,
      ...(item.route === 'daily' ? {
        direct_targets: item.expected_ids.filter(id => first.direct_ids.includes(id)).length,
        recent_fallback: first.fallback
      } : { truncated: first.truncated }),
      first_read_queries: firstQueries, repeated_read_queries: repeatedQueries,
      first_response_bytes: byteLength(first.response), repeated_response_bytes: byteLength(second.response),
      same_snapshot_result: stable(first.response) === stable(second.response)
    });
  }
  const sum = key => rows.reduce((total, row) => total + row[key], 0);
  const measured = rows.filter(row => row.clue_coverage);
  const clueTotals = measured.length ? {
    cases: measured.length,
    fully_covered_cases: measured.filter(row => row.clue_coverage.all_present).length,
    ...Object.fromEntries(['expected', ...clueStages].map(key =>
      [key, measured.reduce((total, row) => total + row.clue_coverage[key], 0)]))
  } : null;
  return {
    scope: 'Known-target recall on manually reviewed cases, not corpus-wide recall or precision',
    cases: rows,
    total: { cases: rows.length, known_targets: sum('known_targets'), found_targets: sum('found_targets'),
      known_target_recall: sum('found_targets') / sum('known_targets'),
      ...(clueTotals ? { clue_coverage: clueTotals } : {}),
      first_read_queries: sum('first_read_queries'), repeated_read_queries: sum('repeated_read_queries'),
      first_response_bytes: sum('first_response_bytes'), repeated_response_bytes: sum('repeated_response_bytes') }
  };
}

export function evaluateTrace(calls) {
  if (!Array.isArray(calls) || calls.length > 100) throw new Error('Trace requires at most 100 calls');
  const seen = new Set();
  const result = { calls: calls.length, comparable_calls: 0, repeated_calls: 0,
    reported_response_bytes: 0, repeated_response_bytes: 0, unknown_byte_calls: 0 };
  for (const call of calls) {
    if (!call || !validId(call.tool) ||
        (call.context_key !== undefined && !validId(call.context_key)) ||
        (call.response_bytes !== undefined && (!Number.isSafeInteger(call.response_bytes) || call.response_bytes < 0)))
      throw new Error('Invalid redacted trace entry');
    const comparable = Boolean(call.context_key);
    const key = JSON.stringify([call.tool, call.context_key]);
    const repeated = comparable && seen.has(key);
    if (comparable) { result.comparable_calls++; seen.add(key); }
    if (repeated) result.repeated_calls++;
    if (call.response_bytes === undefined) result.unknown_byte_calls++;
    else {
      result.reported_response_bytes += call.response_bytes;
      if (repeated) result.repeated_response_bytes += call.response_bytes;
    }
  }
  return result;
}

function argumentsFor(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--compare-related' && !args[key]) {
      args[key] = true;
      continue;
    }
    if (!['--snapshot', '--cases', '--trace'].includes(key) || !argv[i + 1] || args[key])
      throw new Error('Usage: node tools/evaluate_retrieval.mjs --snapshot export.sql|copy.sqlite --cases cases.json [--trace redacted-calls.json] [--compare-related]');
    args[key] = argv[++i];
  }
  if (!args['--snapshot'] || !args['--cases']) throw new Error('Snapshot and cases are required');
  return args;
}

async function main(argv) {
  const args = argumentsFor(argv);
  const source = args['--snapshot'];
  const sqlite = source.endsWith('.sql') ? new DatabaseSync(':memory:') :
    new DatabaseSync(source, { readOnly: true });
  try {
    if (source.endsWith('.sql')) sqlite.exec(readFileSync(source, 'utf8'));
    sqlite.exec('PRAGMA query_only=ON');
    const cases = JSON.parse(readFileSync(args['--cases'], 'utf8')).cases;
    const evaluation = await evaluateCases(sqlite, cases);
    if (args['--compare-related']) {
      const knowledgeCases = cases.filter(item => item.route === 'knowledge');
      if (!knowledgeCases.length) throw new Error('Related Knowledge comparison requires at least one Knowledge case');
      evaluation.related = await evaluateCases(sqlite, knowledgeCases, { related: true });
    }
    if (args['--trace']) evaluation.trace = evaluateTrace(JSON.parse(readFileSync(args['--trace'], 'utf8')).calls);
    process.stdout.write(JSON.stringify(evaluation, null, 2) + '\n');
  } finally { sqlite.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
