# guards-md-py

> This is the first copy of the Python version, from 27 December 2026. AgentOS's own tests still run it. To use it: `pip install guards-md`, [documentation](https://github.com/framerslab/guards.md/tree/master/packages/guards-md-py).

Zero-dependency Python 3.9+ reference implementation of the `GUARDS.md` 1.0 open file format, monotonic directory policy inheritance, `deny_paths` glob matching, `GUARDRAILS.md` conversion, and bounded-lookahead streaming PII and secret redaction.

## Usage

Copy `guards_md.py` into any Python 3.9+ project (LangGraph, CrewAI, FastAPI, PydanticAI, or custom worker services) with zero external packages:

```python
from pathlib import Path
from guards_md import guard_stream, match_deny_path, merge_guards_policies, parse_guards_policy

policy = parse_guards_policy(Path("GUARDS.md").read_text(encoding="utf-8"))
assert match_deny_path("apps/web/.env.production", policy["piiRedaction"]["denyPaths"])

for safe_chunk in guard_stream(token_iterator, holdback_chars=policy["piiRedaction"]["holdbackChars"]):
    emit_to_client(safe_chunk)
```

## Conformance

Run the shared cross-language conformance fixtures (`conformance/guards-md-v1/fixtures.json`):

```bash
python3 -m unittest discover -s packages/guards-md-py -p "test_*.py" -v
```
