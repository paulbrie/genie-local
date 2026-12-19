#!/usr/bin/python3 -I
"""A stand-in for Muse's pod, for muse's tests (README.md).

An OpenAI-compatible server on 127.0.0.1 (a free port unless --port), printing
"port N" on its first line, until SIGTERM. Its behaviours are switches, so each
of the gate's and the probe's answers to a pod can be shown:

  --key K | --open          a key required (401 without it) or an open pod
  --apis chat,responses     which of POST /v1/chat/completions and /v1/responses exist
  --tools good|malformed|text|absent
                            native tool calls; broken JSON arguments; the call
                            printed as text (a server without a tool parser);
                            a 400 as vLLM gives without --enable-auto-tool-choice
  --vision on|off           off: a 400 for any picture, as a text-only model
  --script FILE             JSON {answer_key(text, pictures): reply}: the replies
                            a capable model would give (pictures are known by hash)
  --usage on|off            the usage chunk when stream_options.include_usage asks
  --reject-stream-options   a 400 naming stream_options, as some servers do
  --context N               the context limit: longer prompts get vLLM's 400
  --max-model-len N         what /v1/models says (default: --context; -1: nothing)
  --tps N                   tokens a second when streaming (0: as fast as it can)
  --slow S                  an answer that takes S seconds to generate
  --first-byte S            S seconds before the first byte
  --cut S                   RunPod's proxy: an answer that sends nothing for S
                            seconds (default 100) is cut with a 524
  --drop-after N            close the connection after N pieces, no end mark
  --fail CODE:N             the first N POSTs get HTTP CODE (429, 500, 503, 524)
  --echo-auth               error messages repeat the Authorization header
                            (the gate must keep its key out of what it shows)
  --agent FILE              a scripted agent for muse run's tests (Responses
                            with tools): JSON {"steps": [...]}, each step
                            {"call": NAME, "arguments": {...}} or {"text": ...};
                            the step is the number of tool outputs in the input
                            so far; {"repeat": true} on a step keeps it for ever

GET /_mock/requests lists what it received (headers' names and the
Authorization's presence, bodies), for the tests; POST /_mock/reset empties it.
"""

import argparse
import base64
import hashlib
import http.server
import json
import re
import signal
import socket
import socketserver
import sys
import threading
import time


def answer_key(text, images=()):
    """The script's key for a question: its text and the SHA-256 of each picture's bytes."""
    parts = [text.strip()] + [hashlib.sha256(image).hexdigest() for image in images]
    return hashlib.sha256("\0".join(parts).encode()).hexdigest()


def data_url_bytes(url):
    m = re.match(r"^data:[a-z]+/[a-z0-9.+-]+;base64,(.*)$", url or "", re.S)
    if not m:
        return None
    try:
        return base64.b64decode(m.group(1))
    except ValueError:
        return None


def chat_parts(messages):
    """(all text, the last user message's text, its pictures, the last message's role and text)."""
    texts, last_text, last_images = [], "", []
    last_role, last_content = None, ""
    for message in messages if isinstance(messages, list) else []:
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        text, images = "", []
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            bits = []
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "text":
                    bits.append(part.get("text", ""))
                elif part.get("type") == "image_url":
                    url = (part.get("image_url") or {}).get("url") if isinstance(part.get("image_url"), dict) else part.get("image_url")
                    data = data_url_bytes(url)
                    if data is not None:
                        images.append(data)
            text = "\n".join(bits)
        texts.append(text)
        if message.get("role") == "user":
            last_text, last_images = text, images
        last_role, last_content = message.get("role"), text
    return "\n".join(texts), last_text, last_images, last_role, last_content


def responses_parts(body):
    texts = [body.get("instructions") or ""]
    last_text, last_images, last_role, last_content = "", [], None, ""
    items = body.get("input")
    if isinstance(items, str):
        items = [{"role": "user", "content": items}]
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "function_call_output":
            last_role, last_content = "tool", str(item.get("output", ""))
            texts.append(last_content)
            continue
        if item.get("type") == "function_call":
            last_role, last_content = "assistant", ""
            continue
        content = item.get("content")
        text, images = "", []
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            bits = []
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") in ("input_text", "text", "output_text"):
                    bits.append(part.get("text", ""))
                elif part.get("type") == "input_image":
                    data = data_url_bytes(part.get("image_url"))
                    if data is not None:
                        images.append(data)
            text = "\n".join(bits)
        texts.append(text)
        if item.get("role") == "user":
            last_text, last_images = text, images
        last_role, last_content = item.get("role"), text
    return "\n".join(texts), last_text, last_images, last_role, last_content


