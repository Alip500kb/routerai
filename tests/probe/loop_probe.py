#!/usr/bin/env python3
"""Multi-turn tool-calling loop probe for xrouter deepseek-web (OpenAI shape).

Drives a fake agent loop: the model must call a tool, the harness returns a
result, and the model must call the next one. Every assistant message is
checked for leaked tool markup or argument payloads in `content`, and every
call's arguments are checked against the declared JSON types.

Usage: python3 loop_probe.py [base_url] [model]
"""
import json
import sys
import time
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:20128"
MODEL = sys.argv[2] if len(sys.argv) > 2 else "dsw/deepseek-v4.1-flash"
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
                                "output_schema": {"type": "object"},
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

LEAK_MARKERS = ("DSML", "<tool>", "</tool>", "<invoke", "</invoke>", "<parameter", "output_schema", '"calls"')


def post(path, payload, timeout=180):
    req = urllib.request.Request(
        f"{BASE}{path}",
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {KEY}",
            "Content-Type": "application/json",
        },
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
        return {"status": "success", "output": f"written {args.get('path')} {len(str(args.get('content','')))} bytes"}
    if name == "todo_list":
        return {"todos": args.get("todos", []), "status": "ok"}
    if name == "delegate_task":
        return {"results": [{"goal": t.get("goal"), "status": "completed", "summary": "subagent finished"} for t in args.get("tasks", [])]}
    return {"status": "ok"}


messages = [
    {
        "role": "system",
        "content": "You are a test agent. Use the provided tools to complete the task. Call tools; do not describe what you would do.",
    },
    {
        "role": "user",
        "content": (
            "Do this in order: (1) create a todo checklist with 3 tasks via todo_list; "
            "(2) run `date -u` via terminal; (3) write /tmp/loop_probe_report.txt via write_file "
            "containing the date line and the word DONE; (4) spawn one subagent via delegate_task "
            "to summarise the todo list. Call the tools now."
        ),
    },
]

leaks = []
type_errors = []
seen_calls = []
t0 = time.time()
for turn in range(1, 9):
    body = {"model": MODEL, "messages": messages, "tools": TOOLS, "stream": False, "max_tokens": 1500}
    data = post("/v1/chat/completions", body)
    msg = data["choices"][0]["message"]
    content = msg.get("content") or ""
    calls = msg.get("tool_calls") or []
    finish = data["choices"][0].get("finish_reason")
    print(f"turn {turn}: finish={finish} calls={[c['function']['name'] for c in calls]} content_len={len(content)}")
    if content:
        for m in LEAK_MARKERS:
            if m in content:
                leaks.append({"turn": turn, "marker": m, "content": content[:400]})
        print("   content:", json.dumps(content[:200]))
    if not calls:
        if turn == 1:
            print("   !! no tool call on the first turn")
        print("   final answer reached")
        break
    messages.append({"role": "assistant", "content": content or None, "tool_calls": calls})
    for c in calls:
        name = c["function"]["name"]
        try:
            args = json.loads(c["function"]["arguments"] or "{}")
        except Exception as e:
            type_errors.append(f"turn {turn}: {name} arguments not JSON: {e}")
            args = {}
        seen_calls.append((turn, name, sorted(args.keys())))
        type_errors.extend(f"turn {turn}: {e}" for e in check_types(name, args))
        messages.append(
            {
                "role": "tool",
                "tool_call_id": c["id"],
                "name": name,
                "content": json.dumps(fake_tool_result(name, args)),
            }
        )
    # Once the required four tool families have all fired, ask for a short wrap-up.
    fired = {n for _, n, _ in seen_calls}
    if {"todo_list", "terminal", "write_file", "delegate_task"} <= fired:
        messages.append({"role": "user", "content": "All four tools succeeded. Reply with exactly: LOOP-DONE"})
        data = post("/v1/chat/completions", {"model": MODEL, "messages": messages, "tools": TOOLS, "stream": False, "max_tokens": 400})
        final = data["choices"][0]["message"]
        fcontent = final.get("content") or ""
        print(f"wrap-up: finish={data['choices'][0].get('finish_reason')} content={json.dumps(fcontent[:200])}")
        for m in LEAK_MARKERS:
            if m in fcontent:
                leaks.append({"turn": "wrap-up", "marker": m, "content": fcontent[:400]})
        break

print()
print("elapsed_s:", round(time.time() - t0, 1))
print("calls:", [(t, n) for t, n, _ in seen_calls])
print("distinct tools:", sorted({n for _, n, _ in seen_calls}))
print("type_errors:", json.dumps(type_errors, indent=2))
print("leaks:", json.dumps(leaks, indent=2))
ok = (
    {"todo_list", "terminal", "write_file", "delegate_task"} <= {n for _, n, _ in seen_calls}
    and not type_errors
    and not leaks
)
print("RESULT:", "PASS" if ok else "FAIL")
