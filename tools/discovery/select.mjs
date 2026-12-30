// A local output gate for an AI-led discovery pass. No connectors, writes or model calls.
import { pathToFileURL } from 'node:url';

const str = (value, limit = 280) => typeof value === 'string' && value.trim() && value.trim().length <= limit ? value.trim() : null;
const key = value => str(value, 100)?.normalize('NFKC').toLowerCase();
const confidence = new Set(['observed', 'hypothesis']);
const actionModes = new Set(['private_draft', 'read_only_check', 'needs_decision']);
const domains = new Set(['work', 'development', 'home', 'learning', 'health', 'finance', 'creative', 'operations', 'other']);

function verifiedSource(value) {
  const reference = str(value?.reference, 600);
  if (!reference || typeof value?.checked_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value.checked_at) || !Number.isFinite(Date.parse(value.checked_at))) return null;
  if (/^https:\/\//i.test(reference)) {
    let url;
    try { url = new URL(reference); } catch { return null; }
    if (!url.hostname || url.username || url.password || url.search || /[\x00-\x20\x7f]/.test(reference)) return null;
  } else if (!/^(vnext|activity|chat|github|drive|mail|calendar):[A-Za-z0-9._:/~-]{1,200}$/.test(reference)) {
    return null;
  }
  const fact = str(value.fact);
  return fact ? {reference, checked_at: value.checked_at, fact} : null;
}

export function selectDiscoveries({candidates, excluded = []} = {}) {
  if (!Array.isArray(candidates) || candidates.length > 12 || !Array.isArray(excluded) || excluded.length > 200) throw Error('invalid_discovery_input');
  const deny = new Set(excluded.map(key).filter(Boolean));
  const accepted = new Map();
  for (const c of candidates) {
    const id = key(c?.key), title = str(c?.title, 100), novelty = str(c?.novelty), effect = str(c?.effect);
    const next_step = str(c?.next_step), claim = str(c?.claim);
    if (!id || deny.has(id) || !title || !novelty || !effect || !next_step || !claim) continue;
    if (c.novelty_check !== 'distinct' || c.policy_check !== 'clear' || !confidence.has(c.confidence) || !actionModes.has(c.action_mode)) continue;
    if (!Array.isArray(c.sources) || c.sources.length < 1 || c.sources.length > 3 || !Array.isArray(c.domains) || c.domains.length > 3) continue;
    const sources = c.sources.map(verifiedSource);
    if (sources.some(s => !s) || new Set(sources.map(s => s.reference)).size !== sources.length) continue;
    const tags = [...new Set(c.domains)];
    if (!tags.length || tags.some(t => !domains.has(t))) continue;
    const score = Number(sources.length >= 2 && tags.length >= 2) * 2 + Number(c.action_mode !== 'needs_decision');
    const item = {key:id, title, novelty, effect, claim, next_step, confidence:c.confidence, action_mode:c.action_mode, domains:tags, sources};
    if (!accepted.has(id) || score > accepted.get(id).score) accepted.set(id, {item, score});
  }
  return [...accepted.values()].sort((a,b) => b.score-a.score || a.item.key.localeCompare(b.item.key,'en')).slice(0,2).map(x=>x.item);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const decoder = new TextDecoder('utf-8', {fatal:true});
    let input = '', size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65536) throw Error('input_limit');
      input += decoder.decode(chunk, {stream:true});
    }
    input += decoder.decode();
    process.stdout.write(JSON.stringify(selectDiscoveries(JSON.parse(input)), null, 2) + '\n');
  } catch {
    process.stderr.write('Invalid discovery input. Expected at most 64 KiB of UTF-8 JSON.\n');
    process.exitCode = 1;
  }
}
