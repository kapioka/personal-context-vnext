import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { evaluateCases, evaluateTrace, readOnlyD1 } from '../tools/evaluate_retrieval.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stamp = '2026-10-01T00:00:00.000Z';

function fixture(path = ':memory:') {
  const db = new DatabaseSync(path);
  for (const name of readdirSync(join(root, 'migrations')).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(root, 'migrations', name), 'utf8'));
  }
  const event = db.prepare(`INSERT INTO events
    (event_id,source_type,source_key,captured_at,summary,evidence_basis,status,content_hash,created_at,updated_at)
    VALUES (?1,'test',?1,?2,?3,'user_authored','pending',?1,?2,?2)`);
  event.run('event:match', stamp, 'ベース 練習を再開');
  event.run('event:miss', stamp, '低音楽器の稽古を再開');
  const knowledge = db.prepare(`INSERT INTO knowledge
    (knowledge_id,kind,title,statement,status,content_hash,last_mutation_id,created_at,updated_at)
    VALUES (?1,'fact',?2,?3,'active',?1,?1,?4,?4)`);
  knowledge.run('knowledge:bass', 'ベース 練習', 'ベースの練習記録', '2020-01-01T00:00:00.000Z');
  knowledge.run('knowledge:hair', 'ヘアブラシ', '髪を整える', stamp);
  return db;
}

test('evaluates actual Knowledge and Daily candidate routes and exposes lexical misses', async () => {
  const db = fixture();
  try {
    const result = await evaluateCases(db, [
      { id: 'knowledge-hit', route: 'knowledge', query: 'ベース', expected_ids: ['knowledge:bass'] },
      { id: 'knowledge-miss', route: 'knowledge', query: '低音楽器', expected_ids: ['knowledge:bass'] },
      { id: 'daily-hit', route: 'daily', event_ids: ['event:match'], limit: 1, expected_ids: ['knowledge:bass'] },
      { id: 'daily-miss', route: 'daily', event_ids: ['event:miss'], limit: 1, expected_ids: ['knowledge:bass'] }
    ]);
    assert.deepEqual(result.cases.map(row => row.known_target_recall), [1, 0, 1, 0]);
    assert.equal(result.total.known_target_recall, 0.5);
    assert.equal(result.cases[3].recent_fallback, true);
    assert.equal(result.cases[3].direct_targets, 0);
    assert.ok(result.cases.every(row => row.first_read_queries > 0 && row.repeated_read_queries > 0));
    assert.ok(result.cases.every(row => row.same_snapshot_result));
    assert.ok(result.cases.every(row => row.first_response_bytes > 0 && row.repeated_response_bytes > 0));
    assert.equal(JSON.stringify(result).includes('低音楽器'), false);
  } finally { db.close(); }
});

test('separates direct Knowledge links from Daily candidate recall', async () => {
  const db = fixture();
  try {
    db.prepare(`INSERT INTO knowledge_sources (knowledge_id,event_id,created_at)
      VALUES ('knowledge:bass','event:miss',?1)`).run(stamp);
    const result = await evaluateCases(db, [
      { id: 'linked-miss', route: 'daily', event_ids: ['event:miss'], limit: 1, expected_ids: ['knowledge:bass'] }
    ]);
    assert.equal(result.cases[0].known_target_recall, 0);
    assert.equal(result.cases[0].direct_targets, 1);
  } finally { db.close(); }
});

