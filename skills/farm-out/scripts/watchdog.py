import sys, json, os, time, signal, subprocess

pid = int(sys.argv[1])
log_file = sys.argv[2]
budget = float(sys.argv[3])
max_turns = int(sys.argv[4])

# Weighted tokens and raw per-class usage of each assistant message, by id. stream-json repeats a
# message once per content block; the last copy carries its final usage, so a repeat replaces rather
# than adds.
CLASSES = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
# modelUsage's camelCase spelling of each class; the output keeps the API names above.
MODEL_CLASSES = (("input_tokens", "inputTokens"), ("cache_creation_input_tokens", "cacheCreationInputTokens"),
                 ("cache_read_input_tokens", "cacheReadInputTokens"), ("output_tokens", "outputTokens"))
weight = {}
usage = {}
# Tool name of each tool_use block, by block id: the repeats of one message carry the same blocks.
tool_uses = {}
# The last `result` event; none when the child was killed at a cap or died before emitting one.
result_event = None


def alive():
    # The child belongs to farm.sh's shell, not to us: os.waitpid raised ChildProcessError on the
    # first EOF, so every row ever recorded W=0 and neither cap could fire. Probe it instead, and
    # treat a zombie (exited, not yet reaped by farm.sh's `wait`) as gone.
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        with open(f"/proc/{pid}/stat") as fh:
            return fh.read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout
        return bool(st.strip()) and not st.strip().startswith("Z")


def take(line):
    global result_event
    try:
        msg = json.loads(line)
    except ValueError:
        return
    if isinstance(msg, dict) and msg.get("type") == "result":
        result_event = msg
        return
    if not isinstance(msg, dict) or msg.get("type") != "assistant":
        return
    m = msg.get("message") or {}
    for block in m.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("id"):
            tool_uses[block["id"]] = block.get("name")
    mid = m.get("id")
    if not mid:
        return
    u = m.get("usage") or {}
    usage[mid] = {k: u.get(k, 0) for k in CLASSES}
    weight[mid] = (u.get("input_tokens", 0) + 1.25 * u.get("cache_creation_input_tokens", 0)
                   + 0.1 * u.get("cache_read_input_tokens", 0) + 5 * u.get("output_tokens", 0))


def over():
    # Which cap fired, or None. The request cap is named first when one message trips both.
    if max_turns > 0 and len(weight) > max_turns:
        return "requests"
    if budget > 0 and sum(weight.values()) > budget:
        return "tokens"
    return None


for _ in range(50):
    if os.path.exists(log_file):
        break
    time.sleep(0.1)

capped = None
try:
    f = open(log_file, "rb")
except OSError:
    f = None
# Binary + byte buffer: a read can land inside a multi-byte UTF-8 character or mid-JSON while the
# child is still writing. Only complete newline-terminated lines are decoded and handed to take().
buf = b""
while f is not None:
    chunk = f.read(65536)
    if chunk:
        buf += chunk
        while not capped and b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            take(line.decode("utf-8", "replace"))
            capped = over()
        if capped:
            break
        continue
    if not alive():
        # drain what the child wrote between the last read and its exit, incl. a final unterminated line
        buf += f.read()
        for line in buf.split(b"\n"):
            take(line.decode("utf-8", "replace"))
        break
    time.sleep(0.1)

if capped:
    try:
        os.kill(pid, signal.SIGTERM)
        for _ in range(100):
            if not alive():
                break
            time.sleep(0.1)
        else:
            os.kill(pid, signal.SIGKILL)
    except OSError:
        pass

def result_fields(r):
    # Named fields only: the event's cost fields are list-price estimates and are never carried.
    if r is None:
        return None
    denials = r.get("permission_denials")
    models = r.get("modelUsage")
    return {"numTurns": r.get("num_turns"), "durationMs": r.get("duration_ms"),
            "durationApiMs": r.get("duration_api_ms"), "subtype": r.get("subtype"),
            "terminalReason": r.get("terminal_reason"),
            "permissionDenials": len(denials) if isinstance(denials, list) else None,
            "modelTokens": {name: {k: (mu.get(c) if isinstance(mu, dict) else None) for k, c in MODEL_CLASSES}
                            for name, mu in models.items()} if isinstance(models, dict) else None}


tools = {}
for name in tool_uses.values():
    tools[name] = tools.get(name, 0) + 1

tokens = sum(weight.values())
print(json.dumps({"tokensW": int(tokens) if tokens == int(tokens) else tokens,
                  "turns": len(weight), "budgetExceeded": capped is not None, "capped": capped,
                  "usage": {k: sum(v[k] for v in usage.values()) for k in CLASSES},
                  "tools": tools, "result": result_fields(result_event)}))
