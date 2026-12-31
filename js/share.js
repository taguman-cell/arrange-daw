// 編曲の設定を、発表用のURLに入る短い文字にする・元に戻す（仕様書 6章）。画面には依存しない。
// 形：p1.<曲のid>.<データ>　p の後ろの数字が形式の版番号。
// データは、照合用の3バイト、講座の何回目か（無ければ0）、名前、音量などをビット単位で詰めたもの。
// トラックは id の順に並べるので、song.json の名前や並び順を変えても、前のURLを読める。

export class ShareError extends Error { }
export const NAME_MAX = 24;
export const cleanName = (s) => [...String(s).replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim()].slice(0, NAME_MAX).join('').trim();

const byId = (list) => [...list].map((x) => x.id).sort();
function hash(bytes) {
  let h = 0x811c9dc5;
  for (const x of bytes) h = Math.imul(h ^ x, 0x01000193);
  h ^= h >>> 15;
  return h >>> 0;
}
const text = new TextEncoder();
const shape = (song) => hash(text.encode(`${byId(song.tracks)}/${byId(song.groups)}`)) & 0xffff;

// 音量：0は−∞、ほかは0.1dB刻み　パン：1刻み
const volOut = (v) => (v === -Infinity ? 0 : Math.max(0, Math.min(660, Math.round((v + 60) * 10))) + 1);
const volIn = (n) => (n === 0 ? -Infinity : (Math.min(661, n) - 1 - 600) / 10);

export function encodeMix(song, state, name = '', session = 0) {
  const bits = [];
  const put = (n, size) => { for (let i = size - 1; i >= 0; i--) bits.push((n >> i) & 1); };
  const vol = (v) => { const n = volOut(v), moved = n !== volOut(0); put(moved, 1); if (moved) put(n, 10); };
  vol(state.master);
  for (const id of byId(song.groups)) vol(state.groups[id].vol);
  for (const id of byId(song.tracks)) {
    const t = state.tracks[id], pan = Math.round(t.pan);
    put(t.mute, 1); vol(t.vol);
    put(pan !== 0, 1); if (pan) put(pan + 100, 8);
  }
  const n = text.encode(cleanName(name)), body = [session, n.length, ...n];
  for (let i = 0; i < bits.length; i += 8) body.push(bits.slice(i, i + 8).reduce((a, b, k) => a | (b << (7 - k)), 0));
  const s = shape(song);
  const bytes = [s >> 8, s & 255, hash(body) & 255, ...body];
  return `p1.${song.id}.${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export const hasMix = (s) => /#p\d+\./.test(s);

// URLでも、# の後ろだけでも読める
export function decodeMix(song, input) {
  const m = /(?:^|#)p(\d+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/.exec(String(input).trim());
  if (!m) throw new ShareError('発表用のURLではありません。「発表用に出す」で作ったURLか、確かめてください。');
  if (m[1] !== '1') throw new ShareError('新しい形式のURLです。このページを開き直してから、もう一度読み込んでください。');
  if (m[2] !== song.id) throw new ShareError('別の曲の編曲です。この曲では開けません。');
  const broken = () => new ShareError('URLが途中で切れています。もう一度、全体をコピーしてください。');
  let b;
  try { b = Uint8Array.from(atob(m[3].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); } catch { throw broken(); }
  if (b.length < 6 || (hash(b.subarray(3)) & 255) !== b[2]) throw broken();
  if (((b[0] << 8) | b[1]) !== shape(song)) throw new ShareError('作った後で、曲のトラックが変わっています。学生の画面を開き直して、もう一度「発表用に出す」を押してください。');
  const end = 5 + b[4];
  let at = end * 8;
  const get = (size) => {
    let n = 0;
    for (; size > 0; size--, at++) { if (at >= b.length * 8) throw broken(); n = (n << 1) | ((b[at >> 3] >> (7 - (at & 7))) & 1); }
    return n;
  };
  const vol = () => (get(1) ? volIn(get(10)) : 0);
  const mix = { master: vol(), groups: {}, tracks: {} };
  for (const id of byId(song.groups)) mix.groups[id] = { vol: vol() };
  for (const id of byId(song.tracks)) {
    const mute = !!get(1), v = vol();
    mix.tracks[id] = { mute, vol: v, pan: get(1) ? Math.min(100, get(8) - 100) : 0, solo: false };
  }
  return { name: cleanName(new TextDecoder().decode(b.subarray(5, end))), mix, session: b[3], code: m[0].replace('#', '') };
}
