const AUXILIARY = new Set(['rtx', 'red', 'ulpfec', 'flexfec-03']);

function parseParams(text) {
  const map = new Map();
  for (const part of text.split(';')) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq < 0) map.set(item, null);
    else map.set(item.slice(0, eq), item.slice(eq + 1));
  }
  return map;
}

function formatParams(map) {
  return [...map].map(([key, value]) => (value === null ? key : `${key}=${value}`)).join(';');
}

function payloads(lines) {
  const list = [];
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(line);
    if (match) list.push({ pt: match[1], name: match[2].toLowerCase() });
  }
  return list;
}

function setFmtp(lines, pt, params) {
  const prefix = `a=fmtp:${pt} `;
  const index = lines.findIndex((line) => line.startsWith(prefix));
  if (index >= 0) {
    const map = parseParams(lines[index].slice(prefix.length));
    for (const [key, value] of Object.entries(params)) map.set(key, String(value));
    lines[index] = prefix + formatParams(map);
    return;
  }
  const rtpmap = lines.findIndex((line) => line.startsWith(`a=rtpmap:${pt} `));
  if (rtpmap < 0) return;
  const map = new Map(Object.entries(params).map(([key, value]) => [key, String(value)]));
  lines.splice(rtpmap + 1, 0, prefix + formatParams(map));
}

export function mungeSdp(sdp, edits) {
  const parts = sdp.split(/\r\n(?=m=)/);
  for (let i = 1; i < parts.length; i++) {
    const edit = edits[i - 1];
    if (!edit) continue;
    const lines = parts[i].split('\r\n');
    const kind = lines[0].slice(2).split(' ')[0];
    if (kind !== edit.kind) continue;
    for (const { pt, name } of payloads(lines)) {
      if (AUXILIARY.has(name)) continue;
      if (edit.codec && name !== edit.codec) continue;
      setFmtp(lines, pt, edit.params);
    }
    parts[i] = lines.join('\r\n');
  }
  return parts.join('\r\n');
}
