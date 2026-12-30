// Preserve flat legacy navigation metadata as source evidence, without
// promoting it to a current confirmed relation during import.
export function legacyLinks(content) {
  const text = String(content).replaceAll('\r\n', '\n');
  const body = text.startsWith('---\n') ? text.split('\n---')[0].slice(4) : text;
  const id = /^id:\s*([a-zA-Z0-9.:-]+)\s*$/m.exec(body)?.[1] ?? null;
  const stanza = /^relations:\s*\n((?:[ \t]+[^\n]*\n?)*)/m.exec(body)?.[1] ?? '';
  const relations = [...stanza.matchAll(/^[ ]+- type:\s*([a-z_]+)\s*\n[ ]+target:\s*([a-zA-Z0-9.:-]+)\s*$/gm)]
    .map(match => ({ type: match[1], target: match[2] }));
  return { id, relations };
}
