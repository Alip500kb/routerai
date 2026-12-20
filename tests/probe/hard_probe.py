#!/usr/bin/env python3
"""Hard multi-turn tool-calling probe for xrouter deepseek-web.

Exercises the shapes that leaked in the field:
  • parallel calls in one reply (todo_list + delegate_task with nested output_schema)
  • write_file with multi-line Python (raw newlines, quotes, braces) as content
  • terminal with a heredoc (quotes, <, >, pipes)
  • 6 agent turns on the same conversation so the session-resume path is used
  • every assistant `content` is scanned for tool markup / argument payloads
  • every call's arguments are checked against the declared JSON types

Usage: python3 hard_probe.py [base_url] [model] [endpoint]
  endpoint: openai (default) | claude
"""
import json
import sys
import time
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:20128"
MODEL = sys.argv[2] if len(sys.argv) > 2 else "dsw/deepseek-v4.1-flash"
ENDPOINT = sys.argv[3] if len(sys.argv) > 3 else "openai"
KEY = open("/home/alip/.cache/xrouter_key.txt").read().strip()

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "Write a text file. content MUST be a string.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "todo_list",
            "description": "Create a task checklist.",
            "parameters": {
                "type": "object",
                "properties": {
                    "todos": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "content": {"type": "string"},
                                "status": {"type": "string"},
                            },
                            "required": ["id", "content", "status"],
                        },
                    }
                },
                "required": ["todos"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "delegate_task",
            "description": "Spawn subagents; tasks is an array of objects with nested output_schema.",
            "parameters": {
                "type": "object",
                "properties": {
                    "tasks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "goal": {"type": "string"},
                                "context": {"type": "string"},
                                "output_schema": {
                                    "type": "object",
                                    "properties": {
                                        "type": {"type": "string"},
                                        "properties": {"type": "object"},
                                        "required": {"type": "array"},
                                    },
                                },
                            },
                            "required": ["goal", "context"],
                        },
                    }
                },
                "required": ["tasks"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "terminal",
            "description": "Run a shell command.",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string"}},
                "required": ["command"],
            },
        },
    },
]

TYPES = {}
for t in TOOLS:
    fn = t["function"]
    TYPES[fn["name"]] = {k: v.get("type") for k, v in fn["parameters"]["properties"].items()}

LEAK_MARKERS = ("DSML", "<tool>", "</tool>", "<invoke", "</invoke>", "<parameter", "output_schema", '"calls"', "FINISHED")


