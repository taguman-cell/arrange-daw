"""配信用MP3への変換と、audio/files.json（大きさと内容の印）の作成。"""
import hashlib
import json
import math
import struct
import subprocess
import tempfile
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AUDIO = ROOT / "audio"

# MP3の頭に入れる「位置合わせの印」。js/loader.js の MARK と同じ値にする。
# 上向きの山、下向きの山、無音の順に並べ、そのあとに曲が始まる。
# 頭に付く無音の長さは端末やファイルによって違うので、1本ずつ印を見て曲の始まりを決める。
MARK_UP, MARK_DOWN, MUSIC = 0.10, 0.15, 0.25  # 秒


def write_mark(path, rate, channels):
    up, down = round(MARK_UP * rate), round(MARK_DOWN * rate)
    w = rate * 6 / 44100
    out = bytearray()
    for i in range(round(MUSIC * rate)):
        x = 0.8 * math.exp(-((i - up) / w) ** 2) - 0.8 * math.exp(-((i - down) / w) ** 2)
        out += struct.pack("<h", round(x * 32767)) * channels
    with wave.open(str(path), "wb") as f:
        f.setnchannels(channels); f.setsampwidth(2); f.setframerate(rate)
        f.writeframes(bytes(out))


def probe(src):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
                        "stream=sample_rate,channels", "-of", "json", str(src)], check=True, capture_output=True)
    s = json.loads(r.stdout)["streams"][0]
    return int(s["sample_rate"]), int(s["channels"])


def to_mp3(src, dst, kbps):
    """位置合わせの印を頭に付けて、MP3に変換する。アプリで使うMP3は、必ずこれで作る。"""
    rate, channels = probe(src)
    with tempfile.TemporaryDirectory() as d:
        mark = Path(d) / "mark.wav"
        write_mark(mark, rate, channels)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", str(mark), "-i", str(src),
             "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[a]", "-map", "[a]", "-map_metadata", "-1",
             "-c:a", "libmp3lame", "-b:a", f"{kbps}k", str(dst)], check=True)


def write_files_json():
    """MP3を差し替えたら必ず実行する。アプリはこれを見て、変わった音源だけを取り直す。"""
    out = {}
    for f in sorted(AUDIO.glob("*.mp3")):
        data = f.read_bytes()
        out[f.name] = {"bytes": len(data), "hash": hashlib.sha256(data).hexdigest()[:10]}
    (AUDIO / "files.json").write_text(json.dumps(out, indent=1) + "\n")
    return out


if __name__ == "__main__":
    print(f"{len(write_files_json())}個のMP3を audio/files.json に書きました")
