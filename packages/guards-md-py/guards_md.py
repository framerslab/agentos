"""
guards_md.py: Zero-dependency Python 3.9+ reference implementation of the
GUARDS.md 1.0 open file format, monotonic directory policy inheritance,
deny_paths glob matching, GUARDRAILS.md converter, and bounded-lookahead
streaming PII/secret redaction.

Uses Python standard library modules only.
"""

from __future__ import annotations

import copy
import posixpath
import re
from typing import Any, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

SECRET_PII_CATEGORIES: Tuple[str, ...] = (
    "PEM_PRIVATE_KEY",
    "OPENAI_KEY",
    "ANTHROPIC_KEY",
    "GITHUB_PAT",
    "AWS_KEY",
    "GCP_API_KEY",
    "STRIPE_KEY",
    "SLACK_TOKEN",
    "JWT_BEARER",
    "DATABASE_URI",
    "NPM_TOKEN",
    "SENDGRID_KEY",
    "HUGGINGFACE_TOKEN",
    "DOCKER_PAT",
    "DIGITALOCEAN_TOKEN",
    "TWILIO_KEY",
    "ENV_SECRET_ASSIGNMENT",
    "API_KEY",
)

FINANCIAL_PII_CATEGORIES: Tuple[str, ...] = (
    "CREDIT_CARD",
    "IBAN",
    "ROUTING_NUMBER",
    "TIN_EIN",
)

CLINICAL_PII_CATEGORIES: Tuple[str, ...] = (
    "NPI",
    "MRN",
)

PERSONAL_PII_CATEGORIES: Tuple[str, ...] = (
    "SSN",
    "EMAIL",
    "PHONE",
    "IP_ADDRESS",
    "MAC_ADDRESS",
    "DATE_OF_BIRTH",
    "PASSPORT",
    "DRIVERS_LICENSE",
    "STREET_ADDRESS",
    "SOCIAL_HANDLE",
    "CRYPTO_ADDRESS",
)

ALL_PII_CATEGORIES = frozenset(
    SECRET_PII_CATEGORIES
    + FINANCIAL_PII_CATEGORIES
    + CLINICAL_PII_CATEGORIES
    + PERSONAL_PII_CATEGORIES
    + ("CUSTOM_DENYLIST",)
)

VALID_PRESETS = frozenset(("pii", "financial", "clinical", "secrets"))
VALID_STYLES = frozenset(("placeholder", "indexed-placeholder", "mask", "hash", "category-tag"))
FORBIDDEN_KEYS = frozenset(("__proto__", "prototype", "constructor"))

TEXT_BOUNDARY_RANK: Dict[str, int] = {
    "off": 0,
    "flag": 1,
    "redact": 2,
    "block": 3,
}

TOOL_CALL_BOUNDARY_RANK: Dict[str, int] = {
    "off": 0,
    "flag": 1,
    "block_secrets": 2,
    "redact": 3,
    "block": 4,
}

MEMORY_WRITE_BOUNDARY_RANK: Dict[str, int] = {
    "off": 0,
    "flag": 1,
    "redact": 2,
    "verify_and_redact": 3,
    "block": 4,
}


class GuardsPolicyParseError(ValueError):
    """Raised when GUARDS.md frontmatter is malformed, duplicated, or unsupported."""

    def __init__(self, message: str, line: Optional[int] = None) -> None:
        self.line = line
        prefix = f"GUARDS.md line {line}: " if line is not None else "GUARDS.md: "
        super().__init__(f"{prefix}{message}")


def create_default_guards_policy() -> Dict[str, Any]:
    """Return the default strict GUARDS.md 1.0 policy (enforce mode, deny-all vault)."""
    return {
        "guardsSpec": "1.0",
        "issuer": "Framers Lab, Inc.",
        "standard": "AgentOS Guardrails",
        "license": "Apache-2.0",
        "mode": "enforce",
        "preset": "coding-agent",
        "allowSubdirRelax": False,
        "boundaries": {
            "input": "redact",
            "toolCall": "block_secrets",
            "toolOutput": "redact",
            "streamOutput": "redact",
            "memoryWrite": "verify_and_redact",
        },
        "piiRedaction": {
            "enabled": True,
            "presets": ["pii", "financial", "clinical", "secrets"],
            "style": "placeholder",
            "codeDiffImmunity": True,
            "holdbackChars": 256,
            "maxTokenChars": 2048,
            "maxBlockChars": 4096,
            "vaultEnabled": False,
            "vaultAllowTools": {},
            "denyPaths": ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*id_rsa*"],
            "allowlist": [],
            "denylist": [],
        },
        "premiseGuard": {
            "enabled": True,
            "cueGate": True,
            "minConfidence": 0.7,
            "revisions": "allow",
            "failOpen": True,
        },
    }


def _strip_inline_comment(raw: str) -> str:
    in_single = False
    in_double = False
    i = 0
    while i < len(raw):
        ch = raw[i]
        if in_double and ch == "\\" and i + 1 < len(raw):
            i += 2
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double and (i == 0 or raw[i - 1].isspace()):
            return raw[:i].strip()
        i += 1
    return raw.strip()