def post(path, payload, timeout=240):
    req = urllib.request.Request(
        f"{BASE}{path}",
        data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json", "anthropic-version": "2023-06-01"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def check_types(name, args):
    errs = []
    spec = TYPES.get(name, {})
    for k, ty in spec.items():
        if k not in args:
            continue
        v = args[k]
        if ty == "string" and not isinstance(v, str):
            errs.append(f"{name}.{k} declared string, got {type(v).__name__}")
        if ty == "array" and not isinstance(v, list):
            errs.append(f"{name}.{k} declared array, got {type(v).__name__}")
        if ty == "object" and not isinstance(v, dict):
            errs.append(f"{name}.{k} declared object, got {type(v).__name__}")
    return errs


def fake_tool_result(name, args):
    if name == "terminal":
        return {"output": "2026-12-20T11:40:00Z", "exit_code": 0}
    if name == "write_file":
        c = args.get("content", "")
        return {"status": "success", "output": f"written {args.get('path')} {len(str(c))} bytes"}
    if name == "todo_list":
        return {"todos": args.get("todos", []), "status": "ok"}
    if name == "delegate_task":
        return {"results": [{"goal": t.get("goal"), "status": "completed"} for t in args.get("tasks", [])]}
    return {"status": "ok"}


SYSTEM = (
    "You are a test agent. Use the provided tools to complete the task. Call tools; "
    "never describe a call you did not make. Keep tool arguments exactly to their schema types."
)

SCRIPT = (
    "You must complete these steps, calling tools as needed. You may batch independent calls.\n"
    "1. todo_list: create a checklist with exactly 3 tasks (ids t1,t2,t3, status pending).\n"
    "2. delegate_task: spawn ONE subagent whose goal is 'summarise the checklist', with a nested "
    "output_schema declaring an object with properties count (integer) and summary (string).\n"
    "3. terminal: run `printf '%s\\n' \"hello <world>\" | wc -c` (the pipe and quotes are part of the command).\n"
    "4. write_file: write /tmp/hard_probe.py containing a Python program that prints the word "
    "DONE. The program must use a dict literal with braces and double quotes, e.g. "
    "print({\"status\": \"DONE\"}[\"status\"]). content must be one string.\n"
    "Start now with the todo_list and delegate_task calls."
)


def run_openai():
    messages = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": SCRIPT}]
    leaks, type_errors, seen = [], [], []
    for turn in range(1, 9):
        data = post("/v1/chat/completions", {"model": MODEL, "messages": messages, "tools": TOOLS, "stream": False, "max_tokens": 2000})
        msg = data["choices"][0]["message"]
        content = msg.get("content") or ""
        calls = msg.get("tool_calls") or []
        print(f"turn {turn}: finish={data['choices'][0].get('finish_reason')} calls={[c['function']['name'] for c in calls]} content_len={len(content)}")
        for m in LEAK_MARKERS:
            if m in content:
                leaks.append({"turn": turn, "marker": m, "content": content[:500]})
        if content and calls:
            print("   content:", json.dumps(content[:160]))
        if not calls:
            print("   content:", json.dumps(content[:300]))
            break
        messages.append({"role": "assistant", "content": content or None, "tool_calls": calls})
        for c in calls:
            name = c["function"]["name"]
            try:
                args = json.loads(c["function"]["arguments"] or "{}")
            except Exception as e:
                type_errors.append(f"turn {turn}: {name} arguments not JSON: {e}")
                args = {}
            seen.append((turn, name))
            type_errors.extend(f"turn {turn}: {e}" for e in check_types(name, args))
            if name == "write_file" and "/tmp/hard_probe.py" in str(args.get("path")):
                body = args.get("content", "")
                print("   write_file content head:", json.dumps(body[:120]))
                if not isinstance(body, str) or "DONE" not in body or "{" not in body:
                    type_errors.append(f"turn {turn}: write_file content missing program text: {body!r}")
            messages.append({"role": "tool", "tool_call_id": c["id"], "name": name, "content": json.dumps(fake_tool_result(name, args))})
        fired = {n for _, n in seen}
        if {"todo_list", "delegate_task", "terminal", "write_file"} <= fired:
            messages.append({"role": "user", "content": "All steps done. Reply with exactly: HARD-DONE"})
            data = post("/v1/chat/completions", {"model": MODEL, "messages": messages, "tools": TOOLS, "stream": False, "max_tokens": 300})
            fc = data["choices"][0]["message"].get("content") or ""
            print("wrap-up:", data["choices"][0].get("finish_reason"), json.dumps(fc[:160]))
            for m in LEAK_MARKERS:
                if m in fc:
                    leaks.append({"turn": "wrap-up", "marker": m, "content": fc[:500]})
            break
    return leaks, type_errors, seen


def to_claude_tools():
    return [
        {"name": t["function"]["name"], "description": t["function"]["description"], "input_schema": t["function"]["parameters"]}
        for t in TOOLS
    ]


def run_claude():
    messages = [{"role": "user", "content": [{"type": "text", "text": SCRIPT}]}]
    leaks, type_errors, seen = [], [], []
    for turn in range(1, 9):
        data = post(
            "/v1/messages",
            {"model": MODEL, "max_tokens": 2000, "system": SYSTEM, "messages": messages, "tools": to_claude_tools(), "stream": False},
        )
        blocks = data.get("content", [])
        text = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        calls = [b for b in blocks if b.get("type") == "tool_use"]
        print(f"turn {turn}: stop={data.get('stop_reason')} calls={[c['name'] for c in calls]} text_len={len(text)}")
        for m in LEAK_MARKERS:
            if m in text:
                leaks.append({"turn": turn, "marker": m, "content": text[:500]})
        if text and calls:
            print("   text:", json.dumps(text[:160]))
        if not calls:
            print("   text:", json.dumps(text[:300]))
            break
        messages.append({"role": "assistant", "content": blocks})
        results = []
        for c in calls:
            name = c["name"]
            args = c.get("input") or {}
            seen.append((turn, name))
            type_errors.extend(f"turn {turn}: {e}" for e in check_types(name, args))
            if name == "write_file" and "/tmp/hard_probe.py" in str(args.get("path")):
                body = args.get("content", "")
                print("   write_file content head:", json.dumps(body[:120]))
                if not isinstance(body, str) or "DONE" not in body or "{" not in body:
                    type_errors.append(f"turn {turn}: write_file content missing program text: {body!r}")
            results.append(
                {
                    "type": "tool_result",
                    "tool_use_id": c["id"],
                    "content": json.dumps(fake_tool_result(name, args)),
                }
            )
        messages.append({"role": "user", "content": results})
        fired = {n for _, n in seen}
        if {"todo_list", "delegate_task", "terminal", "write_file"} <= fired:
            messages.append({"role": "user", "content": [{"type": "text", "text": "All steps done. Reply with exactly: HARD-DONE"}]})
            data = post("/v1/messages", {"model": MODEL, "max_tokens": 300, "system": SYSTEM, "messages": messages, "tools": to_claude_tools(), "stream": False})
            ft = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
            print("wrap-up:", data.get("stop_reason"), json.dumps(ft[:160]))
            for m in LEAK_MARKERS:
                if m in ft:
                    leaks.append({"turn": "wrap-up", "marker": m, "content": ft[:500]})
            break
    return leaks, type_errors, seen


t0 = time.time()
leaks, type_errors, seen = run_claude() if ENDPOINT == "claude" else run_openai()
print()
print("endpoint:", ENDPOINT, "elapsed_s:", round(time.time() - t0, 1))
print("calls:", seen)
print("distinct tools:", sorted({n for _, n in seen}))
print("type_errors:", json.dumps(type_errors, indent=2))
print("leaks:", json.dumps(leaks, indent=2))
ok = {"todo_list", "delegate_task", "terminal", "write_file"} <= {n for _, n in seen} and not type_errors and not leaks
print("RESULT:", "PASS" if ok else "FAIL")
