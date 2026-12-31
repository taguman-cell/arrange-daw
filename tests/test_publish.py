"""ギター公開スクリプトのテスト。本物のGitHubには触らず、仮の送り先を使う。
実行：python3 tests/test_publish.py"""
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent


def wav(sec=28.8,  # 1小節前から1小節後まで
         rate=44100, bits=24, amp=0.5):
    n = int(sec * rate)
    one = {16: struct.pack("<h", int(amp * 32767)), 24: struct.pack("<i", int(amp * 8388607))[:3], 32: struct.pack("<f", amp)}[bits]
    body = one * n
    fmt = struct.pack("<HHIIHH", 3 if bits == 32 else 1, 1, rate, rate * bits // 8, bits // 8, bits)
    junk = b"JUNK" + struct.pack("<I", 4) + b"\0" * 4
    rest = b"WAVE" + junk + b"fmt " + struct.pack("<I", 16) + fmt + b"data" + struct.pack("<I", len(body)) + body
    return b"RIFF" + struct.pack("<I", len(rest)) + rest


class Publish(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.remote, self.repo, self.file = d / "remote.git", d / "repo", d / "ギター 1.wav"
        self.git(d, "init", "-q", "--bare", "-b", "main", str(self.remote))
        self.git(d, "clone", "-q", str(self.remote), str(self.repo))
        for k, v in (("user.name", "t"), ("user.email", "t@example.com"), ("commit.gpgsign", "false")):
            self.git(self.repo, "config", k, v)
        (self.repo / "tools").mkdir(); (self.repo / "audio").mkdir()
        shutil.copy(SRC / "tools/publish_guitar.py", self.repo / "tools")
        shutil.copy(SRC / "song.json", self.repo); shutil.copy(SRC / ".gitignore", self.repo)
        self.git(self.repo, "checkout", "-q", "-B", "main"); self.git(self.repo, "add", "-A")
        self.git(self.repo, "commit", "-qm", "init"); self.git(self.repo, "push", "-q", "origin", "main")

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, cwd, *a):
        return subprocess.run(["git", *a], cwd=cwd, check=True, capture_output=True).stdout

    def go(self, data, *a, answer="", n=1):
        self.file.write_bytes(data)
        r = subprocess.run(["python3", str(self.repo / "tools/publish_guitar.py"), str(n), str(self.file), *a], input=answer, capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr

    def sent(self, n=1):
        r = subprocess.run(["git", "show", f"main:audio/gt-cons-{n}.wav"], cwd=self.remote, capture_output=True)
        return r.stdout if r.returncode == 0 else None

    def test_send_and_replace(self):
        (self.repo / "作業中.txt").write_text("x")
        for bits in (24, 16, 32):
            code, out = self.go(wav(bits=bits), answer="y\n")
            self.assertEqual(code, 0, out); self.assertEqual(self.sent(), wav(bits=bits))
        self.assertNotIn("作業中", self.git(self.remote, "-c", "core.quotepath=off", "ls-tree", "-r", "--name-only", "main").decode())
        code, out = self.go(wav(bits=32)); self.assertEqual(code, 0, out); self.assertIn("同じ内容", out)

    def test_two_sessions(self):
        code, out = self.go(wav()); self.assertEqual(code, 0, out); self.assertNotIn("注意", out)
        code, out = self.go(wav(amp=0.3), n=2); self.assertEqual(code, 0, out); self.assertNotIn("注意", out)
        self.assertEqual((self.sent(1), self.sent(2)), (wav(), wav(amp=0.3)))
        # 回の番号を間違えても、前の回のギターを黙って消さない
        code, out = self.go(wav(amp=0.2), n=1, answer="n\n"); self.assertIn("1回目のギターは、もうあります", out); self.assertEqual(self.sent(1), wav())
        code, out = self.go(wav(), n=3); self.assertNotEqual(code, 0); self.assertIn("1〜2", out)

    def test_remote_is_ahead(self):
        other = Path(self.tmp.name) / "other"
        self.git(self.remote, "clone", "-q", str(self.remote), str(other))
        (other / "a.txt").write_text("a"); self.git(other, "add", "-A")
        self.git(other, "-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "a"); self.git(other, "push", "-q", "origin", "main")
        code, out = self.go(wav()); self.assertEqual(code, 0, out); self.assertEqual(self.sent(), wav())
        self.assertIn(b"a.txt", self.git(self.remote, "ls-tree", "--name-only", "main"))

    def test_problems(self):
        code, out = self.go(wav(sec=27.2), "--check"); self.assertIn("0小節目の頭から17小節目の終わりまで、28.8秒）より1.6秒短い", out)
        code, out = self.go(b"not a wav"); self.assertNotEqual(code, 0); self.assertIn("WAVファイルではありません", out)
        code, out = self.go(wav(sec=10), answer="n\n"); self.assertIn("短いです", out); self.assertIsNone(self.sent())
        code, out = self.go(wav(rate=48000, amp=0.0001), "--check"); self.assertIn("48000Hz", out); self.assertIn("ほとんど無音", out); self.assertIsNone(self.sent())
        code, out = self.go(wav(sec=10), answer="y\n"); self.assertEqual(self.sent(), wav(sec=10))


if __name__ == "__main__":
    unittest.main()
