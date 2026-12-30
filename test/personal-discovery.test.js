import test from 'node:test';
import assert from 'node:assert/strict';
import { selectDiscoveries } from '../tools/discovery/select.mjs';

const at = '2026-12-01T03:00:00Z';
const source = (reference='github:demo/repo/pull/1') => ({reference, checked_at:at, fact:'試験記録を確認'});
const item = (key, override={}) => ({
  key, title:'新しい使い方', novelty:'既存処理にない横展開', effect:'同じチェックを一度で済ませる',
  claim:'別作業にも応用できる見込み', next_step:'架空の例で1件試す', confidence:'hypothesis',
  action_mode:'read_only_check', novelty_check:'distinct', policy_check:'clear',
  sources:[source()], domains:['development'], ...override
});

test('new cross-domain use ranks first; at most two, not an automatic task',()=>{
  const candidates=[item('c'),item('b'),item('a',{domains:['development','creative'],sources:[source(),source('activity:demo')]})];
  const out=selectDiscoveries({candidates});
  assert.deepEqual(out.map(x=>x.key),['a','b']);
  assert.equal(out[0].confidence,'hypothesis');
  assert.equal('task' in out[0],false);
});
test('exclude previously covered and stopped topics, unknown novelty and policy',()=>{
  const out=selectDiscoveries({excluded:['同じ案','停止した案'],candidates:[
    item(' 同じ案 '),item('停止した案'),item('unknown',{novelty_check:'unknown'}),item('hold',{policy_check:'uncertain'}),item('ok')
  ]});
  assert.deepEqual(out.map(x=>x.key),['ok']);
});
test('malformed source or unsafe action fails the gate without echoing data',()=>{
  const out=selectDiscoveries({candidates:[
    item('bad',{sources:[source('https://user:password@example.test/private')]}),
    item('query',{sources:[source('https://example.test/?signature=SECRET')]}),
    item('no-date',{sources:[{...source(),checked_at:null}]}),
    item('dup',{sources:[source(),source()]}),
    item('publish',{action_mode:'publish'}),item('ok',{action_mode:'needs_decision'})
  ]});
  assert.deepEqual(out.map(x=>x.key),['ok']);
  assert.throws(()=>selectDiscoveries({candidates:Array(13).fill(item('too_many'))}), /invalid_discovery_input/);
});

test('zero candidates produces no notification material; approved review stays review-only',()=>{
  assert.deepEqual(selectDiscoveries({candidates:[]}),[]);
  const [out]=selectDiscoveries({candidates:[item('review',{action_mode:'needs_decision', unrelated_private_payload:'omit'})]});
  assert.equal(out.action_mode,'needs_decision');
  assert.equal('unrelated_private_payload' in out,false);
});
