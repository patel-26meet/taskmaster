#!/usr/bin/env python3
"""Relays one Claude Code hook event to the taskmaster server: taskmaster_hook.py <EventName>, the event's JSON on stdin.

It must never get in Claude's way: it waits at most 0.25 s, swallows every error, prints nothing and always exits 0.
TASKMASTER_PORT picks the server port (default 4242); TASKMASTER_DISABLE=1 turns the relay off.
"""
import os
import sys

if (os.environ.get("TASKMASTER_DISABLE") or os.environ.get("WORKBUS_DISABLE")) == "1":
    sys.exit(0)

try:
    import json
    import urllib.request

    event = sys.argv[1] if len(sys.argv) > 1 else "Unknown"
    raw = sys.stdin.buffer.read()
    try:
        payload = json.loads(raw)
    except (ValueError, RecursionError):  # not JSON: send the text, so the event is still logged
        payload = {"_unparsed": raw[:65536].decode("utf-8", "replace")}
    request = urllib.request.Request(
        "http://127.0.0.1:%s/api/hook" % (os.environ.get("TASKMASTER_PORT") or os.environ.get("WORKBUS_PORT") or "4242"),
        data=json.dumps({"event": event, "payload": payload}).encode("ascii"),
        headers={"Content-Type": "application/json"},
    )
    # An empty ProxyHandler: this is a request to this machine, whatever http_proxy says.
    urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=0.25).close()
except BaseException:
    pass
sys.exit(0)
