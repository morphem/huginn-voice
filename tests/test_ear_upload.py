"""Unit tests for bin/huginn-ear.py streaming transcript sidecar & upload."""

import http.server
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path

EAR_PATH = Path(__file__).resolve().parent.parent / "bin" / "huginn-ear.py"
spec = importlib.util.spec_from_file_location("huginn_ear", EAR_PATH)
ear = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ear)


class _CaptureServer:
    def __init__(self, status=200):
        self.status = status
        self.requests = []
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                parent.requests.append({
                    "path": self.path,
                    "content_type": self.headers.get("Content-Type", ""),
                    "api_key": self.headers.get("X-API-Key", ""),
                    "idem": self.headers.get("Idempotency-Key", ""),
                    "body": body,
                })
                self.send_response(parent.status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"job_id":1,"status":"done"}')

            def log_message(self, *_args):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.srv.shutdown()
        self.srv.server_close()


class EarUploadTests(unittest.TestCase):
    def test_upload_with_sidecar_sends_transcript_and_deletes_both_files(self):
        with tempfile.TemporaryDirectory() as td:
            audio = Path(td) / "20261204-160000-abcd1234.webm"
            meta = Path(str(audio) + ".json")
            audio.write_bytes(b"OggS-fake-opus-bytes")
            meta.write_text(json.dumps({
                "transcript": "Sprawdź pipeline w Huginnie, proszę.",
                "audio_duration_s": 18.4,
                "transcription_s": 1.7,
            }, ensure_ascii=False), encoding="utf-8")

            with _CaptureServer(status=200) as srv:
                rc = ear.upload(str(audio), f"http://127.0.0.1:{srv.port}", "secret-key", "RDPSource")

            self.assertEqual(rc, 0)
            self.assertFalse(audio.exists(), "audio file deleted after 200")
            self.assertFalse(meta.exists(), "sidecar json deleted after 200")
            self.assertEqual(len(srv.requests), 1)
            req = srv.requests[0]
            self.assertIn("/api/transcribe?", req["path"])
            self.assertIn("scope=prompts", req["path"])
            self.assertEqual(req["api_key"], "secret-key")
            body_text = req["body"].decode("utf-8", errors="replace")
            self.assertIn('name="transcript"', body_text)
            self.assertIn("Sprawdź pipeline w Huginnie, proszę.", body_text)
            self.assertIn('name="audio_duration_s"', body_text)
            self.assertIn("18.4", body_text)
            self.assertIn('name="transcription_s"', body_text)
            self.assertIn("1.7", body_text)
            self.assertIn(b"OggS-fake-opus-bytes", req["body"])

    def test_upload_without_sidecar_sends_audio_only_and_keeps_on_error(self):
        with tempfile.TemporaryDirectory() as td:
            orig_cache = ear.CACHE_DIR
            ear.CACHE_DIR = td
            try:
                audio = Path(td) / "20261204-160001-efgh5678.webm"
                audio.write_bytes(b"fallback-audio")
                with _CaptureServer(status=500) as srv:
                    rc = ear.upload(str(audio), f"http://127.0.0.1:{srv.port}", "k", "default")
                self.assertEqual(rc, 1)
                self.assertTrue(audio.exists(), "audio preserved on server error for retry")
                self.assertNotIn(b'name="transcript"', srv.requests[0]["body"])
            finally:
                ear.CACHE_DIR = orig_cache

    def test_keep_writes_sidecar_only_on_clean_finalized_session(self):
        with tempfile.TemporaryDirectory() as td:
            sent = []
            orig_upload_later = ear.upload_later
            ear.upload_later = lambda p: sent.append(p)
            try:
                heard = threading.Event()
                heard.set()

                # Clean finalized session -> writes sidecar
                a1 = Path(td) / "clean.webm"
                a1.write_bytes(b"123")
                ear.keep(str(a1), 0.0, heard, failed=False, meta={"transcript": "Gotowy tekst", "audio_duration_s": 5.0, "transcription_s": 0.8})
                self.assertEqual(sent, [str(a1)])
                self.assertTrue(Path(str(a1) + ".json").exists())

                # Failed session -> uploads audio only (no sidecar), so server decodes full file
                a2 = Path(td) / "failed.webm"
                a2.write_bytes(b"456")
                ear.keep(str(a2), 0.0, heard, failed=True, meta={"transcript": "Urwany tekst"})
                self.assertEqual(sent, [str(a1), str(a2)])
                self.assertFalse(Path(str(a2) + ".json").exists())

                # Short unheard session -> dropped
                unheard = threading.Event()
                a3 = Path(td) / "short.webm"
                a3.write_bytes(b"789")
                ear.keep(str(a3), ear.time.monotonic(), unheard, failed=False, meta=None)
                self.assertFalse(a3.exists())
            finally:
                ear.upload_later = orig_upload_later

    def test_classify_mic_tiers_and_labels(self):
        dji = ear.classify_mic("Microphone (DJI MIC MINI)")
        self.assertEqual(dji["tier"], 1)
        self.assertEqual(dji["label"], "DJI")

        sonos = ear.classify_mic("Headset (Sonos Ace Hands-Free A")
        self.assertEqual(sonos["tier"], 2)
        self.assertEqual(sonos["label"], "Sonos")

        laptop = ear.classify_mic("Microphone Array (2- Realtek(R)")
        self.assertEqual(laptop["tier"], 3)
        self.assertEqual(laptop["label"], "Laptop")

        custom = ear.classify_mic("Shure MV7 USB", priority="Shure,DJI")
        self.assertEqual(custom["tier"], 1)
        self.assertEqual(custom["label"], "Shure")


if __name__ == "__main__":
    unittest.main()