test('reports supporting evidence misses separately from Knowledge hits', async () => {
  const db = fixture();
  try {
    for (let i = 0; i < 6; i++) {
      const id = `event:source:${i}`;
      db.prepare(`INSERT INTO events
        (event_id,source_type,source_key,captured_at,summary,evidence_basis,status,content_hash,created_at,updated_at)
        VALUES (?1,'test',?1,?2,'Evidence','user_authored','pending',?1,?2,?2)`).run(id, stamp);
      db.prepare(`INSERT INTO knowledge_sources (knowledge_id,event_id,created_at)
        VALUES ('knowledge:bass',?1,?2)`).run(id, stamp);
    }
    const result = await evaluateCases(db, [{
      id: 'source-coverage', route: 'knowledge', query: 'ベース', expected_ids: ['knowledge:bass'],
      expected_sources: ['event:source:0', 'event:source:5'].map(event_id => ({knowledge_id:'knowledge:bass', event_id}))
    }]);
    assert.equal(result.cases[0].found_targets, 1);
    assert.equal(result.cases[0].known_source_targets, 2);
    assert.equal(result.cases[0].found_source_targets, 1);
    assert.equal(JSON.stringify(result).includes('event:source:'), false);
  } finally { db.close(); }
});

test('rejects ineligible gold targets and mutation queries', async () => {
  const db = fixture();
  try {
    db.prepare("UPDATE knowledge SET sensitivity='restricted' WHERE knowledge_id='knowledge:bass'").run();
    await assert.rejects(evaluateCases(db, [
      { id: 'private', route: 'knowledge', query: 'ベース', expected_ids: ['knowledge:bass'] }
    ]), /outside the selected read scope/);
    assert.throws(() => readOnlyD1(db).prepare('DELETE FROM knowledge'), /non-read query/);
  } finally { db.close(); }
});

test('counts only comparable repeated Work calls with supplied byte sizes', () => {
  assert.deepEqual(evaluateTrace([
    { tool: 'get_context_packet', context_key: 'same-source-and-input', response_bytes: 900 },
    { tool: 'get_context_packet', context_key: 'same-source-and-input', response_bytes: 900 },
    { tool: 'get_context_packet', context_key: 'changed-source', response_bytes: 800 },
    { tool: 'get_context_packet' }
  ]), {
    calls: 4, comparable_calls: 3, repeated_calls: 1,
    reported_response_bytes: 2600, repeated_response_bytes: 900, unknown_byte_calls: 1
  });
});

