#!/usr/bin/env python3
"""Seed an English, self-contained AgentDeck demo for the README screenshots.

Mirrors video/tools/seed-demo.py: writes data-readme-en/{db.json,events/*.jsonl}
directly, so the screenshots never touch a real conversation and never call a
model. Sessions carry an empty claude_session_id on purpose — with no external
transcript to merge, the replay is exactly the fixture.

The board is DB-native, so it is seeded over the HTTP API by capture.mjs after
the demo server is up (see boardTasks there). This script only writes the
session store.
"""

import datetime
import json
import pathlib
import shutil
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
DATA = ROOT / "data-readme-en"
EVENTS = DATA / "events"
CWD = "/tmp/agentdeck-demo"
MAIN_ID = "demo-main-0000"
CLI, PROV, MODEL = "claude", "anthropic-models", "deepseek-v4.1-flash"
BASE_MS = int(time.time() * 1000) - 18 * 60 * 1000
T = [BASE_MS]


def ts():
    T[0] += 15_000
    return T[0]


def iso(ms):
    return (
        datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc)
        .isoformat()
        .replace("+00:00", "Z")
    )


def user(text):
    return {"kind": "user", "data": {"text": text}}


def status(state):
    return {"kind": "status", "data": {"state": state}}


def asst(*blocks, msg_id=None, model=MODEL):
    msg = {"role": "assistant", "content": list(blocks), "id": msg_id, "model": model}
    return {"kind": "stream", "data": {"type": "assistant", "message": msg}}


def text(s):
    return {"type": "text", "text": s}


def thinking(s):
    return {"type": "thinking", "thinking": s}


def tool(name, tid, **inp):
    return {"type": "tool_use", "id": tid, "name": name, "input": inp}


def tool_result(tid, body, is_error=False):
    block = {"type": "tool_result", "tool_use_id": tid, "content": [{"type": "text", "text": body}]}
    if is_error:
        block["is_error"] = True
    return {"kind": "stream", "data": {"type": "user", "message": {"role": "user", "content": [block]}}}


def result(cost=0.0, usage=None):
    return {
        "kind": "stream",
        "data": {
            "type": "result",
            "subtype": "success",
            "duration_ms": 41_800,
            "total_cost_usd": cost,
            "usage": usage or {"input_tokens": 12_884, "output_tokens": 2_106},
        },
    }


def peer(name, body, uuid):
    return {
        "kind": "stream",
        "data": {
            "type": "user",
            "uuid": uuid,
            "origin": {"kind": "peer", "name": name, "body": body},
            "message": {"role": "user", "content": [{"type": "text", "text": "…"}]},
        },
    }


# --------------------------------------------------------------- main agent
MAIN = [
    user("Hello"),
    status("turn_start"),
    asst(
        text(
            "Hi! I'm the demo main agent for this workspace. I route the work: tell me "
            "what needs doing and I'll decide whether to create a card and start a worker, "
            "or hand it to an existing one.\n\n"
            "You can use me like this:\n\n"
            "- **Ask for work**: “add a login endpoint in `/home/demo/project`” — I create the "
            "card, start a worker, and dispatch it.\n"
            "- **Ask for status**: a card id, “the thing from earlier”, or a worker name — I "
            "read the board / session replay and report back.\n"
            "- **Ask for a chart**: I render HTML pages or Mermaid diagrams right in the chat.\n"
            "- **Make a call**: when a worker stops at a gate, answer it in that session, or tell "
            "me and I'll relay it.\n\n"
            "Just say what you need 🙂"
        ),
        msg_id="msg_main_00",
    ),
    result(usage={"input_tokens": 2_100, "output_tokens": 320}),
    status("turn_end"),
    user("Check what the frontend refactor is doing, and record the conclusion on the card."),
    status("turn_start"),
    asst(
        text("Let me look at the frontend refactor session, then write the conclusion to the card."),
        msg_id="msg_main_01",
    ),
    asst(
        tool(
            "mcp__agentdeck__board_comment",
            "toolu_board_comment_1",
            id="DEMO-0001",
            text="Refactor update: gate types are split into modules; store rewiring is in progress. "
                 "API contract is the only blocker.",
        ),
        msg_id="msg_main_02",
    ),
    tool_result("toolu_board_comment_1", "ok"),
    asst(
        tool(
            "mcp__agentdeck__send_message",
            "toolu_send_1",
            to="demo-regression-checks",
            task_id="DEMO-0002",
            message="【Sync】Keep regression on the current gray slice this cycle; no full-volume run yet. "
                    "The contractor starts Friday.",
        ),
        msg_id="msg_main_03",
    ),
    tool_result("toolu_send_1", "ok"),
    peer(
        "demo-frontend-refactor",
        "【进度】Refactor update: gate types are split into modules; the new store is wired but "
        "waiting on the API contract. Nothing needed from you right now.",
        "peer-main-1",
    ),
    peer(
        "demo-regression-checks",
        "【需确认】Ack. Smoke suite stays on the current gray slice; full run deferred to next week.",
        "peer-main-2",
    ),
    peer(
        "demo-docs-cleanup",
        "【完成】Docs done. Export notes are live; the history backfill finished as well.",
        "peer-main-3",
    ),
    peer(
        "runtime",
        "worker demo-api-integration stopped at a decision gate: confirm the error-code mapping.",
        "peer-main-4",
    ),
    peer(
        "runtime",
        "worker demo-api-integration is waiting at a decision gate.",
        "peer-main-5",
    ),
    asst(
        text(
            "Refactor is on track. Regression is held on the gray slice as asked. "
            "API integration is the one thing that needs you: it's parked at the error-code mapping gate."
        ),
        msg_id="msg_main_04",
    ),
    result(cost=0.041, usage={"input_tokens": 12_884, "output_tokens": 1_106}),
    status("turn_end"),
    user("Note: the contractor starts Friday, so keep regression on the current gray slice — no full run yet."),
    status("turn_start"),
    asst(
        text("Noted — synced to regression testing; the gray slice stays as-is."),
        msg_id="msg_main_05",
    ),
    asst(
        tool(
            "mcp__agentdeck__send_message",
            "toolu_send_2",
            to="demo-regression-checks",
            task_id="DEMO-0002",
            message="【Sync】Gray slice stays as-is; contractor starts Friday. No full-volume run this cycle.",
        ),
        msg_id="msg_main_06",
    ),
    tool_result("toolu_send_2", "ok"),
    peer("demo-regression-checks", "ok", "peer-main-6"),
    result(cost=0.018, usage={"input_tokens": 6_240, "output_tokens": 418}),
    status("turn_end"),
]

