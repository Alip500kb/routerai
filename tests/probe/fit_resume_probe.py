#!/usr/bin/env python3
"""Live probe: prompt fitting must not resume an over-budget thread.

Turn 1 sends a small thread (creates the cached session). Turn 2 sends the same
conversation grown to ~45k tokens: the fitter drops old turns, so the request
must start a fresh session (log: "no-resume: prompt-fitted") and the answer must
be non-empty — not the old "DONE IN 0 OUT 0" empty stream.

Usage: python3 fit_resume_probe.py [base_url] [model]
"""
import json
import sys
import time
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:20128"
MODEL = sys.argv[2] if len(sys.argv) > 2 else "dsw/deepseek-v4.1-flash"
KEY = open("/home/alip/.cache/xrouter_key.txt").read().strip()


def post(messages, stream=True):
    body = json.dumps({"model": MODEL, "messages": messages, "stream": stream}).encode()
    req = urllib.request.Request(
        f"{BASE}/v1/chat/completions",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {KEY}",
        },
        method="POST",
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=240) as r:
        raw = r.read().decode("utf-8", "replace")
    return raw, time.time() - t0


def collect(raw):
    content, reasoning, err = "", "", None
    if raw.lstrip().startswith("{"):
        obj = json.loads(raw)
        if obj.get("error"):
            err = str(obj["error"])
        msg = (obj.get("choices") or [{}])[0].get("message", {})
        content = msg.get("content") or ""
        reasoning = msg.get("reasoning_content") or ""
        return content, reasoning, err
    for line in raw.split("\n"):
        if not line.startswith("data: "):
            continue
        p = line[6:].strip()
        if p == "[DONE]" or not p:
            continue
        try:
            o = json.loads(p)
        except Exception:
            continue
        if o.get("error"):
            err = str(o["error"])
        d = ((o.get("choices") or [{}])[0]).get("delta") or {}
        content += d.get("content") or ""
        reasoning += d.get("reasoning_content") or ""
    return content, reasoning, err


def main():
    first = [
        {"role": "system", "content": "You are a terse assistant. The codeword is ORANGE-7."},
        {"role": "user", "content": "Reply with just OK."},
    ]
    c1, r1, e1 = collect(post(first)[0])
    print("turn1 content:", repr(c1[:120]), "err:", e1)

    big = "word " * 9000  # ~9000 est tokens per turn
    msgs = [first[0], first[1], {"role": "assistant", "content": c1 or "OK"}]
    for i in range(4):
        msgs.append({"role": "user", "content": f"filler-{i} {big}"})
        msgs.append({"role": "assistant", "content": f"ack-{i}"})
    msgs.append({"role": "user", "content": "What was the codeword? Answer with the codeword only."})

    raw, dt = post(msgs)
    c2, r2, e2 = collect(raw)
    print(f"turn2 elapsed {dt:.1f}s content: {c2[:200]!r} reasoning_len: {len(r2)} err: {e2}")

    ok = bool(c2.strip()) and "ORANGE-7" in c2 and not e2
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
