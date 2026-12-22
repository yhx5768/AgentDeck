#!/usr/bin/env python3
"""本机隔离实例的主 Agent 回放基准。只输出指标和摘要，不打印会话内容。

GATEWAY_TOKEN=... python3 scripts/p0-bench/replay.py PORT SESSION_ID --runs 4
新旧版本须使用同一份静止快照。禁用常驻恢复、计划任务和真实 CLI，隔离
HOME、data_dir 及端口。计时不含解析和校验；第 1 次为服务进程冷缓存。
"""
import argparse
import hashlib
import http.client
import json
import os
import time
import zlib


def fetch(port, sid, endpoint):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
    headers = {"Authorization": "Bearer " + os.environ["GATEWAY_TOKEN"], "Accept-Encoding": "gzip"}
    start = time.perf_counter()

    def elapsed():
        return round((time.perf_counter() - start) * 1000, 2)

    try:
        conn.request("GET", f"/api/sessions/{sid}/{endpoint}", headers=headers)
        response = conn.getresponse()
        first = elapsed()
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
        gz = zlib.decompressobj(31) if response.getheader("Content-Encoding") == "gzip" else None
        sse = endpoint.startswith("events")
        buf, wire = bytearray(), 0
        while chunk := response.read1(65536):
            wire += len(chunk)
            buf.extend(gz.decompress(chunk) if gz else chunk)
            if sse and buf.endswith(b"\n\n"):
                pos = buf.rfind(b"\n\ndata:", 0, -2) + 2
                if b'"kind":"replay_end"' in buf[pos:pos + 160]:
                    break
        metrics = dict(endpoint=endpoint, first_ms=first, end_ms=elapsed(), wire=wire, decoded=len(buf))
    finally:
        conn.close()
    if not sse:
        return metrics, json.loads(buf)["events"]
    frames = [json.loads(line[6:]) for line in buf.split(b"\n\n") if line.startswith(b"data: ")]
    marker = frames.pop()
    if marker["kind"] != "replay_end":
        raise RuntimeError("incomplete replay")
    meta = marker["data"]
    metrics.update(start=meta["start"], total=meta["total"], received=len(frames),
                   hot_start=meta.get("hot_start", meta["start"]))
    return metrics, frames


def digest(events):
    # seq 在 SSE 是连接局部编号，在 history 是合并后的编号；不参与正文校验。
    h = hashlib.sha256()
    for event in events:
        event.pop("seq", None)
        h.update(json.dumps(event, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode())
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", type=int)
    parser.add_argument("sid")
    parser.add_argument("--runs", type=int, default=4)
    args = parser.parse_args()
    if args.port == 8321 or args.runs < 1:
        parser.error("use an isolated test port and a positive run count")
    for _ in range(args.runs):
        meta, events = fetch(args.port, args.sid, "events?compact=1")
        print(json.dumps(meta), flush=True)
        lo = meta["hot_start"]
        if lo:
            page, older = fetch(args.port, args.sid, f"history?before={lo}&limit=50")
            print(json.dumps(dict(page, sha256=digest(older))), flush=True)
    # 补全最后一次热窗口，便于跨版本核对。必须使用静止数据，不能有并发写入。
    end, pages = meta["start"], []
    while end > lo:
        count = min(500, end - lo)
        _, older = fetch(args.port, args.sid, f"history?before={end}&limit={count}")
        if len(older) != count:
            raise RuntimeError("incomplete history page")
        end -= count
        pages.append(older)
    full = [e for page in reversed(pages) for e in page] + events
    print(json.dumps(dict(hot_events=len(full), sha256=digest(full))))


if __name__ == "__main__":
    main()
