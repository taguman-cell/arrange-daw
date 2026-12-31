// 音量とパンのつまみ。
// 指：横に動かし始めるまで値を変えない（縦スクロールの途中で触れても動かない）。
// 縦のつまみ（広い画面の左側）は、上に動かすと大きくなる。
// マウス：押した位置に移動する。どちらも、2回続けて押すと初期値に戻る。

const VOL = [[0, -60], [0.25, -30], [0.5, -12], [0.8, 0], [1, 6]]; // つまみの位置 → dB
const lerp = (table, x, from, to) => {
  for (let i = 1; i < table.length; i++) {
    const a = table[i - 1], b = table[i];
    if (x <= b[from]) return a[to] + ((x - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
  }
  return table.at(-1)[to];
};
const volume = {
  label: '音量', step: 1,
  toPos: (db) => (db <= -60 ? 0 : lerp(VOL, db, 1, 0)),
  toVal: (p) => {
    if (p <= 0.002) return -Infinity;
    const db = lerp(VOL, p, 0, 1);
    return Math.abs(db) < 0.35 ? 0 : Math.round(db * 10) / 10;
  },
  nudge: (v, d) => (v === -Infinity ? (d > 0 ? -59 : v) : v + d <= -60 ? -Infinity : Math.min(6, v + d)),
  text: (v) => (v === -Infinity ? '−∞ dB' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)} dB`),
};
const pan = {
  label: 'パン', step: 5,
  toPos: (v) => (v + 100) / 200,
  toVal: (p) => { const v = Math.round(p * 200 - 100); return Math.abs(v) < 4 ? 0 : v; },
  nudge: (v, d) => Math.max(-100, Math.min(100, v + d)),
  text: (v) => (v === 0 ? 'C' : v < 0 ? `L${-v}` : `R${v}`),
};
export const kinds = { volume, pan };

export function slider(kind, name, initial, onChange, { label = kind.label, look = 'field' } = {}) {
  // look：field＝数値の枠、hfader＝横のフェーダー、vertical＝縦のフェーダー
  const vertical = look === 'vertical';
  const row = document.createElement('div');
  row.className = `slider-row ${kind === pan ? 'pan' : 'vol'} ${look}`;
  row.innerHTML = '<span></span><div class="slider" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100"><div class="zero"></div><div class="thumb"></div></div><output></output>';
  const [cap, el, out] = row.children;
  const [zero, thumb] = el.children;
  cap.textContent = label;
  el.setAttribute('aria-label', `${name}の${label}`);
  if (vertical) el.setAttribute('aria-orientation', 'vertical');
  const W = { field: 0, hfader: 24, vertical: 52 }[look]; // つまみの、動く向きの長さ（style.css と合わせる）
  const place = (node, p, w) => { node.style[vertical ? 'bottom' : 'left'] = `calc(${p * 100}% - ${p * W}px + ${(W - w) / 2}px)`; };
  place(zero, kind.toPos(0), 2);
  if (vertical) for (const db of [6, 0, -6, -12, -18, -24, -30, -40, -60]) {
    const n = document.createElement('div');
    n.className = 'tick'; n.textContent = Math.abs(db);
    place(n, kind.toPos(db), 0); el.append(n);
  }

  let value = initial;
  const show = (v) => {
    value = v;
    place(thumb, kind.toPos(v), W);
    el.style.setProperty('--p', kind.toPos(v));
    out.textContent = vertical ? kind.text(v).replace(' dB', '') : kind.text(v);
    el.setAttribute('aria-valuenow', Math.round(kind.toPos(v) * 100));
    el.setAttribute('aria-valuetext', kind.text(v));
  };
  const change = (v) => { if (v !== value) { show(v); onChange(v); } };

  let drag = null, lastTap = 0;
  const span = () => (vertical ? el.clientHeight : el.clientWidth) - W;
  const along = (e) => (vertical ? -e.clientY : e.clientX);
  const posAt = (e) => { const r = el.getBoundingClientRect(); return (along(e) - (vertical ? -r.bottom : r.left) - W / 2) / span(); };
  const clamp = (p) => Math.max(0, Math.min(1, p));
  el.addEventListener('pointerdown', (e) => {
    if (e.button || drag) return;
    const before = value;
    if (e.pointerType === 'mouse' && Math.abs(posAt(e) - kind.toPos(value)) * span() > W / 2) {
      change(kind.toVal(clamp(posAt(e))));
    }
    drag = { id: e.pointerId, x: along(e), from: kind.toPos(value), before, active: false };
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.active) {
      if (Math.abs(along(e) - drag.x) < (e.pointerType === 'mouse' ? 2 : 8)) return;
      drag.active = true; drag.x = along(e);
    }
    change(kind.toVal(clamp(drag.from + (along(e) - drag.x) / span())));
  });
  el.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.active; drag = null;
    if (moved) { lastTap = 0; return; }
    if (e.timeStamp - lastTap < 400) { lastTap = 0; change(initial); } else lastTap = e.timeStamp;
  });
  el.addEventListener('pointercancel', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    change(drag.before); drag = null; // スクロールになったので、触れる前に戻す
  });
  el.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (d) { e.preventDefault(); change(kind.nudge(value, d * kind.step)); }
    if (e.key === 'Enter') change(initial);
  });
  show(initial);
  return { row, show };
}
