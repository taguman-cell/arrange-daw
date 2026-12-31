// 採用・ミュート・ソロの決まり（仕様書 3.3 と 3.4）。画面にも音にも依存しない。
// グループのミュートとソロは無い。グループにあるのは音量と開閉だけ。
// state.tracks[id] = { vol, pan, mute, solo }   state.groups[id] = { vol, open }
// vol は dB。−∞ は -Infinity。
// missing(id) は、音がまだない（録音待ち・読み込み失敗）トラックで true を返す。

import { preBars } from './song.js';

// サイクル範囲の初期値は、前後の小節を除いた曲の全体
export const songRange = (song) => ({ from: preBars(song) * song.beatsPerBar, to: (preBars(song) + song.bars) * song.beatsPerBar });

export function initialState(song) {
  // cycle：サイクル再生の範囲。from と to は画面の左端からの拍数
  const s = { tracks: {}, groups: {}, master: 0, cycle: { on: true, ...songRange(song) } };
  for (const g of song.groups) s.groups[g.id] = { vol: 0, open: false };
  for (const t of song.tracks) {
    s.tracks[t.id] = { vol: t.volumeDb ?? 0, pan: t.pan ?? 0, mute: !t.required, solo: false };
  }
  return s;
}

export function makeRules(song, state, missing = () => false) {
  const inGroup = {};
  for (const g of song.groups) inGroup[g.id] = song.tracks.filter((t) => t.group === g.id);

  const adopted = (t) => !missing(t.id) && !state.tracks[t.id].mute;
  const adoptedIn = (gid) => inGroup[gid].filter(adopted).length;
  const anySolo = () => song.tracks.some((t) => state.tracks[t.id].solo);
  // ソロが1つでもあれば、ソロの音だけが鳴る（ミュート中でも鳴る）
  const audible = (t, solo = anySolo()) => !missing(t.id) && (solo ? state.tracks[t.id].solo : adopted(t));
  // 音のないトラックのソロは外す。残すと、押せないSのせいで無音のまま戻せなくなる。
  const tidy = () => { for (const t of song.tracks) if (missing(t.id)) state.tracks[t.id].solo = false; };

  return { inGroup, adopted, adoptedIn, anySolo, audible, tidy };
}