# -------------------------------------------------------------- workers
WORKERS = [
    (
        "demo-frontend-0001",
        "demo-frontend-refactor",
        "Frontend refactor: component split",
        [
            user("Split the gate types into their own module, then rewire the store. Keep the public API stable."),
            status("turn_start"),
            asst(
                thinking("The gate types are used in three places. Move them first, then rewire the store behind the existing API."),
                text("Types first, then the store. The public API stays untouched."),
                msg_id="msg_fe_01",
            ),
            asst(
                tool("Edit", "toolu_fe_edit", file_path="web/gates.js", old_string="export const GATES = {…}", new_string="export * from './gates/index.js';"),
                msg_id="msg_fe_02",
            ),
            tool_result("toolu_fe_edit", "Edited web/gates.js (+2 -1)"),
            asst(
                text("Done. Types are split into `gates/`; the store is wired but the API contract is still open."),
                msg_id="msg_fe_03",
            ),
            result(cost=0.021, usage={"input_tokens": 9_400, "output_tokens": 640}),
            status("turn_end"),
        ],
    ),
    (
        "demo-regression-0002",
        "demo-regression-checks",
        "Regression test: smoke coverage",
        [
            user("Run the smoke suite on the current gray slice."),
            status("turn_start"),
            asst(
                text("Smoke suite is green on the gray slice: 42/42. Full-volume run is held until the next cycle."),
                msg_id="msg_rg_01",
            ),
            result(cost=0.011, usage={"input_tokens": 4_100, "output_tokens": 210}),
            status("turn_end"),
        ],
    ),
    (
        "demo-api-0003",
        "demo-api-integration",
        "API integration: error alignment",
        [
            user("Align the new endpoint with the gateway error envelope."),
            status("turn_start"),
            asst(
                text(
                    "The mapping needs a decision: `E_UPSTREAM_TIMEOUT` currently maps to 502, but the "
                    "gateway expects 504 for timeouts. I'm stopping here until you pick one."
                ),
                msg_id="msg_api_01",
            ),
            result(cost=0.008, usage={"input_tokens": 3_200, "output_tokens": 160}),
            status("turn_end"),
        ],
    ),
    (
        "demo-perf-0004",
        "demo-perf-audit",
        "Perf audit: rule dedup & grading",
        [
            user("Audit the routing rules for duplicates and grade the hot paths."),
            status("turn_start"),
            asst(
                text("Found 7 duplicate rules and one quadratic path. Dedup is done; grading report is ready for review."),
                msg_id="msg_pf_01",
            ),
            result(cost=0.013, usage={"input_tokens": 5_020, "output_tokens": 280}),
            status("turn_end"),
        ],
    ),
    (
        "demo-docs-0005",
        "demo-docs-cleanup",
        "Docs cleanup: export notes",
        [
            user("Tidy the export notes and backfill the history section."),
            status("turn_start"),
            asst(
                text("Export notes are rewritten; the history section is backfilled from the changelog."),
                msg_id="msg_dc_01",
            ),
            result(cost=0.006, usage={"input_tokens": 2_400, "output_tokens": 190}),
            status("turn_end"),
        ],
    ),
    (
        "demo-release-0006",
        "demo-release-audit",
        "Release check: script fixes",
        [
            user("Check the release script for the new binary name."),
            status("turn_start"),
            asst(
                text("The rename is consistent; two backup paths still use the old name. Fixing those now."),
                msg_id="msg_rel_01",
            ),
            asst(
                tool("Edit", "toolu_rel_edit", file_path="scripts/install-agentdeck.sh", old_string="agentdeck.bak", new_string="agentdeck.bak-<version>"),
                msg_id="msg_rel_02",
            ),
            tool_result("toolu_rel_edit", "Edited scripts/install-agentdeck.sh (+3 -3)"),
            result(cost=0.009, usage={"input_tokens": 3_800, "output_tokens": 220}),
            status("turn_end"),
        ],
    ),
]

