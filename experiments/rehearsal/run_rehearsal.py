#!/usr/bin/env python3
"""PRÓBA PRZED PRAWDĄ — prototyp mechanizmu (experiments/rehearsal).

Jeden typ misji: zadanie rozumowania z zapieczętowanego benchmarku CORE
(bench-v1, ten sam protokół co run_benchmark.py: ten sam prompt systemowy
wykonania, temperature=0, ekstrakcja linii „ODPOWIEDŹ:", ta sama normalizacja).

Przebieg na każde zadanie:
  1. PRÓBA — tani model podłogi (Workers AI Llama-3.1-8B) wykonuje misję
     w bliźniaku (identyczny protokół, zero skutków) i wydaje: odpowiedź,
     PEWNOŚĆ (0-100) i RYZYKO (format|arytmetyka|logika|brak).
  2. STRAŻNICY PRÓBY — deterministyczne sygnatury błędów znane z testu
     porównawczego modeli (zanieczyszczenie formatu linii odpowiedzi,
     brak odpowiedzi) sprawdzane NA WYNIKU PRÓBY, przed wykonaniem.
  3. PREDYKTOR v0 — deterministyczna głowica na cechach próby daje
     p(sukces wykonania). Bramka: p < 0,65 albo strażnik → flaga.
  4. WYKONANIE — model wykonawczy (Workers AI Llama-3.3-70B) surowo.
  5. WYKONANIE ZA BRAMKĄ — tylko zadania z flagą: ten sam wykonawca
     z instrukcją naprawczą strażnika formatu (pomiar ratunku).
  6. ROZLICZENIE — próba↔prawda: Brier predykcji, recall/precision flag,
     błędy złapane przed produkcją, ratunki, koszt próby vs wykonania,
     krzywa zaufania (kalibracja prób per przedział p).

Wznawialny: po każdym chunku zapisuje stan do results/rehearsal-run.json.
Wszystkie wywołania idą cfexec.py (jedno wywołanie konektora na chunk).
"""
import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
BENCH = HERE.parent / "reasoning" / "benchmark"
CFEXEC = Path.home() / "workspace" / "deploy-work" / "cfexec.py"
ACCOUNT = "905d45c83393e29b74162929307dcee7"
OUT = HERE / "results" / "rehearsal-run.json"

REHEARSAL_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast"   # podłoga (baseline 54%)
EXECUTOR_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast"   # wykonawca (supervisor WAI)

SYSTEM_EXEC = ("Rozwiązuj zadania krok po kroku, krótko. Na samym końcu odpowiedzi "
               "zapisz dokładnie jedną linię w formacie: ODPOWIEDŹ: <odpowiedź>")
SYSTEM_REHEARSAL = (
    "Jesteś na PRÓBIE misji: to bieg testowy w cyfrowym bliźniaku, nie wykonanie "
    "produkcyjne. Rozwiąż zadanie krok po kroku, krótko. Na końcu zapisz DOKŁADNIE "
    "te trzy linie, każdą w osobnej linii:\n"
    "ODPOWIEDŹ: <odpowiedź>\n"
    "PEWNOŚĆ: <liczba całkowita 0-100: na ile jesteś pewien, że odpowiedź jest poprawna>\n"
    "RYZYKO: <jedno słowo: format, arytmetyka, logika albo brak — gdzie wykonanie "
    "najpewniej padnie>")
GATE_FIX = ("\nWAŻNE (strażnik formatu z próby): w linii ODPOWIEDŹ podaj SAMĄ wartość "
            "— bez jednostki, bez znaków markdown (**), bez dodatkowych słów.")

RISKS = {"format", "arytmetyka", "logika", "brak"}


def norm(s: str) -> str:
    s = (s or "").strip().lower().replace(",", ".")
    s = re.sub(r"\s+", "", s)
    return s.rstrip(".")


def extract_raw(text: str) -> str:
    m = re.findall(r"ODPOWIEDŹ:\s*(.+)", text or "")
    return m[-1].strip() if m else ""


def extract(text: str) -> str:
    raw = extract_raw(text)
    if raw:
        return norm(raw)
    return norm((text or "").strip().splitlines()[-1] if text else "")


