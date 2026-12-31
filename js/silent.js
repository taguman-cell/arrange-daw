// iPhoneのマナーモードでも音を出すための処理（仕様書 7.5）
// iPhoneは、Web Audioの音だけだと消音スイッチに従う。無音の音声ファイルを同時に鳴らすと、
// 音楽の再生として扱われ、マナーモードでも音が出る。

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

function silentWav(rate = 8000, sec = 2) {
  const n = rate * sec, b = new Uint8Array(44 + n * 2), d = new DataView(b.buffer);
  const text = (at, s) => { for (let i = 0; i < s.length; i++) b[at + i] = s.charCodeAt(i); };
  text(0, 'RIFF'); d.setUint32(4, 36 + n * 2, true); text(8, 'WAVEfmt ');
  d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, rate, true); d.setUint32(28, rate * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true);
  text(36, 'data'); d.setUint32(40, n * 2, true);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return `data:audio/wav;base64,${btoa(s)}`;
}

let el;
// 再生ボタンを押した処理の中で、音を鳴らす前に呼ぶ
export function unmuteIOS() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* 使えない端末 */ }
  if (!isIOS()) return;
  if (!el) {
    el = document.createElement('audio');
    el.id = 'silent';
    el.setAttribute('playsinline', ''); el.setAttribute('x-webkit-airplay', 'deny');
    el.disableRemotePlayback = true;
    el.loop = true; el.preload = 'auto'; el.src = silentWav();
    document.body.append(el);
  }
  if (el.paused) el.play().catch(() => { });
}
// 使っていない間は鳴らし続けない
export function restIOS() { el?.pause(); }
