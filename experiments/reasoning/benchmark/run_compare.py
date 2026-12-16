#!/usr/bin/env python3
"""Test porównawczy modeli dla CORE (2026-12-16).

Ten sam protokół co zapieczętowany baseline (run_benchmark.py): ten sam
prompt systemowy, temperature=0, max_tokens=1024, ta sama ekstrakcja
i normalizacja odpowiedzi. Podzbiór stały: pierwsze 5 zadań z każdej
z 5 kategorii (25 zadań), identyczny dla każdego modelu.
Modele wołane wyłącznie helperami konektorów (klucze z sejfu Muse).
"""
import hashlib
import importlib.util
import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TASKS = json.loads((HERE / "tasks.json").read_text())
SEAL = json.loads((HERE / "SEAL.json").read_text())
assert hashlib.sha256((HERE / "tasks.json").read_bytes()).hexdigest() == SEAL["tasks_sha256"], "pieczęć!"

SUBSET = [t for t in TASKS if int(t["id"].split("-")[1]) <= 5]
assert len(SUBSET) == 25

SYSTEM = ("Rozwiązuj zadania krok po kroku, krótko. Na samym końcu odpowiedzi "
          "zapisz dokładnie jedną linię w formacie: ODPOWIEDŹ: <odpowiedź>")


def norm(s: str) -> str:
    s = s.strip().lower().replace(",", ".")
    s = re.sub(r"\s+", "", s)
    return s.rstrip(".")


def extract(text: str) -> str:
    matches = re.findall(r"ODPOWIEDŹ:\s*(.+)", text or "")
    if matches:
        return norm(matches[-1])
    return norm((text or "").strip().splitlines()[-1] if text else "")


def load_helper(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


GROQ = load_helper(Path.home() / "workspace/custom-connectors/custom.groq/bin/groq_api.py", "groq_api")
NVIDIA = load_helper(Path.home() / "workspace/custom-connectors/custom.nvidia/bin/nvidia_api.py", "nvidia_api")

MODELS = [
    ("groq", "openai/gpt-oss-120b", "groq-gpt-oss-120b"),
    ("groq", "qwen/qwen3.8-27b", "groq-qwen3.8-27b"),
    ("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", "nvidia-nemotron-3-ultra"),
    ("nvidia", "moonshotai/kimi-k3.1-pro", "nvidia-kimi-k3.1-pro"),
    ("nvidia", "qwen/qwen4-35b-a3b", "nvidia-qwen4-35b"),
]


def call_model(provider, model, q):
    body = json.dumps({
        "model": model,
        "messages": [{"role": "system", "content": SYSTEM},
                     {"role": "user", "content": q}],
        "temperature": 0, "max_tokens": 1024,
    }).encode()
    if provider == "groq":
        t0 = time.time()
        status, data = GROQ.call("POST", "/openai/v1/chat/completions", body)
        return status, data, time.time() - t0
    status, data, dt = NVIDIA.call("POST", "/v1/chat/completions", body)
    return status, data, dt


def run_task(provider, model, t):
    last_err = None
    for attempt in range(2):
        try:
            status, data, dt = call_model(provider, model, t["q"])
        except Exception as e:  # timeout / transport
            last_err = f"wyjątek: {type(e).__name__}: {str(e)[:160]}"
            time.sleep(3)
            continue
        if status == 200:
            try:
                msg = data["choices"][0]["message"]
                text = msg.get("content") or ""
                if not text and msg.get("reasoning_content"):
                    text = msg["reasoning_content"]
            except Exception:
                text = ""
                last_err = f"nieparsowalna odpowiedź 200: {json.dumps(data)[:160]}"
                continue
            got = extract(text)
            return {"id": t["id"], "cat": t["cat"], "expected": t["answer"],
                    "got": got, "ok": got == norm(t["answer"]), "error": None,
                    "latency_s": round(dt, 2), "response_tail": text[-300:]}
        last_err = f"HTTP {status}: {json.dumps(data)[:200]}"
        if status in (429, 500, 502, 503):
            time.sleep(8 if status == 429 else 4)
            continue
        break
    return {"id": t["id"], "cat": t["cat"], "expected": t["answer"], "got": "",
            "ok": False, "error": last_err, "latency_s": None, "response_tail": ""}


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else None
    for provider, model, slug in MODELS:
        if only and slug != only:
            continue
        out_path = ROOT / "results" / f"benchmark-compare-{slug}.json"
        print(f"== {slug} ({model}) ==", flush=True)
        with ThreadPoolExecutor(max_workers=3) as ex:
            results = list(ex.map(lambda t: run_task(provider, model, t), SUBSET))
        per_cat = {}
        for r in results:
            c = per_cat.setdefault(r["cat"], {"n": 0, "ok": 0})
            c["n"] += 1
            c["ok"] += int(r["ok"])
        ok = sum(r["ok"] for r in results)
        errs = sum(1 for r in results if r["error"])
        lats = [r["latency_s"] for r in results if r["latency_s"] is not None]
        summary = {"label": f"compare-{slug}", "provider": provider, "model": model,
                   "subset": "pierwsze 5 z każdej kategorii (25/50)",
                   "tasks_sha256": SEAL["tasks_sha256"], "total": 25,
                   "measured": len(results), "ok": ok,
                   "accuracy": round(ok / len(results), 4),
                   "call_errors": errs,
                   "latency_avg_s": round(sum(lats) / len(lats), 2) if lats else None,
                   "latency_max_s": max(lats) if lats else None,
                   "per_category": per_cat, "results": results}
        out_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False))
        print(f"{slug}: {ok}/25 = {ok/25:.0%}, błędy wywołań: {errs}, "
              f"śr. czas: {summary['latency_avg_s']}s -> {out_path}", flush=True)
        for cat, c in per_cat.items():
            print(f"  {cat}: {c['ok']}/{c['n']}", flush=True)


if __name__ == "__main__":
    main()