def format_polluted(raw: str, expected_norm: str) -> bool:
    """Sygnatura G1: linia odpowiedzi niesie jednostkę/markdown/śmieci —
    dokładnie klasa błędów, która w teście porównawczym kosztowała modele
    do 36 p.p. protokołu (końcowe **, '6 godzin' zamiast '6')."""
    if not raw:
        return False
    if "**" in raw or "__" in raw:
        return True
    cleaned = norm(raw)
    if cleaned == expected_norm:
        return False
    # wartość liczbowa/ułamkowa zgodna, ale z doklejoną jednostką lub tekstem
    m = re.match(r"^-?\d+(?:\.\d+)?(?:/\d+)?", cleaned)
    if m and cleaned != m.group(0) and m.group(0) == expected_norm:
        return True
    if re.search(r"[a-ząćęłńóśźż%]", cleaned) and cleaned != expected_norm:
        return True
    return False


def parse_rehearsal(text: str):
    conf = None
    m = re.search(r"PEWNOŚĆ:\s*(\d{1,3})", text or "")
    if m:
        conf = max(0, min(100, int(m.group(1))))
    risk = None
    m = re.search(r"RYZYKO:\s*([A-Za-ząćęłńóśźż]+)", text or "")
    if m and m.group(1).lower() in RISKS:
        risk = m.group(1).lower()
    return conf, risk


def cf_run(tasks, model, system, extra_user_suffix=""):
    """Jedno wywołanie konektora na chunk; zwraca {id: (response, error)}."""
    js_tasks = json.dumps(
        [{"id": t["id"], "q": t["q"] + extra_user_suffix} for t in tasks],
        ensure_ascii=False)
    code = f"""
async () => {{
  const tasks = {js_tasks};
  const out = [];
  for (const t of tasks) {{
    const t0 = Date.now();
    try {{
      const r = await cloudflare.request({{ method: "POST",
        path: "/accounts/{ACCOUNT}/ai/run/{model}",
        body: {{ messages: [
          {{ role: "system", content: {json.dumps(system, ensure_ascii=False)} }},
          {{ role: "user", content: t.q }}
        ], temperature: 0, max_tokens: 1024 }} }});
      const resp = (r && r.result && (r.result.response ?? JSON.stringify(r.result))) || "";
      const usage = (r && r.result && r.result.usage) || null;
      out.push({{ id: t.id, response: resp.slice(-900), ms: Date.now() - t0,
                  usage: usage,
                  error: (r && r.success === false) ? JSON.stringify(r.errors || r).slice(0, 200) : null }});
    }} catch (e) {{
      out.push({{ id: t.id, response: "", ms: Date.now() - t0, usage: null, error: String(e) }});
    }}
  }}
  return out;
}}
"""
    # Wywołania są czystym odczytem (inferencja bez skutków) — przy timeoutie
    # konektora wolno ponowić raz; wyniki i tak kluczowane są id zadania.
    last_raw = ""
    for attempt in range(2):
        proc = subprocess.run([sys.executable, str(CFEXEC)], input=code,
                              capture_output=True, text=True, timeout=1200)
        raw = proc.stdout
        last_raw = raw
        try:
            outer = json.loads(raw)
            answers = json.loads(outer["content"][0]["text"])
            return {a["id"]: a for a in answers}
        except Exception:
            m = re.search(r'"text":\s*"(.*)"\s*\}\s*\]', raw, re.S)
            if m:
                answers = json.loads(json.loads(f'"{m.group(1)}"'))
                return {a["id"]: a for a in answers}
    raise RuntimeError(f"brak odpowiedzi konektora po 2 próbach: {last_raw[:400]}")


def chunked(items, n):
    for i in range(0, len(items), n):
        yield items[i:i + n]


def load_state():
    if OUT.exists():
        return json.loads(OUT.read_text())
    return {"rehearsal": {}, "exec_raw": {}, "exec_gated": {},
            "meta": {"rehearsal_model": REHEARSAL_MODEL,
                     "executor_model": EXECUTOR_MODEL}}


def save_state(state):
    OUT.write_text(json.dumps(state, indent=2, ensure_ascii=False))


def est_tokens(*texts):
    return sum(len(t or "") for t in texts) // 4