SESSIONS = [
    {
        "id": MAIN_ID,
        "name": "Demo Assistant",
        "main_agent": True,
        "peer_name": "mainAgent",
        "events": MAIN,
        "unread": False,
    }
]
for sid, peer_name, name, events in WORKERS:
    SESSIONS.append(
        {
            "id": sid,
            "name": peer_name,
            "parent_id": MAIN_ID,
            "peer_name": peer_name,
            "events": events,
        }
    )

# Workspace-panel fixture: its cwd is the throwaway project created by
# make-project.sh (/tmp/agentdeck-demo, rendered as /home/demo/demo-project).
SESSIONS.append(
    {
        "id": "demo-workspace-0007",
        "name": "Workspace panel: whole-tree search",
        "parent_id": MAIN_ID,
        "cwd": "/tmp/agentdeck-demo",
        "events": [
            user(
                "The file tree is lazy-loaded, but search only filters the nodes already fetched, "
                "so files in collapsed directories never match. Make it a server-side whole-tree "
                "search and mark .gitignore'd files instead of hiding them."
            ),
            status("turn_start"),
            asst(
                thinking(
                    "The filter runs on wsState.dirs, which only holds expanded directories. "
                    "Move the query to the server: recurse the session cwd, match name and full "
                    "relative path, and resolve a directory prefix first when the query has a slash."
                ),
                text(
                    "Confirmed: `wsFilterTree` only walks nodes that are already in memory. Two changes: "
                    "a server-side recursive search, and a 300 ms debounce with an AbortController on the client."
                ),
                msg_id="msg_ws_01",
            ),
            asst(
                tool(
                    "Edit",
                    "toolu_ws_edit",
                    file_path="src/server/workspace.js",
                    old_string="  const hit = entries.filter((e) => e.name.toLowerCase().includes(q));",
                    new_string="  const hits = await searchTree(root, q, { signal });",
                ),
                msg_id="msg_ws_02",
            ),
            tool_result("toolu_ws_edit", "Edited src/server/workspace.js (+18 -6)"),
            asst(
                text(
                    "Done. The server walks the whole tree with a 1M-entry / 6s budget; a query with "
                    "`/` resolves the prefix first and only scans that subtree. Ignored files stay "
                    "visible with a `git ignored` badge."
                ),
                msg_id="msg_ws_03",
            ),
            result(cost=0.023, usage={"input_tokens": 9_240, "output_tokens": 760}),
            status("turn_end"),
        ],
    }
)


def write_events(sid, events):
    path = EVENTS / f"{sid}.jsonl"
    with path.open("w", encoding="utf-8") as fh:
        for i, ev in enumerate(events):
            rec = {"seq": i + 1, "ts": iso(ts()), "kind": ev["kind"], "data": ev["data"]}
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def main():
    if DATA.exists():
        shutil.rmtree(DATA)
    EVENTS.mkdir(parents=True)

    sessions = []
    for s in SESSIONS:
        write_events(s["id"], s["events"])
        sessions.append(
            {
                "id": s["id"],
                "name": s["name"],
                "cli": CLI,
                "provider": PROV,
                "model_override": MODEL,
                "effort_override": "",
                "permission_mode": "default",
                "cwd": s.get("cwd", CWD),
                "claude_session_id": "",
                "resident": False,
                "peer_name": s.get("peer_name", ""),
                "main_agent": s.get("main_agent", False),
                "parent_id": s.get("parent_id", ""),
                "archived": False,
                "unread": s.get("unread", False),
                "todo": False,
                "sort_order": 0,
                "created_at": iso(BASE_MS - 3_600_000),
                "updated_at": iso(BASE_MS + 1_000_000 - len(sessions) * 60_000),
            }
        )

    (DATA / "db.json").write_text(
        json.dumps({"sessions": sessions}, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"seeded {len(sessions)} sessions -> {DATA}")


if __name__ == "__main__":
    main()