def _unquote_string(val: str, line_num: int) -> str:
    if val.startswith('"'):
        if not val.endswith('"') or len(val) < 2:
            raise GuardsPolicyParseError("Unterminated double-quoted string", line_num)
        return val[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    if val.startswith("'"):
        if not val.endswith("'") or len(val) < 2:
            raise GuardsPolicyParseError("Unterminated single-quoted string", line_num)
        return val[1:-1].replace("''", "'")
    return val


def _parse_scalar(raw: str, line_num: int) -> Any:
    cleaned = _strip_inline_comment(raw)
    if cleaned.startswith("[") and cleaned.endswith("]"):
        inner = cleaned[1:-1].strip()
        if not inner:
            return []
        items: List[str] = []
        current: List[str] = []
        in_single = False
        in_double = False
        i = 0
        while i < len(inner):
            ch = inner[i]
            if in_double and ch == "\\" and i + 1 < len(inner):
                current.append(ch)
                current.append(inner[i + 1])
                i += 2
                continue
            if ch == "'" and not in_double:
                in_single = not in_single
                current.append(ch)
            elif ch == '"' and not in_single:
                in_double = not in_double
                current.append(ch)
            elif ch == "," and not in_single and not in_double:
                items.append(_unquote_string("".join(current).strip(), line_num))
                current = []
            else:
                current.append(ch)
            i += 1
        if in_single or in_double:
            raise GuardsPolicyParseError("Unterminated quote inside inline array", line_num)
        tail = "".join(current).strip()
        if tail:
            items.append(_unquote_string(tail, line_num))
        return items
    if cleaned == "true":
        return True
    if cleaned == "false":
        return False
    if re.fullmatch(r"-?\d+(?:\.\d+)?", cleaned):
        return float(cleaned) if "." in cleaned else int(cleaned)
    return _unquote_string(cleaned, line_num)


def _expect_bool(val: Any, key: str, line_num: int) -> bool:
    if not isinstance(val, bool):
        raise GuardsPolicyParseError(f"Expected boolean for {key}", line_num)
    return val


def _expect_pos_int(val: Any, key: str, line_num: int) -> int:
    if isinstance(val, bool) or not isinstance(val, int) or val < 1:
        raise GuardsPolicyParseError(f"Expected positive integer for {key}", line_num)
    return val


def _expect_str_list(val: Any, key: str, line_num: int) -> List[str]:
    if not isinstance(val, list) or any(not isinstance(item, str) for item in val):
        raise GuardsPolicyParseError(f"Expected string array for {key}", line_num)
    return list(val)


def parse_guards_policy(markdown: str) -> Dict[str, Any]:
    """Parse GUARDS.md YAML frontmatter strictly according to GUARDS.md 1.0."""
    lines = markdown.replace("\r\n", "\n").split("\n")
    if not lines or lines[0].strip() != "---":
        raise GuardsPolicyParseError('Missing opening YAML frontmatter delimiter "---"', 1)

    end_idx = -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx == -1:
        raise GuardsPolicyParseError('Missing closing YAML frontmatter delimiter "---"')

    root: Dict[str, Any] = {}
    seen_paths = set()
    current_section: Optional[str] = None
    current_submap: Optional[str] = None
    current_list_target: Optional[Tuple[Dict[str, Any], str]] = None

    for i in range(1, end_idx):
        line_num = i + 1
        raw_line = lines[i]
        trimmed = raw_line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue

        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if indent % 2 != 0:
            raise GuardsPolicyParseError("Indentation must use multiples of 2 spaces", line_num)

        if trimmed.startswith("- "):
            if current_list_target is None:
                raise GuardsPolicyParseError("Unexpected list item without a parent key", line_num)
            parent_map, target_key = current_list_target
            arr = parent_map.get(target_key)
            if not isinstance(arr, list):
                raise GuardsPolicyParseError(f'Cannot append list item to non-array "{target_key}"', line_num)
            item_val = _parse_scalar(trimmed[2:], line_num)
            if not isinstance(item_val, str):
                raise GuardsPolicyParseError("Block list items must be strings", line_num)
            arr.append(item_val)
            continue

        current_list_target = None
        colon_idx = trimmed.find(":")
        if colon_idx <= 0:
            raise GuardsPolicyParseError(f'Malformed key-value line "{trimmed}"', line_num)

        key = trimmed[:colon_idx].strip()
        if key in FORBIDDEN_KEYS:
            raise GuardsPolicyParseError(f'Forbidden key "{key}"', line_num)
        rest = _strip_inline_comment(trimmed[colon_idx + 1 :])

        if indent == 0:
            current_section = None
            current_submap = None
            if key in seen_paths:
                raise GuardsPolicyParseError(f'Duplicate key "{key}"', line_num)
            seen_paths.add(key)
            if not rest:
                root[key] = {}
                current_section = key
            else:
                root[key] = _parse_scalar(rest, line_num)
        elif indent == 2:
            if current_section is None:
                raise GuardsPolicyParseError(f'Indented key "{key}" has no parent section', line_num)
            current_submap = None
            parent_obj = root[current_section]
            path_key = f"{current_section}.{key}"
            if path_key in seen_paths:
                raise GuardsPolicyParseError(f'Duplicate key "{path_key}"', line_num)
            seen_paths.add(path_key)
            if not rest:
                if key == "vault_allow_tools":
                    parent_obj[key] = {}
                    current_submap = key
                else:
                    parent_obj[key] = []
                    current_list_target = (parent_obj, key)
            elif rest == "{}":
                parent_obj[key] = {}
            else:
                parent_obj[key] = _parse_scalar(rest, line_num)
        elif indent == 4:
            if current_section is None or current_submap is None:
                raise GuardsPolicyParseError(f'Deeply indented key "{key}" has no nested map parent', line_num)
            sub_obj = root[current_section][current_submap]
            tool_key = _unquote_string(key, line_num)
            if tool_key in FORBIDDEN_KEYS:
                raise GuardsPolicyParseError(f'Forbidden tool key "{tool_key}"', line_num)
            path_key = f"{current_section}.{current_submap}.{tool_key}"
            if path_key in seen_paths:
                raise GuardsPolicyParseError(f'Duplicate key "{path_key}"', line_num)
            seen_paths.add(path_key)
            if not rest:
                sub_obj[tool_key] = []
                current_list_target = (sub_obj, tool_key)
            else:
                sub_obj[tool_key] = _parse_scalar(rest, line_num)
        else:
            raise GuardsPolicyParseError("Maximum nesting depth (4 spaces) exceeded", line_num)

    policy = create_default_guards_policy()

    if "guards_spec" in root and str(root["guards_spec"]) != "1.0":
        raise GuardsPolicyParseError(
            f'Unsupported guards_spec version "{root["guards_spec"]}" (expected "1.0")'
        )
    if isinstance(root.get("issuer"), str) and root["issuer"].strip():
        policy["issuer"] = root["issuer"].strip()
    if isinstance(root.get("standard"), str) and root["standard"].strip():
        policy["standard"] = root["standard"].strip()
    if isinstance(root.get("license"), str) and root["license"].strip():
        policy["license"] = root["license"].strip()
    if "mode" in root:
        if root["mode"] not in ("enforce", "dry-run"):
            raise GuardsPolicyParseError(f'Invalid mode "{root["mode"]}"')
        policy["mode"] = root["mode"]
    if "preset" in root:
        if root["preset"] not in ("coding-agent", "support-vault", "clinical-building-block", "custom"):
            raise GuardsPolicyParseError(f'Invalid preset "{root["preset"]}"')
        policy["preset"] = root["preset"]
    if "allow_subdir_relax" in root:
        policy["allowSubdirRelax"] = _expect_bool(root["allow_subdir_relax"], "allow_subdir_relax", 1)

    boundaries = root.get("boundaries")
    if isinstance(boundaries, dict):
        for field, target, rank_map in (
            ("input", "input", TEXT_BOUNDARY_RANK),
            ("tool_call", "toolCall", TOOL_CALL_BOUNDARY_RANK),
            ("tool_output", "toolOutput", TEXT_BOUNDARY_RANK),
            ("stream_output", "streamOutput", TEXT_BOUNDARY_RANK),
            ("memory_write", "memoryWrite", MEMORY_WRITE_BOUNDARY_RANK),
        ):
            if field in boundaries:
                val = boundaries[field]
                if not isinstance(val, str) or val not in rank_map:
                    raise GuardsPolicyParseError(f'Invalid boundaries.{field} action "{val}"')
                policy["boundaries"][target] = val

    pii = root.get("pii_redaction")
    if isinstance(pii, dict):
        pr = policy["piiRedaction"]
        if "enabled" in pii:
            pr["enabled"] = _expect_bool(pii["enabled"], "pii_redaction.enabled", 1)
        if "presets" in pii:
            items = _expect_str_list(pii["presets"], "pii_redaction.presets", 1)
            for item in items:
                if item not in VALID_PRESETS:
                    raise GuardsPolicyParseError(f'Unknown PII preset "{item}"')
            pr["presets"] = items
        if "categories" in pii:
            items = _expect_str_list(pii["categories"], "pii_redaction.categories", 1)
            for item in items:
                if item not in ALL_PII_CATEGORIES:
                    raise GuardsPolicyParseError(f'Unknown PII category "{item}"')
            pr["categories"] = items
        if "style" in pii:
            if not isinstance(pii["style"], str) or pii["style"] not in VALID_STYLES:
                raise GuardsPolicyParseError(f'Unknown redaction style "{pii["style"]}"')
            pr["style"] = pii["style"]
        if "code_diff_immunity" in pii:
            pr["codeDiffImmunity"] = _expect_bool(pii["code_diff_immunity"], "pii_redaction.code_diff_immunity", 1)
        if "holdback_chars" in pii:
            pr["holdbackChars"] = _expect_pos_int(pii["holdback_chars"], "pii_redaction.holdback_chars", 1)
        if "max_token_chars" in pii:
            pr["maxTokenChars"] = _expect_pos_int(pii["max_token_chars"], "pii_redaction.max_token_chars", 1)
        if "max_block_chars" in pii:
            pr["maxBlockChars"] = _expect_pos_int(pii["max_block_chars"], "pii_redaction.max_block_chars", 1)
        if "vault_enabled" in pii:
            pr["vaultEnabled"] = _expect_bool(pii["vault_enabled"], "pii_redaction.vault_enabled", 1)
        if "vault_allow_tools" in pii:
            vat = pii["vault_allow_tools"]
            if isinstance(vat, list):
                if len(vat) > 0:
                    raise GuardsPolicyParseError(
                        "pii_redaction.vault_allow_tools must map tool names to explicit argument-key arrays"
                    )
                pr["vaultAllowTools"] = {}
            elif isinstance(vat, dict):
                allow_map: Dict[str, List[str]] = {}
                for tool_name, keys_val in vat.items():
                    allow_map[tool_name] = _expect_str_list(
                        keys_val, f"pii_redaction.vault_allow_tools.{tool_name}", 1
                    )
                pr["vaultAllowTools"] = allow_map
            else:
                raise GuardsPolicyParseError("Invalid pii_redaction.vault_allow_tools map")
        if "deny_paths" in pii:
            pr["denyPaths"] = _expect_str_list(pii["deny_paths"], "pii_redaction.deny_paths", 1)
        if "allowlist" in pii:
            pr["allowlist"] = _expect_str_list(pii["allowlist"], "pii_redaction.allowlist", 1)
        if "denylist" in pii:
            pr["denylist"] = _expect_str_list(pii["denylist"], "pii_redaction.denylist", 1)

    if "premise_guard" in root and "anti_gaslighting" in root:
        raise GuardsPolicyParseError(
            'Cannot declare both "premise_guard" and "anti_gaslighting" in the same GUARDS.md'
        )
    premise_label = "premise_guard" if "premise_guard" in root else "anti_gaslighting"
    pg = root.get("premise_guard") if "premise_guard" in root else root.get("anti_gaslighting")
    if pg is not None:
        if not isinstance(pg, dict):
            raise GuardsPolicyParseError(f"Expected block mapping for {premise_label}")
        valid_premise_keys = frozenset(("enabled", "cue_gate", "min_confidence", "revisions", "fail_open"))
        for k in pg:
            if k not in valid_premise_keys:
                raise GuardsPolicyParseError(f'Unknown {premise_label} key "{k}"')
        pout = policy["premiseGuard"]
        if "enabled" in pg:
            pout["enabled"] = _expect_bool(pg["enabled"], f"{premise_label}.enabled", 1)
        if "cue_gate" in pg:
            pout["cueGate"] = _expect_bool(pg["cue_gate"], f"{premise_label}.cue_gate", 1)
        if "min_confidence" in pg:
            mc = pg["min_confidence"]
            if isinstance(mc, bool) or not isinstance(mc, (int, float)) or mc < 0 or mc > 1:
                raise GuardsPolicyParseError(f"{premise_label}.min_confidence must be in [0, 1]")
            pout["minConfidence"] = float(mc)
        if "revisions" in pg:
            if pg["revisions"] not in ("allow", "deny"):
                raise GuardsPolicyParseError(f'Invalid {premise_label}.revisions "{pg["revisions"]}"')
            pout["revisions"] = pg["revisions"]
        if "fail_open" in pg:
            pout["failOpen"] = _expect_bool(pg["fail_open"], f"{premise_label}.fail_open", 1)

    return policy


def parse_guards_policy_safe(
    markdown: str, fallback: Optional[Dict[str, Any]] = None
) -> Dict[str, Any]:
    """Fail-closed wrapper returning {'ok': bool, 'policy': dict, 'error'?: str}."""
    try:
        return {"ok": True, "policy": parse_guards_policy(markdown)}
    except Exception as exc:
        return {
            "ok": False,
            "policy": copy.deepcopy(fallback) if fallback is not None else create_default_guards_policy(),
            "error": str(exc),
        }


def _union_preserve(a: Sequence[str], b: Sequence[str]) -> List[str]:
    out: List[str] = []
    seen = set()
    for item in list(a) + list(b):
        if item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _expand_categories(pii_policy: Dict[str, Any]) -> List[str]:
    if "categories" in pii_policy and pii_policy["categories"] is not None:
        return _union_preserve(pii_policy["categories"], [])
    out: List[str] = []
    for preset in pii_policy.get("presets", []):
        if preset == "secrets":
            out = _union_preserve(out, SECRET_PII_CATEGORIES)
        elif preset == "financial":
            out = _union_preserve(out, FINANCIAL_PII_CATEGORIES)
        elif preset == "clinical":
            out = _union_preserve(out, CLINICAL_PII_CATEGORIES)
        elif preset == "pii":
            out = _union_preserve(out, PERSONAL_PII_CATEGORIES)
    return out


def merge_guards_policies(parent: Dict[str, Any], child: Dict[str, Any]) -> Dict[str, Any]:
    """Merge parent and subdirectory policies with strict monotonic tightening."""
    allow_relax = bool(parent.get("allowSubdirRelax") and child.get("allowSubdirRelax"))
    if parent.get("allowSubdirRelax"):
        merged = copy.deepcopy(child)
        merged["allowSubdirRelax"] = allow_relax
        return merged

    pb = parent["boundaries"]
    cb = child["boundaries"]
    pp = parent["piiRedaction"]
    cp = child["piiRedaction"]
    pg_p = parent["premiseGuard"]
    pg_c = child["premiseGuard"]

    def stricter(a: str, b: str, rank: Dict[str, int]) -> str:
        return a if rank[a] >= rank[b] else b

    parent_allow_set = set(pp.get("allowlist", []))
    merged_allowlist = [x for x in cp.get("allowlist", []) if x in parent_allow_set]

    vault_allow: Dict[str, List[str]] = {}
    p_vat = pp.get("vaultAllowTools", {})
    c_vat = cp.get("vaultAllowTools", {})
    for tool_name, p_keys in p_vat.items():
        if tool_name not in c_vat:
            continue
        c_set = set(c_vat[tool_name])
        inter = [k for k in p_keys if k in c_set]
        if inter:
            vault_allow[tool_name] = inter

    merged_pii: Dict[str, Any] = {
        "enabled": bool(pp["enabled"] or cp["enabled"]),
        "presets": _union_preserve(pp["presets"], cp["presets"]),
        "style": pp["style"],
        "codeDiffImmunity": bool(pp["codeDiffImmunity"] and cp["codeDiffImmunity"]),
        "holdbackChars": max(pp["holdbackChars"], cp["holdbackChars"]),
        "maxTokenChars": max(pp["maxTokenChars"], cp["maxTokenChars"]),
        "maxBlockChars": max(pp["maxBlockChars"], cp["maxBlockChars"]),
        "vaultEnabled": bool(pp["vaultEnabled"] and cp["vaultEnabled"]),
        "vaultAllowTools": vault_allow,
        "denyPaths": _union_preserve(pp["denyPaths"], cp["denyPaths"]),
        "allowlist": merged_allowlist,
        "denylist": _union_preserve(pp["denylist"], cp["denylist"]),
    }
    if "categories" in pp or "categories" in cp:
        merged_pii["categories"] = _union_preserve(_expand_categories(pp), _expand_categories(cp))

    return {
        "guardsSpec": "1.0",
        "issuer": parent["issuer"],
        "standard": parent["standard"],
        "license": parent["license"],
        "mode": "enforce" if (parent["mode"] == "enforce" or child["mode"] == "enforce") else "dry-run",
        "preset": "custom" if child["preset"] == "custom" else parent["preset"],
        "allowSubdirRelax": False,
        "boundaries": {
            "input": stricter(pb["input"], cb["input"], TEXT_BOUNDARY_RANK),
            "toolCall": stricter(pb["toolCall"], cb["toolCall"], TOOL_CALL_BOUNDARY_RANK),
            "toolOutput": stricter(pb["toolOutput"], cb["toolOutput"], TEXT_BOUNDARY_RANK),
            "streamOutput": stricter(pb["streamOutput"], cb["streamOutput"], TEXT_BOUNDARY_RANK),
            "memoryWrite": stricter(pb["memoryWrite"], cb["memoryWrite"], MEMORY_WRITE_BOUNDARY_RANK),
        },
        "piiRedaction": merged_pii,
        "premiseGuard": {
            "enabled": bool(pg_p["enabled"] or pg_c["enabled"]),
            "cueGate": bool(pg_p["cueGate"] and pg_c["cueGate"]),
            "minConfidence": min(pg_p["minConfidence"], pg_c["minConfidence"]),
            "revisions": "deny" if (pg_p["revisions"] == "deny" or pg_c["revisions"] == "deny") else "allow",
            "failOpen": bool(pg_p["failOpen"] and pg_c["failOpen"]),
        },
    }


def _strip_leading_dot_slash(path: str) -> str:
    norm = path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def _glob_to_regex(pattern: str) -> re.Pattern[str]:
    norm = _strip_leading_dot_slash(pattern)
    parts: List[str] = ["^"]
    i = 0
    n = len(norm)
    while i < n:
        if norm[i : i + 3] == "**/":
            parts.append("(?:.*/)?")
            i += 3
        elif norm[i : i + 2] == "**":
            parts.append(".*")
            i += 2
        elif norm[i] == "*":
            parts.append("[^/]*")
            i += 1
        elif norm[i] == "?":
            parts.append("[^/]")
            i += 1
        else:
            parts.append(re.escape(norm[i]))
            i += 1
    parts.append("$")
    return re.compile("".join(parts))


def match_deny_path(file_path: str, patterns: Sequence[str]) -> bool:
    """Return True if a repository-relative or absolute file path matches any deny_paths glob."""
    norm = posixpath.normpath(_strip_leading_dot_slash(file_path))
    while norm.startswith("./"):
        norm = norm[2:]
    while norm.startswith("/"):
        norm = norm[1:]
    for pat in patterns:
        if _glob_to_regex(pat).match(norm):
            return True
    return False


# ---------------------------------------------------------------------------
# Tier-0 Bounded-Lookahead Streaming Redactor (Python stdlib parity)
# ---------------------------------------------------------------------------

_DOC_STRIPE = "_".join(("sk", "test", "4eC39HqLyjWDarjtT1zdp7dc"))
_DOC_AWS = "".join(("AKIA", "IOSFODNN7EXAMPLE"))

_IMMUNE_RES = (
    re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b", re.I),
    re.compile(r"\bsha(?:256|384|512)-[A-Za-z0-9+/]{43,88}={0,2}(?![A-Za-z0-9+/=])"),
    re.compile(r"\b(?:index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: \d{6})?|commit [0-9a-f]{40})\b", re.I),
    re.compile(r"@@ -\d{1,7}(?:,\d{1,7})? \+\d{1,7}(?:,\d{1,7})? @@"),
    re.compile(r"(?<![.\d])(?:v|\^|~|@)?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[A-Za-z0-9.-]{1,32})?(?![.\d])"),
    re.compile(r"(?<![0-9A-Za-z_=-])(?:[0-9a-f]{40}|[0-9a-f]{64})\b"),
    re.compile(
        r"\b(?:127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)"
        r"|0\.0\.0\.0|192\.0\.2\.(?:25[0-5]|2[0-4]\d|1?\d?\d)"
        r"|198\.51\.100\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|203\.0\.113\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b"
    ),
    re.compile(rf"\b(?:YOUR_API_KEY|YOUR_SECRET_KEY|sk-test-example-0000|{re.escape(_DOC_STRIPE)}|{re.escape(_DOC_AWS)})\b"),
)

_SYNTH_RE = re.compile(r"^(?:YOUR_API_KEY|sk-test-example-0000|REPLACE_ME|process\.env\.\w+)$", re.I)
_PEM_BEGIN_RE = re.compile(r"-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----")
_PEM_END_RE = re.compile(r"-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----")
_PENDING_JWT_RE = re.compile(r"(?:^|[\s\"'`(=,:])(eyJ[A-Za-z0-9_-]{0,512}(?:\.[A-Za-z0-9_-]{0,1024}){0,2})$")
_PENDING_URI_RE = re.compile(
    r"(?:^|[\s\"'`(=,])((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)://[^\s'\"]{0,300})$",
    re.I,
)


def _is_valid_luhn(digits: str) -> bool:
    if not re.fullmatch(r"\d{13,19}", digits):
        return False
    total = 0
    dbl = False
    for ch in reversed(digits):
        n = ord(ch) - 48
        if dbl:
            n *= 2
            if n > 9:
                n -= 9
        total += n
        dbl = not dbl
    return total % 10 == 0


def _is_valid_ssn(val: str) -> bool:
    a, g, s = (int(p) for p in val.split("-"))
    return a != 0 and a != 666 and a < 900 and g != 0 and s != 0


_RULES: Tuple[Tuple[str, bool, str, re.Pattern[str], Optional[int], Any], ...] = (
    (
        "PEM_PRIVATE_KEY",
        True,
        "pre",
        re.compile(
            r"-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----(?:[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----|[\s\S]{0,16384}$)"
        ),
        None,
        None,
    ),
    ("ANTHROPIC_KEY", True, "pre", re.compile(r"\bsk-ant-(?:api\d{2}|admin\d{2})-[A-Za-z0-9_-]{24,160}\b"), None, None),
    (
        "OPENAI_KEY",
        True,
        "pre",
        re.compile(r"\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{24,200}\b|\bsk-[A-Za-z0-9]{40,64}\b"),
        None,
        lambda m, _f, _s: not _SYNTH_RE.match(m),
    ),
    ("GITHUB_PAT", True, "pre", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,80}|github_pat_[A-Za-z0-9_]{30,120})\b"), None, None),
    ("AWS_KEY", True, "pre", re.compile(r"\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b"), None, lambda m, _f, _s: m != _DOC_AWS),
    ("GCP_API_KEY", True, "pre", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"), None, None),
    ("STRIPE_KEY", True, "pre", re.compile(r"\b(?:sk_live|rk_live|sk_test|rk_test|whsec)_[A-Za-z0-9]{16,120}\b"), None, lambda m, _f, _s: m != _DOC_STRIPE),
    ("SLACK_TOKEN", True, "pre", re.compile(r"\bxox[abprs]-[0-9A-Za-z-]{16,120}\b"), None, None),
    ("NPM_TOKEN", True, "pre", re.compile(r"\bnpm_[A-Za-z0-9]{30,60}\b"), None, None),
    ("SENDGRID_KEY", True, "pre", re.compile(r"\bSG\.[A-Za-z0-9_-]{16,40}\.[A-Za-z0-9_-]{30,64}\b"), None, None),
    ("HUGGINGFACE_TOKEN", True, "pre", re.compile(r"\bhf_[A-Za-z0-9]{24,60}\b"), None, None),
    ("DOCKER_PAT", True, "pre", re.compile(r"\bdckr_pat_[A-Za-z0-9_-]{24,64}\b"), None, None),
    ("DIGITALOCEAN_TOKEN", True, "pre", re.compile(r"\bdop_v1_[a-f0-9]{64}\b"), None, None),
    (
        "DATABASE_URI",
        True,
        "pre",
        re.compile(r"\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)://[^:\s'\"/@]{1,64}:[^\s'\"/@]{1,128}@[^\s'\"]{1,200}", re.I),
        None,
        None,
    ),
    ("JWT_BEARER", True, "pre", re.compile(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,512}\.eyJ[A-Za-z0-9_-]{6,1024}\.[A-Za-z0-9_-]{16,512}(?![A-Za-z0-9_-])"), None, None),
    (
        "ENV_SECRET_ASSIGNMENT",
        True,
        "pre",
        re.compile(r"\b(?:[A-Z0-9_]{0,32}(?:API_KEY|SECRET_KEY|SESSION_SECRET|WEBHOOK_SECRET|DB_PASSWORD|PRIVATE_KEY|JWT_SECRET))\s*[:=]\s*['\"]?([^\s'\"`,;]{12,160})['\"]?"),
        1,
        lambda m, _f, _s: not _SYNTH_RE.match(m),
    ),
    (
        "CREDIT_CARD",
        False,
        "post",
        re.compile(r"(?<![\dA-Za-z_-])(?:\d[ -]?){13,18}\d(?![\dA-Za-z_-])"),
        None,
        lambda m, _f, _s: (lambda d: not re.match(r"^1[6-9]\d{11}$", d) and _is_valid_luhn(d))(re.sub(r"\D", "", m)),
    ),
    ("SSN", False, "post", re.compile(r"(?<![\dA-Za-z-])(\d{3})-(\d{2})-(\d{4})(?![\dA-Za-z-])"), None, lambda m, _f, _s: _is_valid_ssn(m)),
    (
        "EMAIL",
        False,
        "post",
        re.compile(r"\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,16}\b"),
        None,
        lambda m, f, s: not re.search(r"@(?:example\.(?:com|org|net)|localhost|test\.local)$", m, re.I)
        and not (m.lower().startswith("git@") and f[s + len(m) : s + len(m) + 1] == ":"),
    ),
    (
        "IP_ADDRESS",
        False,
        "post",
        re.compile(r"(?<![.\dA-Za-z])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![.\dA-Za-z])"),
        None,
        None,
    ),
)


def _scan_deterministic(text: str) -> Tuple[List[Tuple[str, bool, int, int]], List[Tuple[int, int]]]:
    immune: List[Tuple[int, int]] = []
    for regex in _IMMUNE_RES:
        for m in regex.finditer(text):
            if m.end() > m.start():
                immune.append((m.start(), m.end()))

    def overlaps_immune(s: int, e: int) -> bool:
        return any(ie > s and is_ < e for is_, ie in immune)

    candidates: List[Tuple[str, bool, int, int]] = []
    for cat, is_secret, stage, regex, val_group, validator in _RULES:
        for m in regex.finditer(text):
            if val_group is not None and m.group(val_group) is not None:
                val = m.group(val_group)
                start = m.start(val_group)
                end = m.end(val_group)
            else:
                val = m.group(0)
                start = m.start()
                end = m.end()
            if stage == "post" and overlaps_immune(start, end):
                continue
            if validator is not None and not validator(val, text, start):
                continue
            candidates.append((cat, is_secret, start, end))

    candidates.sort(key=lambda c: (0 if c[1] else 1, -(c[3] - c[2]), c[2]))
    kept: List[Tuple[str, bool, int, int]] = []
    for cand in candidates:
        if not any(cand[2] < k[3] and cand[3] > k[2] for k in kept):
            kept.append(cand)
    kept.sort(key=lambda c: c[2])
    return kept, immune


def _placeholder(cat: str, is_secret: bool) -> str:
    return f"[{cat}_REDACTED]" if is_secret else f"[{cat}]"


def redact_one_pass(text: str) -> str:
    """Synchronously redact Tier-0 secrets and structured PII in a complete string."""
    matches, _ = _scan_deterministic(text)
    if not matches:
        return text
    out: List[str] = []
    cur = 0
    for cat, is_secret, start, end in matches:
        out.append(text[cur:start])
        out.append(_placeholder(cat, is_secret))
        cur = end
    out.append(text[cur:])
    return "".join(out)


def guard_stream(
    chunks: Iterable[str],
    holdback_chars: int = 256,
    left_context_chars: int = 96,
    max_token_chars: int = 2048,
    max_block_chars: int = 4096,
) -> Iterator[str]:
    """Bounded sliding-window streaming redactor preserving Partition-Equivalence across split chunks.

    Fails closed into drain mode if an unterminated PEM block exceeds ``max_block_chars`` or an
    unbounded JWT/URI token exceeds ``max_token_chars`` so memory stays strictly bounded and no
    partial secret bytes leak.
    """
    eff_holdback = max(32, holdback_chars)
    eff_left = max(48, left_context_chars)
    eff_max_token = max(eff_holdback, max_token_chars)
    eff_max_block = max(eff_max_token, max_block_chars)
    left_context = ""
    buf = ""
    drain_mode: Optional[str] = None
    drain_tail = ""

    for chunk in chunks:
        if not chunk:
            continue
        if drain_mode == "pem":
            combined = drain_tail + chunk
            end_m = _PEM_END_RE.search(combined)
            if end_m:
                left_context = (left_context + end_m.group(0))[-eff_left:]
                chunk = combined[end_m.end() :]
                drain_mode = None
                drain_tail = ""
                if not chunk:
                    continue
            else:
                drain_tail = combined[-64:]
                continue
        elif drain_mode == "uri":
            stop_m = re.search(r"[\s\"'`<>]", chunk)
            if stop_m:
                chunk = chunk[stop_m.start() :]
                drain_mode = None
                drain_tail = ""
            else:
                continue
        elif drain_mode == "token":
            stop_m = re.search(r"[\s\"'`<>()\[\]{},;]", chunk)
            if stop_m:
                chunk = chunk[stop_m.start() :]
                drain_mode = None
                drain_tail = ""
            else:
                continue

        buf += chunk
        win = left_context + buf
        base = len(left_context)
        matches, immune = _scan_deterministic(win)
        buf_matches = [m for m in matches if m[2] >= base]

        # Hold back trailing bytes so split secrets, PII, and cue-gated matches complete before flush
        safe_cut = max(0, len(buf) - eff_holdback)

        # Hold open PEM blocks until the closing marker arrives, or fail closed into PEM drain at max_block_chars
        open_pem_start = -1
        for pm in _PEM_BEGIN_RE.finditer(win):
            if pm.start() >= base and not _PEM_END_RE.search(win[pm.end() :]):
                open_pem_start = pm.start()
                safe_cut = min(safe_cut, pm.start() - base)

        if open_pem_start >= base and (len(win) - open_pem_start) > eff_max_block:
            prefix = buf[: open_pem_start - base]
            if prefix:
                yield redact_one_pass(prefix)
            yield "[PEM_PRIVATE_KEY_REDACTED]"
            drain_mode = "pem"
            drain_tail = win[-64:]
            left_context = (left_context + prefix)[-eff_left:]
            buf = ""
            continue

        for m in buf_matches:
            if m[3] == len(win):
                safe_cut = min(safe_cut, m[2] - base)

        jwt_p = _PENDING_JWT_RE.search(win)
        if jwt_p and jwt_p.group(1):
            start = len(win) - len(jwt_p.group(1))
            if start >= base:
                if len(jwt_p.group(1)) > eff_max_token:
                    prefix = buf[: start - base]
                    if prefix:
                        yield redact_one_pass(prefix)
                    yield "[JWT_BEARER_REDACTED]"
                    drain_mode = "token"
                    left_context = (left_context + prefix)[-eff_left:]
                    buf = ""
                    continue
                safe_cut = min(safe_cut, start - base)

        uri_p = _PENDING_URI_RE.search(win)
        if uri_p and uri_p.group(1):
            start = len(win) - len(uri_p.group(1))
            if start >= base:
                if len(uri_p.group(1)) > eff_max_token:
                    prefix = buf[: start - base]
                    if prefix:
                        yield redact_one_pass(prefix)
                    yield "[DATABASE_URI_REDACTED]"
                    drain_mode = "uri"
                    left_context = (left_context + prefix)[-eff_left:]
                    buf = ""
                    continue
                safe_cut = min(safe_cut, start - base)

        if safe_cut > 0:
            cut_w = base + safe_cut
            for m in buf_matches:
                if m[2] < cut_w < m[3]:
                    safe_cut = (m[3] - base) if m[3] < len(win) else min(safe_cut, m[2] - base)
                    break
            next_cut_w = base + safe_cut
            for is_, ie in immune:
                if is_ < next_cut_w < ie and is_ >= base and (ie - is_) <= 128:
                    safe_cut = min(safe_cut, is_ - base)
                    break

        if safe_cut > 0:
            raw = buf[:safe_cut]
            cut_w = base + safe_cut
            done = [m for m in buf_matches if m[3] <= cut_w]
            out: List[str] = []
            cur = 0
            for cat, is_secret, start, end in done:
                rs = start - base
                re_ = end - base
                if rs < cur or re_ > len(raw):
                    continue
                out.append(raw[cur:rs])
                out.append(_placeholder(cat, is_secret))
                cur = re_
            out.append(raw[cur:])
            piece = "".join(out)
            if piece:
                yield piece
            left_context = (left_context + raw)[-eff_left:]
            buf = buf[safe_cut:]

    if buf and drain_mode is None:
        win = left_context + buf
        base = len(left_context)
        matches, _ = _scan_deterministic(win)
        done = [m for m in matches if m[2] >= base]
        out = []
        cur = 0
        for cat, is_secret, start, end in done:
            rs = start - base
            re_ = end - base
            if rs < cur or re_ > len(buf):
                continue
            out.append(buf[cur:rs])
            out.append(_placeholder(cat, is_secret))
            cur = re_
        out.append(buf[cur:])
        tail = "".join(out)
        if tail:
            yield tail


def convert_guardrails_md(source_markdown: str) -> str:
    """Convert a legacy GUARDRAILS.md document into a valid GUARDS.md 1.0 file."""
    norm = source_markdown.replace("\r\n", "\n")
    mode = "enforce"
    extra_deny: List[str] = []
    body = norm.strip()

    if norm.startswith("---\n"):
        lines = norm.split("\n")
        end_idx = -1
        for i in range(1, len(lines)):
            if lines[i].strip() == "---":
                end_idx = i
                break
        if end_idx != -1:
            fm_lines = lines[1:end_idx]
            body = "\n".join(lines[end_idx + 1 :]).strip()
            in_deny = False
            for line in fm_lines:
                t = line.strip()
                if t.startswith("mode:"):
                    val = t.split(":", 1)[1].strip().strip("\"'")
                    if val in ("enforce", "dry-run"):
                        mode = val
                    in_deny = False
                elif t.startswith("deny_paths:"):
                    rest = _strip_inline_comment(t.split(":", 1)[1])
                    if rest.startswith("[") and rest.endswith("]"):
                        parsed = _parse_scalar(rest, 1)
                        if isinstance(parsed, list):
                            extra_deny.extend(parsed)
                        in_deny = False
                    else:
                        in_deny = True
                elif in_deny and t.startswith("- "):
                    val = _parse_scalar(t[2:], 1)
                    if isinstance(val, str):
                        extra_deny.append(val)
                elif t and not t.startswith("#"):
                    in_deny = False

    deny_paths = _union_preserve(
        ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*id_rsa*"],
        extra_deny,
    )
    deny_block = "\n".join(f'    - "{p}"' for p in deny_paths)
    if not body:
        body = (
            "# Guardrails for this repository\n\n"
            "Never print a value from a file that `deny_paths` matches.\n"
        )
    return (
        "---\n"
        'guards_spec: "1.0"\n'
        f"mode: {mode}\n"
        "boundaries:\n"
        "  input: redact\n"
        "  tool_call: block_secrets\n"
        "  tool_output: redact\n"
        "  stream_output: redact\n"
        "  memory_write: verify_and_redact\n"
        "pii_redaction:\n"
        "  presets: [secrets, pii, financial, clinical]\n"
        "  deny_paths:\n"
        f"{deny_block}\n"
        "---\n\n"
        f"{body}\n"
    )
