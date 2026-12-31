"""端末ごとの位置の確認に使う、同じクリック音のWAVとMP3（audio/check）を作る。"""
import tempfile
import wave
from pathlib import Path

import numpy as np

from common import AUDIO, to_mp3

SR = 44100
CLICK_SEC = 0.5  # js/check.js の CLICK_SEC と同じ値


def write_wav(path, x, sr=SR):
    x = np.atleast_2d(x.T).T
    with wave.open(str(path), "wb") as w:
        w.setnchannels(x.shape[1]); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes((np.clip(x, -1, 1) * 32767).round().astype("<i2").tobytes())


if __name__ == "__main__":
    n = np.arange(SR) - round(CLICK_SEC * SR)
    click = 0.8 * np.exp(-(n / 6.0) ** 2)  # MP3にしても頂点の位置が動かない、なめらかな山
    (AUDIO / "check").mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as d:
        mono, stereo = Path(d) / "m.wav", Path(d) / "s.wav"
        write_wav(mono, click)
        write_wav(stereo, np.column_stack([click, click]))
        write_wav(AUDIO / "check/click.wav", click)
        to_mp3(mono, AUDIO / "check/mono80.mp3", 80)
        to_mp3(stereo, AUDIO / "check/stereo128.mp3", 128)
        to_mp3(stereo, AUDIO / "check/stereo160.mp3", 160)
