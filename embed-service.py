#!/usr/bin/env python3
"""Warm embedding service for /trim semantic auto-recall.

Loads the multilingual MiniLM (384d, Serbian OK) ONCE on the CPU and keeps it warm, so each embed is
~tens of ms instead of ~1-3s (no per-call model load). stdlib http + fastembed (router venv).

  POST /embed  {"texts": ["...", ...]}  -> {"vectors": [[...384...], ...]}
  GET  /health -> "ok"

Run with the router venv python (has fastembed):
  /home/luka/AI/Local/router/.venv/bin/python embed-service.py
Listens on 127.0.0.1:8766 (local only).
"""
import sys, json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from fastembed import TextEmbedding

MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"  # same as RAG (cached)
PORT = 8766

print("embed-service: loading model (cached)...", file=sys.stderr, flush=True)
_model = TextEmbedding(model_name=MODEL)
list(_model.embed(["warmup"]))  # warm the graph
print(f"embed-service: ready on 127.0.0.1:{PORT}", file=sys.stderr, flush=True)


def embed(texts):
    return [v.tolist() for v in _model.embed(list(texts))]


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path == "/health":
            self.send_response(200); self.end_headers(); self.wfile.write(b"ok")
        else:
            self.send_response(404); self.end_headers()

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", 0) or 0)
            body = json.loads(self.rfile.read(n) or b"{}")
            texts = body.get("texts", [])
            vecs = embed(texts) if texts else []
            out = json.dumps({"vectors": vecs}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
        except Exception as e:
            msg = str(e).encode()
            self.send_response(500); self.end_headers(); self.wfile.write(msg)


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