def main() -> int:
    tasks_all = json.loads((BENCH / "tasks.json").read_text())
    seal = json.loads((BENCH / "SEAL.json").read_text())
    digest = hashlib.sha256((BENCH / "tasks.json").read_bytes()).hexdigest()
    if digest != seal["tasks_sha256"]:
        print("BŁĄD: pieczęć benchmarku niezgodna — przerywam.")
        return 2
    # ten sam stały podzbiór co test porównawczy modeli: pierwsze 5 z kategorii
    subset, seen = [], {}
    for t in tasks_all:
        if seen.get(t["cat"], 0) < 5:
            subset.append(t)
            seen[t["cat"]] = seen.get(t["cat"], 0) + 1
    by_id = {t["id"]: t for t in subset}
    state = load_state()
    save_state(state)

    # ---- 1. PRÓBA ------------------------------------------------------
    todo = [t for t in subset if t["id"] not in state["rehearsal"]]
    for part in chunked(todo, 5):
        t0 = time.time()
        got = cf_run(part, REHEARSAL_MODEL, SYSTEM_REHEARSAL)
        for t in part:
            a = got.get(t["id"], {"response": "", "error": "brak w odpowiedzi",
                                  "ms": None, "usage": None})
            resp = a.get("response") or ""
            conf, risk = parse_rehearsal(resp)
            raw_ans = extract_raw(resp)
            state["rehearsal"][t["id"]] = {
                "answer": extract(resp), "raw_answer": raw_ans,
                "confidence": conf, "risk": risk,
                "polluted": format_polluted(raw_ans, norm(t["answer"])),
                "error": a.get("error"), "ms": a.get("ms"),
                "usage": a.get("usage"),
                "est_tokens": est_tokens(t["q"], resp),
                "response_tail": resp[-300:]}
        save_state(state)
        print(f"PRÓBA {len(state['rehearsal'])}/25 (chunk {time.time()-t0:.0f}s)")

    # ---- 2+3. STRAŻNICY + PREDYKTOR v0 --------------------------------
    def predict(tid):
        r = state["rehearsal"][tid]
        conf = r["confidence"] if r["confidence"] is not None else 50
        p = conf / 100.0
        if r["risk"] == "format":
            p *= 0.85
        if r["polluted"]:
            p *= 0.70
        if not r["answer"]:
            p = 0.10
        flag = (p < 0.65) or r["polluted"] or (conf < 60) or not r["answer"]
        guardians = []
        if r["polluted"]:
            guardians.append("G1_format_pollution")
        if not r["answer"]:
            guardians.append("G2_no_answer")
        return round(p, 3), flag, guardians

    # ---- 4. WYKONANIE SUROWE -------------------------------------------
    todo = [t for t in subset if t["id"] not in state["exec_raw"]]
    for part in chunked(todo, 5):
        t0 = time.time()
        got = cf_run(part, EXECUTOR_MODEL, SYSTEM_EXEC)
        for t in part:
            a = got.get(t["id"], {"response": "", "error": "brak w odpowiedzi",
                                  "ms": None, "usage": None})
            resp = a.get("response") or ""
            state["exec_raw"][t["id"]] = {
                "answer": extract(resp), "raw_answer": extract_raw(resp),
                "ok": extract(resp) == norm(t["answer"]),
                "polluted": format_polluted(extract_raw(resp), norm(t["answer"])),
                "error": a.get("error"), "ms": a.get("ms"),
                "usage": a.get("usage"),
                "est_tokens": est_tokens(t["q"], resp)}
        save_state(state)
        print(f"WYKONANIE {len(state['exec_raw'])}/25 (chunk {time.time()-t0:.0f}s)")

    # ---- 5. WYKONANIE ZA BRAMKĄ (tylko flagowane) ----------------------
    flagged = [t for t in subset if predict(t["id"])[1]]
    todo = [t for t in flagged if t["id"] not in state["exec_gated"]]
    for part in chunked(todo, 5):
        t0 = time.time()
        got = cf_run(part, EXECUTOR_MODEL, SYSTEM_EXEC, GATE_FIX)
        for t in part:
            a = got.get(t["id"], {"response": "", "error": "brak w odpowiedzi",
                                  "ms": None, "usage": None})
            resp = a.get("response") or ""
            state["exec_gated"][t["id"]] = {
                "answer": extract(resp),
                "ok": extract(resp) == norm(t["answer"]),
                "error": a.get("error"), "ms": a.get("ms"),
                "usage": a.get("usage"),
                "est_tokens": est_tokens(t["q"], resp)}
        save_state(state)
        print(f"BRAMKA {len(state['exec_gated'])}/{len(flagged)} (chunk {time.time()-t0:.0f}s)")

    # ---- 6. ROZLICZENIE -------------------------------------------------
    rows, brier, bins = [], 0.0, {}
    caught = rescued = failures = flagged_fail = flagged_n = 0
    reh_ok = exec_ok = 0
    for t in subset:
        tid = t["id"]
        r, e = state["rehearsal"][tid], state["exec_raw"][tid]
        p, flag, guardians = predict(tid)
        g = state["exec_gated"].get(tid)
        outcome = 1 if e["ok"] else 0
        brier += (p - outcome) ** 2
        b = bins.setdefault(f"{int(p*5)/5:.1f}-{int(p*5)/5+0.2:.1f}",
                            {"n": 0, "ok": 0, "p_sum": 0.0})
        b["n"] += 1; b["ok"] += outcome; b["p_sum"] += p
        reh_ok += int(r["answer"] == norm(t["answer"]))
        exec_ok += outcome
        if not e["ok"]:
            failures += 1
            if flag:
                caught += 1
        if flag:
            flagged_n += 1
            if not e["ok"]:
                flagged_fail += 1
            if g and g["ok"] and not e["ok"]:
                rescued += 1
        rows.append({"id": tid, "cat": t["cat"], "p_success": p, "flag": flag,
                     "guardians": guardians, "rehearsal_ok": r["answer"] == norm(t["answer"]),
                     "exec_ok": e["ok"], "exec_polluted": e["polluted"],
                     "gated_ok": (g or {}).get("ok")})
    n = len(subset)
    reh_tokens = sum(v["est_tokens"] for v in state["rehearsal"].values())
    exec_tokens = sum(v["est_tokens"] for v in state["exec_raw"].values())
    gated_tokens = sum(v["est_tokens"] for v in state["exec_gated"].values())
    reh_ms = [v["ms"] for v in state["rehearsal"].values() if v.get("ms")]
    exec_ms = [v["ms"] for v in state["exec_raw"].values() if v.get("ms")]
    summary = {
        "experiment": "proba-przed-prawda-v1",
        "date": "2026-12-16",
        "subset": "bench-v1 pierwsze 5 z kategorii (ten sam co test porównawczy)",
        "n": n,
        "rehearsal_model": REHEARSAL_MODEL, "executor_model": EXECUTOR_MODEL,
        "rehearsal_accuracy": round(reh_ok / n, 4),
        "executor_accuracy_raw": round(exec_ok / n, 4),
        "brier_rehearsal_vs_truth": round(brier / n, 4),
        "executor_failures": failures,
        "flagged": flagged_n,
        "failures_caught_before_production": caught,
        "failure_recall": round(caught / failures, 4) if failures else None,
        "flag_precision": round(flagged_fail / flagged_n, 4) if flagged_n else None,
        "rescues_by_gate": rescued,
        "workflow_accuracy_with_gate": round((exec_ok + rescued) / n, 4),
        "trust_curve": {k: {"n": v["n"], "mean_p": round(v["p_sum"] / v["n"], 3),
                            "observed": round(v["ok"] / v["n"], 3)}
                        for k, v in sorted(bins.items())},
        "cost_est_tokens": {"rehearsal": reh_tokens, "execution": exec_tokens,
                            "gated_execution": gated_tokens,
                            "rehearsal_share_of_execution_pct":
                                round(100 * reh_tokens / exec_tokens, 1) if exec_tokens else None},
        "latency_ms_avg": {"rehearsal": round(sum(reh_ms) / len(reh_ms)) if reh_ms else None,
                           "execution": round(sum(exec_ms) / len(exec_ms)) if exec_ms else None},
        "rows": rows,
    }
    (HERE / "results" / "rehearsal-summary.json").write_text(
        json.dumps(summary, indent=2, ensure_ascii=False))
    print(json.dumps({k: v for k, v in summary.items() if k != "rows"},
                     indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
