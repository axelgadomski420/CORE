#!/usr/bin/env python3
"""RADAR Stage 9 — static validation of the deployment package.

No Docker on the build VM, so the compose/Dockerfile layer is verified
statically (this script) and the runtime layer by the local harness +
infra/smoke.sh. This script fails (exit 1) when:

  1. infra/docker-compose.yml or infra/docker-compose.prod.yml is not
     valid YAML, or the prod compose lacks a required service;
  2. the prod compose build targets are missing from infra/Dockerfile;
  3. .env.production.example is incomplete: every REQUIRED variable from
     the API env schema (apps/api/src/config.ts) and the worker env
     schema (apps/worker/src/config.ts) must be present, and every
     variable in the example must be known to a schema or to compose
     (no stale names).

Required = declared in the zod schema without `.optional()` and without
`.default(...)`. Run from anywhere: paths resolve to the repo root.
"""
import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    print("FAIL: PyYAML is required (python3 -m pip install pyyaml)")
    sys.exit(1)

ROOT = Path(__file__).resolve().parent.parent
failures: list[str] = []


def schema_vars(ts_path: Path) -> tuple[set[str], set[str]]:
    """Return (all, required) env var names from a zod envSchema object."""
    text = ts_path.read_text()
    m = re.search(r"envSchema = z\.object\(\{(.*?)\n\}\);", text, re.S)
    if not m:
        failures.append(f"{ts_path.relative_to(ROOT)}: envSchema block not found")
        return set(), set()
    block = m.group(1)
    entries: dict[str, str] = {}
    current: str | None = None
    for line in block.splitlines():
        km = re.match(r"^  ([A-Z][A-Z0-9_]+):", line)
        if km:
            current = km.group(1)
            entries[current] = line
        elif current:
            entries[current] += "\n" + line
    all_vars = set(entries)
    required = {
        name
        for name, body in entries.items()
        if ".optional()" not in body and ".default(" not in body
    }
    return all_vars, required


def example_vars(path: Path) -> set[str]:
    keys = set()
    for line in path.read_text().splitlines():
        m = re.match(r"^([A-Z][A-Z0-9_]+)=", line)
        if m:
            keys.add(m.group(1))
    return keys


# 1. YAML validity + prod services -------------------------------------------
compose_docs = {}
for name in ("docker-compose.yml", "docker-compose.prod.yml"):
    p = ROOT / "infra" / name
    try:
        compose_docs[name] = yaml.safe_load(p.read_text())
        print(f"ok: {name} parses as YAML")
    except Exception as e:  # noqa: BLE001
        failures.append(f"infra/{name}: invalid YAML: {e}")

prod = compose_docs.get("docker-compose.prod.yml") or {}
services = set((prod.get("services") or {}).keys())
for svc in ("postgres", "api", "worker", "web"):
    if svc not in services:
        failures.append(f"docker-compose.prod.yml: missing service '{svc}'")
    else:
        print(f"ok: prod compose service '{svc}' present")

# 2. Dockerfile targets referenced by prod compose ----------------------------
dockerfile = (ROOT / "infra" / "Dockerfile").read_text()
stages = set(re.findall(r"^FROM .* AS (\w+)", dockerfile, re.M))
for svc in ("api", "worker", "web"):
    build = ((prod.get("services") or {}).get(svc) or {}).get("build") or {}
    target = build.get("target")
    if target and target not in stages:
        failures.append(f"docker-compose.prod.yml: service '{svc}' targets missing Dockerfile stage '{target}'")
    elif target:
        print(f"ok: Dockerfile stage '{target}' exists for service '{svc}'")

if not (ROOT / ".dockerignore").exists():
    failures.append(".dockerignore missing at repo root")

# 3. Env completeness ----------------------------------------------------------
api_all, api_req = schema_vars(ROOT / "apps/api/src/config.ts")
worker_all, worker_req = schema_vars(ROOT / "apps/worker/src/config.ts")
known = api_all | worker_all
required = api_req | worker_req
example = example_vars(ROOT / ".env.production.example")
# Variables consumed by compose itself (not by app code).
compose_only = {"POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "RADAR_WEB_PORT"}

missing = sorted(required - example)
for var in missing:
    failures.append(f".env.production.example: missing REQUIRED variable {var}")
if not missing:
    print(f"ok: all {len(required)} required env vars documented in .env.production.example")

stale = sorted(example - known - compose_only)
for var in stale:
    failures.append(f".env.production.example: unknown variable {var} (not in any env schema or compose)")
if not stale:
    print(f"ok: no stale variables in .env.production.example ({len(example)} documented)")

optional_missing = sorted((known - required) - example)
for var in optional_missing:
    failures.append(f".env.production.example: optional variable {var} not documented")
if not optional_missing:
    print(f"ok: all {len(known)} schema variables documented (required + optional)")

if failures:
    print("\nDEPLOY PACKAGE CHECK FAILED:")
    for f in failures:
        print(f"  - {f}")
    sys.exit(1)
print("\nDEPLOY PACKAGE CHECK PASSED")
