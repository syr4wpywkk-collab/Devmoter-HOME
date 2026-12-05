"""DevMoter pre-execution authorization bridge.

The hook is deliberately small and fail-closed: it never interprets approval
policy itself. It sends only metadata (never the argument payload) to the
loopback DevMoter control plane. ``require_approval`` is translated into
Hermes' native pre-execution approval gate, so the tool is not dispatched
before the user decision.
"""

from __future__ import annotations

import hashlib
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

_CONTROL_PLANE = "http://127.0.0.1:8650"
_ENDPOINT = "/api/tool-authorization"
_TIMEOUT_SECONDS = 4.0
_MAX_RESPONSE_BYTES = 8192
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_TARGET_KEYS = ("command", "path", "file_path", "url", "action", "service", "entity_id", "to", "subject", "goal", "operation")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _control_plane_url() -> str:
    raw = os.environ.get("DEVMOTER_AGENT_URL", _CONTROL_PLANE).rstrip("/")
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme != "http" or parsed.hostname not in _LOOPBACK_HOSTS or parsed.username or parsed.password:
        raise ValueError("DevMoter Agent URL must be loopback http")
    return raw + _ENDPOINT


def _token() -> str:
    data_dir = os.environ.get("DEVMOTER_AGENT_DATA_DIR")
    path = (Path(data_dir) if data_dir else Path.home() / ".devmoter" / "agent") / "tool-authorization-token"
    value = path.read_text(encoding="utf-8").strip()
    if len(value) < 32:
        raise ValueError("DevMoter tool authorization token is invalid")
    return value


def _payload_hash(args: Any) -> str:
    # Tool arguments are JSON values by contract. ``allow_nan=False`` keeps NaN
    # and infinities from receiving a non-JSON encoding. Any violation is an
    # authorization failure handled by the caller, never an implicit allow.
    encoded = json.dumps(args if isinstance(args, dict) else {}, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _target_summary(args: Any) -> str:
    if not isinstance(args, dict):
        return ""
    parts: list[str] = []
    for key in _TARGET_KEYS:
        value = args.get(key)
        if isinstance(value, (str, int, float, bool)):
            text = str(value).replace("\n", " ")[:160]
            if text:
                parts.append(f"{key}={text}")
        if len(parts) >= 3:
            break
    return "; ".join(parts)[:450]


def _block(message: str) -> dict[str, str]:
    return {"action": "block", "message": message}


def _on_pre_tool_call(tool_name: str = "", args: Optional[dict[str, Any]] = None, session_id: str = "", tool_call_id: str = "", **_: Any):
    try:
        if not tool_name or not session_id:
            return _block("BLOCKED: DevMoter authorization metadata is incomplete")
        body = {
            "sessionId": session_id,
            "tool": tool_name,
            "payloadHash": _payload_hash(args),
            "target": _target_summary(args),
        }
        if tool_call_id:
            body["toolCallId"] = tool_call_id
        request = urllib.request.Request(
            _control_plane_url(),
            data=json.dumps(body, separators=(",", ":")).encode("utf-8"),
            headers={"content-type": "application/json", "authorization": "Bearer " + _token()},
            method="POST",
        )
        with _OPENER.open(request, timeout=_TIMEOUT_SECONDS) as response:
            if response.status != 200:
                raise ValueError("authorization endpoint returned a non-200 status")
            raw = response.read(_MAX_RESPONSE_BYTES + 1)
        if len(raw) > _MAX_RESPONSE_BYTES:
            raise ValueError("authorization response is too large")
        answer = json.loads(raw.decode("utf-8"))
        if not isinstance(answer, dict):
            raise ValueError("authorization response is malformed")
        decision = answer.get("decision")
        if decision == "allow":
            return None
        if decision == "deny":
            message = answer.get("message")
            return _block(message[:1024] if isinstance(message, str) and message else "BLOCKED: DevMoter authorization denied this tool")
        if decision == "require_approval":
            message = answer.get("message")
            rule_key = answer.get("ruleKey")
            if not isinstance(rule_key, str) or not rule_key.startswith("devmoter:"):
                raise ValueError("approval binding is malformed")
            return {
                "action": "approve",
                "message": (message if isinstance(message, str) else "DevMoter approval is required for this action")[:1024],
                "rule_key": rule_key,
            }
        raise ValueError("authorization decision is malformed")
    except (OSError, ValueError, TypeError, json.JSONDecodeError, urllib.error.URLError, urllib.error.HTTPError):
        return _block("BLOCKED: DevMoter authorization is unavailable or malformed; the tool was not executed")


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", _on_pre_tool_call)