def instance(schema, prompt):
    """A value for a JSON schema, its fields taken from hints like `"word" set to "x"` in the prompt."""
    kind = schema.get("type") if isinstance(schema, dict) else None
    if isinstance(schema, dict) and schema.get("enum"):
        return schema["enum"][0]
    if kind == "object":
        out = {}
        for name, sub in (schema.get("properties") or {}).items():
            m = re.search(rf'"{re.escape(name)}" set to (?:"([^"]*)"|(-?[0-9]+(?:\.[0-9]+)?)|(true|false))', prompt)
            if m and m.group(1) is not None:
                out[name] = m.group(1)
            elif m and m.group(2) is not None:
                out[name] = int(m.group(2)) if re.match(r"^-?[0-9]+$", m.group(2)) else float(m.group(2))
            elif m and m.group(3) is not None:
                out[name] = m.group(3) == "true"
            else:
                out[name] = instance(sub, prompt)
        return out
    if kind == "array":
        return [instance(schema.get("items") or {}, prompt)]
    if kind == "integer":
        return 1
    if kind == "number":
        return 1.5
    if kind == "boolean":
        return True
    return "x"


class Pod:
    def __init__(self, args):
        self.args = args
        self.script = {}
        if args.script:
            with open(args.script, encoding="utf-8") as f:
                self.script = json.load(f)
        self.agent = None
        if args.agent:
            with open(args.agent, encoding="utf-8") as f:
                self.agent = json.load(f)["steps"]
        self.fails = 0
        self.local = threading.local()
        self.lock = threading.Lock()
        self.requests = []
        self.ids = 0

    def next_id(self):
        with self.lock:
            self.ids += 1
            return self.ids

    def failing(self):
        if not self.args.fail:
            return None
        code, count = self.args.fail.split(":")
        with self.lock:
            if self.fails < int(count):
                self.fails += 1
                return int(code)
        return None

    def decide(self, api, body):
        """What the model says: {"text": ...} or {"calls": [(name, arguments)]} or {"error": (status, message)}."""
        a = self.args
        if api == "chat":
            everything, last_text, images, last_role, last_content = chat_parts(body.get("messages"))
            tools = [t.get("function", {}) for t in body.get("tools") or [] if isinstance(t, dict)]
            choice = body.get("tool_choice")
            forced = choice.get("function", {}).get("name") if isinstance(choice, dict) else None
            schema = (body.get("response_format") or {}).get("json_schema", {}).get("schema") if isinstance(body.get("response_format"), dict) else None
            max_out = body.get("max_tokens") or body.get("max_completion_tokens") or 0
        else:
            everything, last_text, images, last_role, last_content = responses_parts(body)
            tools = [t for t in body.get("tools") or [] if isinstance(t, dict) and t.get("type") == "function"]
            choice = body.get("tool_choice")
            forced = choice.get("name") if isinstance(choice, dict) else None
            fmt = (body.get("text") or {}).get("format") if isinstance(body.get("text"), dict) else None
            schema = fmt.get("schema") if isinstance(fmt, dict) and fmt.get("type") == "json_schema" else None
            max_out = body.get("max_output_tokens") or 0
        if images and a.vision == "off":
            return {"error": (400, f"{a.model} is not a multimodal model: image input is not supported")}
        prompt_tokens = len(everything) // 4 + 1000 * len(images)
        if a.context and prompt_tokens + int(max_out) > a.context:
            return {"error": (400, f"This model's maximum context length is {a.context} tokens. However, you requested {prompt_tokens + int(max_out)} tokens ({prompt_tokens} in the messages, {max_out} in the completion). Please reduce the length of the messages or completion.")}
        self.local.prompt_tokens = prompt_tokens
        if self.agent is not None and api == "responses" and tools:
            done = sum(1 for item in body.get("input") or [] if isinstance(item, dict) and item.get("type") == "function_call_output")
            step = self.agent[min(done, len(self.agent) - 1)] if self.agent else {"text": "done"}
            if done >= len(self.agent) and not step.get("repeat"):
                return {"text": "done"}
            if "call" in step:
                return {"calls": [(step["call"], json.dumps(step.get("arguments") or {}))]}
            return {"text": step.get("text", "done")}
        if tools:
            if a.tools == "absent":
                return {"error": (400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set')}
            if last_role == "tool":
                return {"text": f"The tool returned: {last_content.strip()}"}
            fn = next((t for t in tools if t.get("name") == forced), tools[0])
            if a.tools == "malformed":
                return {"calls": [(fn.get("name"), '{"city": "Par')]}
            calls = []
            props = (fn.get("parameters") or {}).get("properties") or {}
            for name, sub in props.items():
                if isinstance(sub, dict) and sub.get("enum"):
                    seen = sorted((last_text.find(v), v) for v in sub["enum"] if isinstance(v, str) and v in last_text)
                    values = [v for _, v in seen] or [sub["enum"][0]]
                    calls = [(fn.get("name"), json.dumps({name: v})) for v in values]
                    break
            if not calls:
                calls = [(fn.get("name"), json.dumps(instance(fn.get("parameters") or {}, last_text)))]
            if a.tools == "text":
                return {"text": "".join(f'<tool_call>{{"name": "{n}", "arguments": {args}}}</tool_call>' for n, args in calls)}
            return {"calls": calls}
        key = answer_key(last_text, images)
        if key in self.script:
            return {"text": self.script[key]}
        if schema:
            return {"text": json.dumps(instance(schema, last_text))}
        if api == "chat" and isinstance(body.get("response_format"), dict) and body["response_format"].get("type") == "json_object":
            hints = re.findall(r'"([A-Za-z_]+)" set to "([^"]*)"', last_text)
            return {"text": json.dumps(dict(hints))}
        m = re.search(r"Reply with exactly: (\S+)", last_text)
        if m:
            return {"text": m.group(1)}
        m = re.search(r"Count from 1 to ([0-9]+)", last_text)
        if m:
            return {"text": " ".join(str(i) for i in range(1, min(int(m.group(1)), 5000) + 1))}
        if "markers" in last_text:
            marks = list(dict.fromkeys(re.findall(r"MARK-[0-9a-f]+", everything)))
            return {"text": " ".join(marks) or "none"}
        if images:
            return {"text": "I see a picture."}
        return {"text": "This is the mock pod's answer."}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send_json(self, status, obj, extra=()):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, message):
        if self.server.pod.args.echo_auth:
            message += f" (got Authorization: {self.headers.get('Authorization')})"
        self.send_json(status, {"error": {"message": message, "type": "error", "code": status}})

    def authorized(self):
        pod = self.server.pod
        if pod.args.open:
            return True
        return self.headers.get("Authorization") == f"Bearer {pod.args.key}"

    def note(self, body):
        pod = self.server.pod
        with pod.lock:
            pod.requests.append({
                "method": self.command, "path": self.path, "authorization": self.headers.get("Authorization") is not None,
                "authorized": self.authorized(), "headers": sorted(self.headers.keys()), "body": body,
            })

    def do_GET(self):
        pod = self.server.pod
        if self.path == "/_mock/requests":
            with pod.lock:
                return self.send_json(200, pod.requests)
        self.note(None)
        if self.path != "/v1/models":
            return self.send_json(404, {"detail": "Not Found"})
        if not self.authorized():
            return self.error(401, "Unauthorized")
        card = {"id": pod.args.model, "object": "model", "owned_by": "mock"}
        length = pod.args.max_model_len or pod.args.context
        if length > 0:  # --max-model-len -1: the limit applies but /v1/models doesn't say it
            card["max_model_len"] = length
        self.send_json(200, {"object": "list", "data": [card]})

    def do_POST(self):
        pod = self.server.pod
        size = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(size)
        if self.path == "/_mock/reset":
            with pod.lock:
                pod.requests.clear()
            return self.send_json(200, {"ok": True})
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            body = None
        self.note(body)
        api = {"/v1/chat/completions": "chat", "/v1/responses": "responses"}.get(self.path)
        if api is None or api not in pod.args.apis.split(","):
            return self.send_json(404, {"detail": "Not Found"})
        if not self.authorized():
            return self.error(401, "Unauthorized")
        if not isinstance(body, dict):
            return self.error(400, "the body is not JSON")
        code = pod.failing()
        if code:
            extra = [("Retry-After", "0")] if code == 429 else []
            return self.send_json(code, {"error": {"message": f"mock failure {code}"}}, extra)
        if pod.args.reject_stream_options and "stream_options" in body:
            return self.error(400, "Unrecognized request argument supplied: stream_options")
        decided = pod.decide(api, body)
        if "error" in decided:
            return self.error(*decided["error"])
        stream = body.get("stream") is True
        pieces = self.pieces(decided)
        thinking = 0
        if pod.args.think and "calls" not in decided:
            # a reasoning model: --think hidden tokens before the answer, all counted against the cap
            thinking = pod.args.think
            cap = next((body[n] for n in ("max_tokens", "max_completion_tokens", "max_output_tokens") if isinstance(body.get(n), int)), None)
            if cap is not None and cap < thinking + len(pieces):
                kept = pieces[: max(0, cap - thinking)]
                decided = {**decided, "text": "".join(kept), "cut": True}
                pieces, thinking = kept or [""], min(thinking, cap)
        duration = pod.args.slow or (len(pieces) / pod.args.tps if pod.args.tps else 0)
        delay = pod.args.first_byte
        if not stream and delay + duration > pod.args.cut or stream and delay > pod.args.cut:
            time.sleep(pod.args.cut)
            data = b"<html><body>524: A timeout occurred</body></html>"
            self.send_response(524)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        time.sleep(delay)
        usage_in, usage_out = getattr(pod.local, "prompt_tokens", 10), len(pieces) + thinking
        if not stream:
            time.sleep(duration)
            return self.send_json(200, self.whole(api, body, decided, usage_in, usage_out))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        gap = duration / max(1, len(pieces))
        events = self.chat_events(body, decided, pieces, usage_in, usage_out) if api == "chat" else self.responses_events(body, decided, pieces, usage_in, usage_out)
        sent = 0
        try:
            for event, is_piece in events:
                if is_piece:
                    if pod.args.drop_after is not None and sent >= pod.args.drop_after:
                        self.wfile.flush()
                        self.connection.shutdown(socket.SHUT_RDWR)
                        return
                    sent += 1
                    if gap:
                        time.sleep(gap)
                data = event.encode()
                self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            pass
        self.close_connection = True

    @staticmethod
    def pieces(decided):
        if "calls" in decided:
            out = []
            for _, args in decided["calls"]:
                out += [args[i : i + 8] for i in range(0, len(args), 8)] or [""]
            return out
        text = decided["text"]
        return re.findall(r"\S+\s*|\s+", text) or [""]

    def whole(self, api, body, decided, usage_in, usage_out):
        model = self.server.pod.args.model
        if api == "chat":
            message = {"role": "assistant", "content": decided.get("text")}
            if "calls" in decided:
                message["tool_calls"] = [{"id": f"call_{i}", "type": "function", "function": {"name": n, "arguments": a}} for i, (n, a) in enumerate(decided["calls"])]
            return {"id": "chatcmpl-mock", "object": "chat.completion", "created": int(time.time()), "model": model,
                    "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if "calls" in decided else "length" if decided.get("cut") else "stop"}],
                    "usage": {"prompt_tokens": usage_in, "completion_tokens": usage_out, "total_tokens": usage_in + usage_out}}
        return self.response_object(decided, usage_in, usage_out)

    def response_object(self, decided, usage_in, usage_out):
        uid = decided.setdefault("uid", self.server.pod.next_id())
        if "calls" in decided:
            output = [{"type": "function_call", "id": f"fc_{uid}_{i}", "call_id": f"call_{uid}_{i}", "name": n, "arguments": a, "status": "completed"}
                      for i, (n, a) in enumerate(decided["calls"])]
        else:
            output = [{"type": "message", "id": f"msg_{uid}", "role": "assistant", "status": "completed",
                       "content": [{"type": "output_text", "text": decided["text"], "annotations": []}]}]
        cut = {"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"}} if decided.get("cut") else {"status": "completed"}
        return {"id": f"resp_{uid}", "object": "response", **cut, "model": self.server.pod.args.model, "output": output,
                "usage": {"input_tokens": usage_in, "output_tokens": usage_out, "total_tokens": usage_in + usage_out}}

    def chat_events(self, body, decided, pieces, usage_in, usage_out):
        model = self.server.pod.args.model
        base = {"id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": int(time.time()), "model": model}

        def chunk(delta, finish=None):
            return "data: " + json.dumps({**base, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}) + "\n\n"

        yield chunk({"role": "assistant", "content": ""}), False
        if "calls" in decided:
            for i, (name, args) in enumerate(decided["calls"]):
                yield chunk({"tool_calls": [{"index": i, "id": f"call_{i}", "type": "function", "function": {"name": name, "arguments": ""}}]}), False
                for j in range(0, len(args), 8):
                    yield chunk({"tool_calls": [{"index": i, "function": {"arguments": args[j : j + 8]}}]}), True
            yield chunk({}, "tool_calls"), False
        else:
            for piece in pieces:
                yield chunk({"content": piece}), True
            yield chunk({}, "length" if decided.get("cut") else "stop"), False
        options = body.get("stream_options") or {}
        if self.server.pod.args.usage == "on" and isinstance(options, dict) and options.get("include_usage"):
            yield "data: " + json.dumps({**base, "choices": [], "usage": {"prompt_tokens": usage_in, "completion_tokens": usage_out, "total_tokens": usage_in + usage_out}}) + "\n\n", False
        yield "data: [DONE]\n\n", False

    def responses_events(self, body, decided, pieces, usage_in, usage_out):
        def event(kind, obj):
            return f"event: {kind}\ndata: " + json.dumps({"type": kind, **obj}) + "\n\n"

        final = self.response_object(decided, usage_in, usage_out)
        yield event("response.created", {"response": {**final, "status": "in_progress", "output": [], "usage": None}}), False
        # each output item is announced, streamed and closed, as OpenAI's and vLLM's servers do (Codex reads the closed items)
        for index, item in enumerate(final["output"]):
            opened = {**item, "status": "in_progress"}
            if item["type"] == "function_call":
                opened["arguments"] = ""
            else:
                opened["content"] = []
            yield event("response.output_item.added", {"output_index": index, "item": opened}), False
            if item["type"] == "function_call":
                args = item["arguments"]
                for j in range(0, len(args), 8):
                    yield event("response.function_call_arguments.delta", {"item_id": item["id"], "output_index": index, "delta": args[j : j + 8]}), True
                yield event("response.function_call_arguments.done", {"item_id": item["id"], "output_index": index, "arguments": args}), False
            else:
                for piece in pieces:
                    yield event("response.output_text.delta", {"item_id": item["id"], "output_index": index, "content_index": 0, "delta": piece}), True
                yield event("response.output_text.done", {"item_id": item["id"], "output_index": index, "content_index": 0, "text": decided["text"]}), False
            yield event("response.output_item.done", {"output_index": index, "item": item}), False
        if self.server.pod.args.usage != "on":
            final = {**final, "usage": None}
        yield event("response.incomplete" if decided.get("cut") else "response.completed", {"response": final}), False


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def main(argv=None):
    p = argparse.ArgumentParser(prog="mockpod.py", description="a stand-in for Muse's pod (tests only)")
    p.add_argument("--port", type=int, default=0)
    who = p.add_mutually_exclusive_group()
    who.add_argument("--key", default="mock-key-for-tests")
    who.add_argument("--open", action="store_true")
    p.add_argument("--model", default="muse-mock")
    p.add_argument("--apis", default="chat,responses")
    p.add_argument("--tools", choices=("good", "malformed", "text", "absent"), default="good")
    p.add_argument("--vision", choices=("on", "off"), default="on")
    p.add_argument("--script")
    p.add_argument("--usage", choices=("on", "off"), default="on")
    p.add_argument("--think", type=int, default=0, help="a reasoning model: hidden tokens before each answer, counted against its cap")
    p.add_argument("--reject-stream-options", action="store_true")
    p.add_argument("--context", type=int, default=0)
    p.add_argument("--max-model-len", type=int, default=0, help="what /v1/models says (default: --context; -1: nothing)")
    p.add_argument("--tps", type=float, default=0)
    p.add_argument("--slow", type=float, default=0)
    p.add_argument("--first-byte", type=float, default=0)
    p.add_argument("--cut", type=float, default=100)
    p.add_argument("--drop-after", type=int)
    p.add_argument("--fail")
    p.add_argument("--echo-auth", action="store_true")
    p.add_argument("--agent", help="a scripted agent (JSON steps) for muse run's tests")
    args = p.parse_args(argv)
    server = Server(("127.0.0.1", args.port), Handler)
    server.pod = Pod(args)
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    print(f"port {server.server_address[1]}", flush=True)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
