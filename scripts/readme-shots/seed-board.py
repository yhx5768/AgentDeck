#!/usr/bin/env python3
"""Seed the demo board (`agent-board.db`) over the demo instance's HTTP API."""
import json
import urllib.parse
import urllib.request

BASE = "http://127.0.0.1:8324"
TOKEN = "agentdeck-readme-en"
PROJECT = "Demo Project"
CWD = "/home/demo"

TASKS = [
    {
        "id": "DEMO-0001",
        "title": "Frontend refactor: component split",
        "status": "进行中",
        "worker": "demo-frontend-refactor",
        "session": "demo-frontend-0001",
        "progress": "Gate types split; store rewiring in progress",
        "last_event": "Refactor update posted to the card",
        "events": [
            ("评论", "Refactor update: gate types are split into modules; store rewiring is in progress."),
            ("状态", "新建 → 进行中"),
            ("评论", "Public API kept stable; the API contract is the only blocker."),
        ],
    },
    {
        "id": "DEMO-0002",
        "title": "Regression test: smoke coverage",
        "status": "待验收",
        "worker": "demo-regression-checks",
        "session": "demo-regression-0002",
        "progress": "42/42 smoke tests green on the gray slice",
        "last_event": "Held for review",
        "events": [
            ("评论", "Smoke suite is green on the gray slice: 42/42."),
            ("状态", "进行中 → 待验收"),
            ("评论", "Full-volume run deferred to next week."),
        ],
    },
    {
        "id": "DEMO-0003",
        "title": "API integration: error alignment",
        "status": "待人工",
        "worker": "demo-api-integration",
        "session": "demo-api-0003",
        "progress": "Blocked on error-code mapping",
        "last_event": "Waiting for a human decision",
        "events": [
            ("评论", "Timeouts should map to 504, but the current envelope says 502."),
            ("状态", "进行中 → 待人工"),
        ],
    },
    {
        "id": "DEMO-0004",
        "title": "Perf audit: rule dedup & grading",
        "status": "待验收",
        "worker": "demo-perf-audit",
        "session": "demo-perf-0004",
        "progress": "7 duplicate rules removed; grading report ready",
        "last_event": "Held for review",
        "events": [
            ("评论", "Found 7 duplicate rules and one quadratic path."),
            ("状态", "进行中 → 待验收"),
        ],
    },
    {
        "id": "DEMO-0005",
        "title": "Docs cleanup: export notes",
        "status": "已完成",
        "worker": "demo-docs-cleanup",
        "session": "demo-docs-0005",
        "progress": "Done",
        "last_event": "Merged",
        "events": [
            ("评论", "Export notes rewritten; history section backfilled."),
            ("状态", "进行中 → 已完成"),
        ],
    },
    {
        "id": "DEMO-0006",
        "title": "Release check: script fixes",
        "status": "进行中",
        "worker": "demo-release-audit",
        "session": "demo-release-0006",
        "progress": "Two backup paths still use the old name",
        "last_event": "Editing install-agentdeck.sh",
        "events": [
            ("评论", "Rename is consistent; two backup paths still use the old name."),
            ("状态", "新建 → 进行中"),
        ],
    },
    {
        "id": "DEMO-0007",
        "title": "Mobile: certificate renewal",
        "status": "新建",
        "progress": "Not started",
        "last_event": "Created",
        "events": [("评论", "Renew the certificate before the next mobile build.")],
    },
]


def call(method, path, body=None):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    url = f"{BASE}{path}{'&' if '?' in path else '?'}token={urllib.parse.quote(TOKEN)}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else {}


for task in TASKS:
    events = task.pop("events")
    body = {
        "id": task["id"],
        "title": task["title"],
        "status": task["status"],
        "project": PROJECT,
        "cwd": task.get("cwd", CWD),
        "progress": task.get("progress", ""),
        "last_event": task.get("last_event", ""),
        "worker": task.get("worker", ""),
        "session": task.get("session", ""),
    }
    try:
        call("POST", "/api/agent-board/tasks", body)
    except urllib.error.HTTPError as e:
        if e.code != 409:
            raise
    for kind, text in events:
        call("POST", f"/api/agent-board/tasks/{task['id']}/events", {"kind": kind, "text": text})

print(f"seeded {len(TASKS)} board tasks")
