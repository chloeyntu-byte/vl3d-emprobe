// A short key of plain data (numbers, strings, arrays, objects) by content, so
// results survive a reload of the layout file that did not touch their input.
// 53-bit mixing hash (cyrb53); lengths in um are taken to 1e-4.
export function contentKey(value) {
  let a = 0xdeadbeef; let b = 0x41c6ce57;
  const mix = (n) => { a = Math.imul(a ^ n, 2654435761); b = Math.imul(b ^ n, 1597334677); };
  const add = (v) => {
    if (typeof v === 'number') { const n = Math.round(v * 1e4); mix(n | 0); mix((n / 4294967296) | 0); }
    else if (Array.isArray(v)) { mix(v.length + 0x5b5b); for (const item of v) add(item); }
    else if (v && typeof v === 'object') { for (const key of Object.keys(v).sort()) { add(key); add(v[key]); } mix(0x7d7d); }
    else { const text = String(v); mix(text.length); for (let i = 0; i < text.length; i += 1) mix(text.charCodeAt(i)); }
  };
  add(value);
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
