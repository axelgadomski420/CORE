#!/usr/bin/env python3
"""Naprawa błędów infrastruktury w teście porównawczym (2026-12-16).

Ponownie mierzy WYŁĄCZNIE zadania z błędem wywołania (429/503), sekwencyjnie,
z odstępami i ponowieniami — błąd limitu/przeciążenia to nie jest odpowiedź
modelu. Wyniki zadań bez błędów pozostają nietknięte.
"""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_compare as rc

PACE = {"groq": 7, "nvidia": 10}
BACKOFF = {"groq": 25, "nvidia": 30}


def call_with_retries(provider, model, q):
    for attempt in range(4):
        try:
            status, data, dt = rc.call_model(provider, model, q)
        except Exception as e:
            status, data, dt = None, {"exc": str(e)[:160]}, 0.0
        if status == 200:
            return status, data, dt
        wait = BACKOFF[provider] * (attempt + 1)
        print(f"    HTTP {status} — czekam {wait}s (próba {attempt + 1}/4)", flush=True)
        time.sleep(wait)
    return status, data, dt


def repair(slug):
    path = rc.ROOT / "results" / f"benchmark-compare-{slug}.json"
    summary = json.loads(path.read_text())
    provider, model = summary["provider"], summary["model"]
    tasks = {t["id"]: t for t in rc.SUBSET}
    fixed = 0
    for r in summary["results"]:
        if not r["error"]:
            continue
        t = tasks[r["id"]]
        print(f"  {slug}/{r['id']}: ponawiam ({r['error'][:60]}...)", flush=True)
        time.sleep(PACE[provider])
        status, data, dt = call_with_retries(provider, model, t["q"])
        if status == 200:
            try:
                msg = data["choices"][0]["message"]
                text = msg.get("content") or msg.get("reasoning_content") or ""
            except Exception:
                text = ""
            got = rc.extract(text)
            r.update({"got": got, "ok": got == rc.norm(t["answer"]), "error": None,
                      "latency_s": round(dt, 2), "response_tail": text[-300:],
                      "repaired": True})
            fixed += 1
        else:
            r["error"] = f"po naprawie: HTTP {status}: {json.dumps(data)[:160]}"
    per_cat = {}
    for r in summary["results"]:
        c = per_cat.setdefault(r["cat"], {"n": 0, "ok": 0})
        c["n"] += 1
        c["ok"] += int(r["ok"])
    ok = sum(r["ok"] for r in summary["results"])
    errs = sum(1 for r in summary["results"] if r["error"])
    lats = [r["latency_s"] for r in summary["results"] if r["latency_s"] is not None]
    summary.update({"ok": ok, "accuracy": round(ok / len(summary["results"]), 4),
                    "call_errors": errs, "per_category": per_cat,
                    "latency_avg_s": round(sum(lats) / len(lats), 2) if lats else None,
                    "latency_max_s": max(lats) if lats else None,
                    "repair_note": f"ponowiono zadania z błędami wywołania; naprawiono {fixed}"})
    path.write_text(json.dumps(summary, indent=2, ensure_ascii=False))
    print(f"{slug} po naprawie: {ok}/25 = {ok/25:.0%}, błędy: {errs}", flush=True)


if __name__ == "__main__":
    for slug in ["groq-gpt-oss-120b", "groq-qwen3.8-27b", "nvidia-kimi-k3.1-pro"]:
        print(f"== naprawa {slug} ==", flush=True)
        repair(slug)
