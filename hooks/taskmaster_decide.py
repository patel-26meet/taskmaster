#!/usr/bin/env python3
"""Hands a permission, question or plan decision to taskmaster, prints Meet's answer as hook output.

Prints nothing on any failure so the terminal dialog runs; always exits 0. TASKMASTER_PORT (default 4242); TASKMASTER_DISABLE=1 turns it off.
"""
import os
import sys

if (os.environ.get("TASKMASTER_DISABLE") or os.environ.get("WORKBUS_DISABLE")) == "1":
    sys.exit(0)

PLAN_MODE = [{"type": "setMode", "mode": "acceptEdits", "destination": "session"}]


def kind_of(event, tool):
    # A question is answered on PermissionRequest, where its dialog stays on screen; PreToolUse would hide it.
    if event != "PermissionRequest":
        return None
    if tool == "AskUserQuestion":
        return "question"
    return "plan" if tool == "ExitPlanMode" else "permission"


def output_for(kind, answer, tool_input):
    if not isinstance(answer, dict) or answer.get("kind") != kind:
        return None
    if kind == "question":
        answers = answer.get("answers")
        if not isinstance(answers, dict) or not isinstance(tool_input, dict):
            return None
        decision = {"behavior": "allow", "updatedInput": dict(tool_input, answers=answers)}
    elif kind == "permission":
        behavior = answer.get("behavior")
        decision = {"behavior": behavior}
        if behavior == "deny":
            decision["message"] = str(answer.get("message", ""))
        elif behavior != "allow":
            return None
    else:
        if answer.get("approve") is True:
            decision = {"behavior": "allow", "updatedInput": tool_input, "updatedPermissions": PLAN_MODE}
        elif answer.get("approve") is False:
            decision = {"behavior": "deny", "message": str(answer.get("feedback", ""))}
        else:
            return None
    return {"hookEventName": "PermissionRequest", "decision": decision}


def main():
    import json
    import time
    import urllib.error
    import urllib.request

    start = time.time() * 1000
    payload = json.loads(sys.stdin.buffer.read())
    if not isinstance(payload, dict):
        return
    event = sys.argv[1] if len(sys.argv) > 1 else payload.get("hook_event_name")
    kind = kind_of(event, payload.get("tool_name"))
    if kind is None:
        return
    base = "http://127.0.0.1:%s/api/decisions" % (os.environ.get("TASKMASTER_PORT") or os.environ.get("WORKBUS_PORT") or "4242")
    # An empty ProxyHandler: this is a request to this machine, whatever http_proxy says.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    post = urllib.request.Request(
        base,
        data=json.dumps({"kind": kind, "payload": payload}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with opener.open(post, timeout=0.5) as response:
        ticket = json.loads(response.read())
    if ticket.get("routed") is not True:
        return
    decision_id = ticket["id"]
    # The wait follows the server's expiry by the wall clock; TASKMASTER_DECIDE_MAX_WAIT_MS shortens it.
    expires_at = float(ticket["expiresAt"])
    cap = os.environ.get("TASKMASTER_DECIDE_MAX_WAIT_MS") or os.environ.get("WORKBUS_DECIDE_MAX_WAIT_MS")
    if cap:
        expires_at = min(expires_at, start + int(cap))
    retry_ms = int(os.environ.get("TASKMASTER_DECIDE_RETRY_MS") or 120000)
    failing_since = None
    while True:
        remaining = int(expires_at - time.time() * 1000)
        if remaining <= 0:
            return
        wait = min(25000, remaining)
        url = "%s/%s/wait?timeout=%d" % (base, urllib.request.quote(str(decision_id), safe=""), wait)
        asked = time.time()
        try:
            with opener.open(url, timeout=wait / 1000 + 2) as response:
                reply = json.loads(response.read())
        except urllib.error.HTTPError:
            return
        except OSError:
            # The server is restarting or the Mac slept: it keeps the decision, so ask again for a while.
            failing_since = failing_since or time.time()
            if (time.time() - failing_since) * 1000 > retry_ms:
                return
            time.sleep(1.0)
            continue
        failing_since = None
        status = reply.get("status")
        if status == "answered":
            out = output_for(kind, reply.get("answer"), payload.get("tool_input"))
            if out is not None:
                sys.stdout.write(json.dumps({"hookSpecificOutput": out}, separators=(",", ":")) + "\n")
                sys.stdout.flush()
            return
        if status != "pending":
            return
        time.sleep(max(0.0, 0.5 - (time.time() - asked)))


try:
    main()
except BaseException:
    pass
try:
    sys.stdout.flush()
except BaseException:
    pass
os._exit(0)  # skips the shutdown flush, which would report a closed stdout on stderr