test('CLI evaluates a read-only SQLite snapshot and redacted trace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-evaluation-'));
  try {
    const snapshot = join(dir, 'snapshot.sqlite');
    const db = fixture(snapshot);
    db.exec(`INSERT INTO knowledge
      (knowledge_id,kind,title,statement,status,content_hash,last_mutation_id,created_at,updated_at)
      VALUES ('knowledge:tuning','fact','チューニング','練習の前に調弦する','active','tuning','fixture','2026-10-01','2026-10-01');
      INSERT INTO knowledge_sources VALUES ('knowledge:tuning','event:match','supports','2026-10-01');
      INSERT INTO relations
      (relation_id,source_type,source_id,relation_type,target_type,target_id,status,content_hash,last_mutation_id,created_at,updated_at)
      VALUES ('relation:fixture','knowledge','knowledge:bass','related','knowledge','knowledge:tuning','confirmed',
        'fixture','fixture','2026-10-01','2026-10-01')`);
    db.close();
    const cases = join(dir, 'cases.json');
    const trace = join(dir, 'trace.json');
    writeFileSync(cases, JSON.stringify({ cases: [
      { id: 'query-1', route: 'knowledge', query: 'ベース', expected_ids: ['knowledge:bass', 'knowledge:tuning'],
        expected_sources: [{ knowledge_id: 'knowledge:tuning', event_id: 'event:match' }],
        expected_clues: [{ knowledge_id: 'knowledge:tuning', event_id: 'event:match', version: 1, text: '練習の前に調弦する' }] },
      { id: 'query-2', route: 'knowledge', query: 'ヘアブラシ', expected_ids: ['knowledge:hair'] }
    ] }));
    writeFileSync(trace, JSON.stringify({ calls: [
      { tool: 'get_context_packet', context_key: 'stable' },
      { tool: 'get_context_packet', context_key: 'stable' }
    ] }));
    const result = spawnSync(process.execPath, [join(root, 'tools/evaluate_retrieval.mjs'),
      '--snapshot', snapshot, '--cases', cases, '--trace', trace, '--compare-related'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.cases.map(row => row.known_target_recall), [0.5, 1]);
    assert.deepEqual(report.related.cases.map(row => row.known_target_recall), [1, 1]);
    assert.equal(report.cases[0].found_source_targets, 0);
    assert.equal(report.related.cases[0].found_source_targets, 1);
    assert.equal(report.total.clue_coverage.knowledge_not_returned, 1);
    assert.equal(report.related.total.clue_coverage.fully_covered_cases, 1);
    assert.equal(result.stdout.includes('練習の前に調弦する'), false);
    assert.ok(report.related.cases.every(row => row.first_read_queries === 1 && row.same_snapshot_result));
    assert.equal(report.trace.repeated_calls, 1);
    assert.equal(result.stdout.includes('ベース'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('measures the first missing stage on the actual Knowledge route without reporting clue text', async () => {
  const db = fixture();
  try {
    const front = '雨天時は中止する。';
    const tail = '屋内の場合のみ実施する。';
    const absent = '現地で追加受付しない。';
    const cross = '強風時は中止する。';
    db.prepare("UPDATE knowledge SET statement=?,version=2 WHERE knowledge_id='knowledge:bass'")
      .run(front + 'あ'.repeat(598 - front.length) + cross + tail);
    const event = db.prepare(`INSERT INTO events
      (event_id,source_type,source_key,captured_at,summary,evidence_basis,status,content_hash,created_at,updated_at)
      VALUES (?1,'test',?1,?2,'Synthetic evidence','user_authored','pending',?1,?2,?2)`);
    const link = db.prepare(`INSERT INTO knowledge_sources(knowledge_id,event_id,created_at)
      VALUES ('knowledge:bass',?1,?2)`);
    for (let i = 0; i < 6; i++) {
      const id = 'event:gold:' + i;
      event.run(id, stamp);
      link.run(id, stamp);
    }
    const clue = (text, source = 0) => ({knowledge_id:'knowledge:bass', event_id:'event:gold:' + source, version:2, text});
    const make = (id, query, expected_clues) => ({
      id, route:'knowledge', query, expected_ids:['knowledge:bass'], expected_clues,
      expected_sources:[...new Map(expected_clues.map(({knowledge_id,event_id}) =>
        [event_id, {knowledge_id,event_id}])).values()]
    });
    const cases = [
      make('complete', 'ベース', [clue(front)]),
      make('two-required', 'ベース', [clue(front), clue(tail)]),
      make('boundary', 'ベース', [clue(cross)]),
      make('save-gap', 'ベース', [clue(absent)]),
      make('source-cap', 'ベース', [clue(front,5)]),
      make('selection-gap', '語句不一致', [clue(front)])
    ];
    db.exec('PRAGMA query_only=ON');
    const report = await evaluateCases(db, cases);
    assert.deepEqual(report.cases.map(x => x.found_targets), [1,1,1,1,1,0]);
    assert.deepEqual(report.total.clue_coverage, {
      cases:6, fully_covered_cases:1, expected:7, missing_in_saved_statement:1,
      knowledge_not_returned:1, support_not_returned:1, missing_in_returned_statement:2, present:2
    });
    assert.ok(report.cases.every(x => x.first_read_queries === 1 && x.same_snapshot_result));
    assert.ok(report.cases.slice(0,4).every(x => x.found_source_targets === 1));
    for (const secret of [front, tail, absent, cross, 'knowledge:bass', 'event:gold:'])
      assert.equal(JSON.stringify(report).includes(secret), false);
    await assert.rejects(evaluateCases(db, [make('stale', 'ベース', [{...clue(front),version:1}])]), /version does not match/);
    await assert.rejects(evaluateCases(db, [make('unlinked', 'ベース', [clue(front,9)])]), /not a supporting link/);
    await assert.rejects(evaluateCases(db, [{...cases[0],expected_clues:[clue(front),clue(front)]}]), /unique text markers/);
    await assert.rejects(evaluateCases(db, [{...cases[0],route:'daily',event_ids:['event:match'],expected_sources:undefined}]), /expected_clues/);
  } finally { db.close(); }
});
