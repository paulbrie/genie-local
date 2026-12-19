"""muse probe: what the pod serves and what Muse can do, measured (README.md).

Every probe is a request through the gate (the key, the scan and the budgets as
for any call) with a known answer, a nonce or a picture drawn here, so nothing
can be guessed; each says pass, fail or unknown, with its evidence. The report
is printed (text, or --json) and kept in the state folder as probe-<time>.json.
"""

import json
import os
import random
import re
import threading
import time

import musecli as mc
import pngdraw

G = mc.G
cb = G.cb

GROUPS = {
    "connection": ["reachable", "open-pod", "auth", "models"],
    "apis": ["chat", "streaming", "usage", "responses"],
    "tools": ["tools-forced", "tools-auto", "tools-parallel", "tools-roundtrip", "responses-tools"],
    "json": ["json-schema", "json-object"],
    "vision": ["vision-code", "vision-count", "vision-colour", "vision-quadrant", "vision-blank", "vision-compare"],
    "context": ["context-declared", "context-recall"],
    "speed": ["throughput", "parallel", "long-stream"],
}
ORDER = [name for names in GROUPS.values() for name in names]
GROUP_OF = {name: group for group, names in GROUPS.items() for name in names}
SMALL = 400  # tokens for a short answer, raised to [limits] min_output_tokens: a reasoning model thinks first

CITY_TOOL = {
    "name": "get_code",
    "description": "Look up the secret code of a city.",
    "parameters": {"type": "object", "properties": {"city": {"type": "string", "enum": ["Paris", "Oslo", "Rome"]}}, "required": ["city"], "additionalProperties": False},
}


class Unknown(Exception):
    """A probe that couldn't be decided (an earlier one failed, or the answer says nothing)."""


class Check:
    def __init__(self, name, status, evidence, data=None):
        self.name, self.status, self.evidence, self.data = name, status, evidence, data or {}

    def json(self):
        return {"name": self.name, "group": GROUP_OF.get(self.name), "status": self.status, "evidence": self.evidence, "data": self.data}


def rng_for(seed, label):
    return random.Random(f"{seed}-{label}") if seed is not None else random.SystemRandom()


def nonce(rng, n=8):
    return "".join(rng.choice("0123456789abcdef") for _ in range(n))


def short(text, limit=100):
    return cb.shown((text or "").strip(), limit)


# ---------------------------------------------------------------- the pictures


def vision_cases(rng):
    """The vision probes: (name, question, [png bytes], expected, check(answer) -> bool)."""
    cases = []
    code = "".join(rng.choice(pngdraw.PLAIN) for _ in range(5))
    c = pngdraw.Canvas(640, 240)
    scale = 10
    c.text((640 - c.text_width(code, scale)) // 2, (240 - 7 * scale) // 2, code, "black", scale)
    cases.append(("vision-code", "What text is written in the picture? Reply with the text only.", [c.png()], code,
                  lambda a, code=code: re.sub(r"[^A-Z0-9]", "", a.upper()) == code))

    count = rng.randint(2, 7)
    c = pngdraw.Canvas(640, 400)
    cells = rng.sample([(x, y) for x in range(5) for y in range(3)], count)
    for x, y in cells:
        c.rect(40 + x * 120, 40 + y * 120, 60, 60, "blue")
    words = {"two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7}
    cases.append(("vision-count", "How many blue squares are in the picture? Reply with a number only.", [c.png()], str(count),
                  lambda a, count=count: first_number(a, words) == count))

    colour = rng.choice(["red", "green", "blue", "yellow", "orange", "purple"])
    c = pngdraw.Canvas(400, 400)
    c.disc(200, 200, 130, colour)
    others = {"red", "green", "blue", "yellow", "orange", "purple"} - {colour}
    synonyms = {"purple": ("purple", "violet")}.get(colour, (colour,))
    cases.append(("vision-colour", "What colour is the circle? Reply with one word.", [c.png()], colour,
                  lambda a, s=synonyms, o=others: any(w in a.lower() for w in s) and not any(w in a.lower() for w in o)))

    quadrants = ["top left", "top right", "bottom left", "bottom right"]
    where = rng.choice(quadrants)
    c = pngdraw.Canvas(400, 400)
    c.rect(198, 0, 4, 400, "grey")
    c.rect(0, 198, 400, 4, "grey")
    x = 50 if "left" in where else 250
    y = 50 if "top" in where else 250
    c.rect(x, y, 100, 100, "red")
    cases.append(("vision-quadrant", "The picture is split into four parts. In which part is the red square: top left, top right, bottom left or bottom right? Reply with those words only.",
                  [c.png()], where, lambda a, where=where: normal_words(a) == where))

    c = pngdraw.Canvas(400, 300)
    cases.append(("vision-blank", "Describe what is in this picture in at most ten words. If there is nothing in it, reply NOTHING.", [c.png()], "NOTHING",
                  lambda a: bool(re.search(r"(?i)\b(nothing|blank|empty|plain white|all white|white)\b", a)) and not re.search(r"(?i)\b(circle|square|text|letter|number|button|shape)s?\b", a)))

    missing = rng.choice(["FIRST", "SECOND"])
    pictures = []
    for which in ("FIRST", "SECOND"):
        c = pngdraw.Canvas(480, 320, "light")
        c.rect(40, 40, 400, 240, "white")
        c.frame(40, 40, 400, 240, "grey", 3)
        c.text(70, 70, "SAVE CHANGES?", "black", 4)
        if which != missing:
            c.rect(300, 200, 110, 50, "green")
            c.text(300 + (110 - c.text_width("OK", 4)) // 2, 211, "OK", "white", 4)
        pictures.append(c.png())
    cases.append(("vision-compare", "Here are two pictures, the first and the second. Which one has no green button? Reply FIRST or SECOND.", pictures, missing,
                  lambda a, missing=missing: re.sub(r"[^A-Z]", "", a.upper()) == missing))
    return cases


def first_number(text, words):
    m = re.search(r"\b([0-9]+)\b", text)
    if m:
        return int(m.group(1))
    for word, value in words.items():
        if re.search(rf"(?i)\b{word}\b", text):
            return value
    return None


def normal_words(text):
    return " ".join(re.findall(r"[a-z]+", text.lower().replace("-", " ")))


# ---------------------------------------------------------------- the probes


class Probe:
    def __init__(self, args, gate, cfg):
        self.args, self.gate, self.cfg = args, gate, cfg
        self.job = mc.new_job("probe")
        self.model = cfg["endpoint"]["model"] or None
        self.seen = {}
        self.results = {}
        self.rng = rng_for(args.seed, "nonces")
        # the cap of every short answer: a reasoning model (Muse is one) may think for
        # thousands of tokens before it writes three words; 400 cut it off mid-thought
        self.small = max(SMALL, cfg["limits"]["min_output_tokens"])

    def body(self, body):
        if not self.cfg["endpoint"]["model"] and self.model:
            body["model"] = self.model
        return body

    def chat(self, body, **kw):
        try:
            return self.gate.call("chat/completions", self.body(body), self.job, **kw)
        except G.GateError as error:
            m = re.search(r"maximum context length is ([0-9]+)", str(error))
            if not m or self.gate.context:
                raise
            # the cap asked for more than the whole context (a small model under the reasoning
            # floor): the server said its context; ask again within it
            self.seen["context_error"] = int(m.group(1))
            self.know_context(int(m.group(1)))
            return self.gate.call("chat/completions", self.body(body), self.job, **kw)

    def cut(self, name, result, endpoint="chat/completions"):
        """A check saying the answer was cut by its cap before the model finished (it was
        still reasoning, or writing), if it was: that is not a wrong answer."""
        if not mc.truncated(endpoint, result):
            return None
        return Check(name, "truncated", f"truncated by the cap ({result.cap} tokens, {result.tokens_out} used): the model had not finished; "
                     "not a wrong answer ([limits] min_output_tokens)", {"truncated": True, "cap": result.cap, "tokens_out": result.tokens_out})

    def know_context(self, tokens):
        """Once the context is known, the gate keeps every answer's cap within what a request leaves of it."""
        if isinstance(tokens, int) and tokens > 0:
            self.gate.context = tokens

    def passed(self, name):
        r = self.results.get(name)
        return r is not None and r.status == "pass"

    def need(self, *names):
        for name in names:
            r = self.results.get(name)
            if r is not None and r.status != "pass":
                raise Unknown(f"not decided: {name} did not pass")

    # connection
    def p_reachable(self):
        try:
            result = self.gate.call("models", job=self.job, timeout=max(self.cfg["timeouts"]["health"], 10))
        except G.GateError as error:
            self.seen["reach_error"] = error
            if error.kind == "auth":
                return Check("reachable", "pass", f"GET /v1/models answered HTTP {error.status}: the pod is up (the key: see auth)")
            return Check("reachable", "fail", f"{error.kind}: {error}")
        self.seen["models"] = result.data
        return Check("reachable", "pass", f"GET /v1/models answered HTTP {result.status} in {result.seconds:.2f} s", {"seconds": round(result.seconds, 3)})

    def p_open_pod(self):
        try:
            result = self.gate.call("models", job=self.job, auth=False, timeout=max(self.cfg["timeouts"]["health"], 10))
        except G.GateError as error:
            if error.kind == "auth":
                return Check("open-pod", "pass", f"without the key the pod says HTTP {error.status}: a key is required")
            return Check("open-pod", "unknown", f"without the key: {error.kind}: {error}")
        return Check("open-pod", "fail", "THE POD ANSWERS WITHOUT A KEY: anyone who finds its address can use the model and read what is sent to it. "
                     "Restart its server with an API key (vLLM: --api-key) before sending anything.", {"warning": "open pod", "status": result.status})

    def p_auth(self):
        error = self.seen.get("reach_error")
        if error is None and "models" in self.seen:
            return Check("auth", "pass", "the pod accepts the key")
        if error is not None and error.kind == "auth":
            return Check("auth", "fail", f"the pod refuses the key (HTTP {error.status}): check {G.key_path()}")
        raise Unknown("the pod didn't answer")

    def p_models(self):
        data = self.seen.get("models")
        if not isinstance(data, dict):
            raise Unknown("no model list")
        cards = [m for m in data.get("data") or [] if isinstance(m, dict) and isinstance(m.get("id"), str)]
        ids = [m["id"] for m in cards]
        lengths = {m["id"]: m["max_model_len"] for m in cards if isinstance(m.get("max_model_len"), int)}
        info = {"models": ids, "max_model_len": lengths}
        configured = self.cfg["endpoint"]["model"]
        if configured:
            if configured in ids:
                self.seen["declared"] = lengths.get(configured)
                self.know_context(lengths.get(configured))
                return Check("models", "pass", f"{configured} is served" + (f" (max_model_len {lengths[configured]})" if configured in lengths else ""), info)
            return Check("models", "fail", f"{configured} is not among the served models: {short(', '.join(ids), 200) or 'none'}", info)
        if len(ids) == 1:
            self.model = ids[0]
            self.seen["declared"] = lengths.get(ids[0])
            self.know_context(lengths.get(ids[0]))
            return Check("models", "pass", f"one model served: {short(ids[0])}; set model = \"{short(ids[0])}\" in config.toml", info)
        return Check("models", "fail", f"no model set in config.toml, and the pod serves {len(ids)}: {short(', '.join(ids), 200)}", info)

    # the APIs
    def p_chat(self):
        if not self.model:
            raise Unknown("no model to ask")
        word = f"PONG-{nonce(self.rng)}"
        try:
            result = self.chat({"messages": [{"role": "user", "content": f"Reply with exactly: {word}"}], "max_tokens": self.small})
        except G.GateError as error:
            self.seen["chat_error"] = error
            return Check("chat", "fail", f"{error.kind}: {error}")
        self.seen["chat"] = result
        text, _ = mc.answer_of("chat/completions", result.data)
        reasoning = bool(((result.data.get("choices") or [{}])[0].get("message") or {}).get("reasoning_content"))
        data = {"reasoning_content": reasoning}
        if word in text:
            return Check("chat", "pass", f"POST /v1/chat/completions answered {short(text, 60)!s}" + ("; a reasoning model (reasoning_content seen)" if reasoning else ""), data)
        return self.cut("chat", result) or Check("chat", "fail", f"asked for {word}, got {short(text, 80) or '(nothing)'}", data)

    def p_streaming(self):
        result = self.seen.get("chat")
        if result is None:
            raise Unknown("no chat answer")
        if not result.streamed:
            return Check("streaming", "fail", "the pod answered whole, not as a stream: an answer past 100 s would be cut by RunPod's proxy")
        return Check("streaming", "pass", f"{result.chunks} chunks; first byte {result.first_byte:.2f} s", {"chunks": result.chunks, "first_byte": round(result.first_byte, 3)})

    def p_usage(self):
        result = self.seen.get("chat")
        if result is None:
            raise Unknown("no chat answer")
        if result.estimated:
            return Check("usage", "fail", "no usage in the stream: the gate estimates tokens (4 characters a token) and the budgets are rough")
        return Check("usage", "pass", f"usage in the stream: {result.tokens_in} in, {result.tokens_out} out")

    def p_responses(self):
        if not self.model:
            raise Unknown("no model to ask")
        word = f"PONG-{nonce(self.rng)}"
        try:
            result = self.gate.call("responses", self.body({"input": f"Reply with exactly: {word}", "max_output_tokens": self.small}), self.job)
        except G.GateError as error:
            hint = " (Codex speaks only the Responses API: step 2's option A is out; opencode uses chat-completions)" if error.status == 404 else ""
            return Check("responses", "fail", f"{error.kind}: {error}{hint}")
        text, _ = mc.answer_of("responses", result.data)
        if word in text:
            return Check("responses", "pass", f"POST /v1/responses answered {short(text, 60)}")
        return self.cut("responses", result, "responses") or Check("responses", "fail", f"asked for {word}, got {short(text, 80) or '(nothing)'}")

    # tools
    def tool_answer(self, name, body, want):
        """Run a tool-calling request; WANT is the list of cities expected in the calls."""
        self.need("chat")
        try:
            result = self.chat(body)
        except G.GateError as error:
            hint = ""
            if "tool" in str(error).lower() and ("auto" in str(error).lower() or "parser" in str(error).lower()):
                hint = " (vLLM serves tools only with --enable-auto-tool-choice --tool-call-parser <the model's parser>)"
            return Check(name, "fail", f"{error.kind}: {error}{hint}"), None
        text, calls = mc.answer_of("chat/completions", result.data)
        if not calls:
            cut = self.cut(name, result)
            if cut:
                return cut, None
            if re.search(r"(?i)<tool_call>|\"name\"\s*:\s*\"get_code\"|get_code\(", text or ""):
                return Check(name, "fail", "the call came back as text, not as a tool call: the server parses no tool calls (vLLM: --enable-auto-tool-choice --tool-call-parser <p>)"), None
            return Check(name, "fail", f"no tool call; the answer: {short(text, 80) or '(nothing)'}"), None
        cities, bad = [], []
        for fn, arguments in calls:
            try:
                args = json.loads(arguments or "")
                if fn != "get_code" or mc.schema_errors(CITY_TOOL["parameters"], args):
                    bad.append(f"{short(str(fn), 30)}({short(str(arguments), 60)})")
                else:
                    cities.append(args["city"])
            except ValueError:
                bad.append(f"arguments not JSON: {short(str(arguments), 60)}")
        data = {"calls": len(calls), "cities": cities}
        if bad:
            return Check(name, "fail", "a malformed call: " + "; ".join(bad[:2]), data), calls
        if sorted(cities) != sorted(want):
            return Check(name, "fail", f"called for {cities}, expected {want}", data), calls
        return Check(name, "pass", f"{len(calls)} call(s): " + ", ".join(f"get_code({c})" for c in cities), data), calls

    def p_tools_forced(self):
        body = {"messages": [{"role": "user", "content": "What is the code for Rome? Use the tool."}], "tools": [{"type": "function", "function": CITY_TOOL}],
                "tool_choice": {"type": "function", "function": {"name": "get_code"}}, "max_tokens": self.small}
        return self.tool_answer("tools-forced", body, ["Rome"])[0]

    def p_tools_auto(self):
        body = {"messages": [{"role": "user", "content": "What is the code for Oslo? Use the get_code tool."}], "tools": [{"type": "function", "function": CITY_TOOL}],
                "tool_choice": "auto", "max_tokens": self.small}
        return self.tool_answer("tools-auto", body, ["Oslo"])[0]

    def p_tools_parallel(self):
        body = {"messages": [{"role": "user", "content": "Get the codes for Paris and Oslo: call get_code once for each city, both in this turn."}],
                "tools": [{"type": "function", "function": CITY_TOOL}], "tool_choice": "auto", "parallel_tool_calls": True, "max_tokens": self.small}
        check, calls = self.tool_answer("tools-parallel", body, ["Oslo", "Paris"])
        if check.status == "fail" and calls is not None and len(calls) == 1:
            check.evidence = "one call per turn, not two: " + check.evidence
        return check

    def p_tools_roundtrip(self):
        self.need("chat")
        code = f"CODE-{nonce(self.rng)}"
        call = {"id": "call_1", "type": "function", "function": {"name": "get_code", "arguments": json.dumps({"city": "Paris"})}}
        body = {"messages": [
            {"role": "user", "content": "What is the code for Paris? Use the tool, then tell me the code."},
            {"role": "assistant", "content": None, "tool_calls": [call]},
            {"role": "tool", "tool_call_id": "call_1", "content": code},
        ], "tools": [{"type": "function", "function": CITY_TOOL}], "max_tokens": self.small}
        try:
            result = self.chat(body)
        except G.GateError as error:
            return Check("tools-roundtrip", "fail", f"{error.kind}: {error}")
        text, calls = mc.answer_of("chat/completions", result.data)
        if code in text:
            return Check("tools-roundtrip", "pass", f"the tool's result came back in the answer: {short(text, 60)}")
        return self.cut("tools-roundtrip", result) or Check("tools-roundtrip", "fail", f"the answer doesn't give the tool's result {code}: {short(text, 80) or ('another call' if calls else '(nothing)')}")

    def p_responses_tools(self):
        self.need("responses")
        tool = {"type": "function", **CITY_TOOL}
        body = {"input": "What is the code for Rome? Use the tool.", "tools": [tool], "tool_choice": {"type": "function", "name": "get_code"}, "max_output_tokens": self.small}
        try:
            result = self.gate.call("responses", self.body(body), self.job)
        except G.GateError as error:
            return Check("responses-tools", "fail", f"{error.kind}: {error}")
        text, calls = mc.answer_of("responses", result.data)
        for fn, arguments in calls:
            try:
                if fn == "get_code" and json.loads(arguments or "").get("city") == "Rome":
                    return Check("responses-tools", "pass", "a function_call item get_code(Rome) (what Codex needs)")
            except (ValueError, AttributeError):
                return Check("responses-tools", "fail", f"arguments not JSON: {short(str(arguments), 60)}")
        return self.cut("responses-tools", result, "responses") or Check("responses-tools", "fail", f"no function call; the answer: {short(text, 80) or '(nothing)'}")

    # structured output
    def p_json_schema(self):
        self.need("chat")
        word, count = nonce(self.rng), rng_for(self.args.seed, "json").randint(2, 99)
        schema = {"type": "object", "properties": {"word": {"type": "string"}, "count": {"type": "integer"}}, "required": ["word", "count"], "additionalProperties": False}
        body = {"messages": [{"role": "user", "content": f'Return a JSON object with "word" set to "{word}" and "count" set to {count}.'}], "max_tokens": self.small,
                "response_format": {"type": "json_schema", "json_schema": {"name": "probe", "schema": schema, "strict": True}}}
        return self.json_check("json-schema", body, schema, {"word": word, "count": count}, bare=True)

    def p_json_object(self):
        self.need("chat")
        word = nonce(self.rng)
        body = {"messages": [{"role": "user", "content": f'Return a JSON object with "word" set to "{word}". JSON only.'}], "max_tokens": self.small, "response_format": {"type": "json_object"}}
        return self.json_check("json-object", body, {"type": "object", "required": ["word"]}, {"word": word}, bare=False)

    def json_check(self, name, body, schema, want, bare):
        try:
            result = self.chat(body)
        except G.GateError as error:
            return Check(name, "fail", f"{error.kind}: {error}")
        text, _ = mc.answer_of("chat/completions", result.data)
        try:
            value = json.loads(text) if bare else mc.json_in(text)
        except ValueError:
            return self.cut(name, result) or Check(name, "fail", f"not {'bare ' if bare else ''}JSON: {short(text, 80)}")
        errors = mc.schema_errors(schema, value)
        if errors:
            return Check(name, "fail", "JSON, but off its schema: " + "; ".join(errors[:3]))
        wrong = [k for k, v in want.items() if value.get(k) != v]
        if wrong:
            return Check(name, "fail", f"JSON in shape, wrong values for {', '.join(wrong)}")
        return Check(name, "pass", f"valid JSON with the values asked: {short(text, 60)}")

    # vision
    def vision(self):
        for name, question, pictures, expected, check in vision_cases(rng_for(self.args.seed, "vision")):
            if not self.wanted(name):
                continue
            yield name, self.one_picture(name, question, pictures, expected, check)

    def one_picture(self, name, question, pictures, expected, check):
        if not self.model:
            return Check(name, "unknown", "no model to ask")
        _, body = mc.request_body("chat", None, question, [("image/png", p) for p in pictures], self.small)
        try:
            result = self.chat(body)
        except G.GateError as error:
            return Check(name, "fail", f"{error.kind}: {error}")
        text, _ = mc.answer_of("chat/completions", result.data)
        data = {"expected": expected, "tokens_in": result.tokens_in}
        if check(text):
            return Check(name, "pass", f"expected {expected}, got {short(text, 60)}", data)
        return self.cut(name, result) or Check(name, "fail", f"expected {expected}, got {short(text, 60) or '(nothing)'}", data)

    # context
    def p_context_declared(self):
        declared = self.seen.get("declared")
        if declared:
            self.seen["context"] = declared
            return Check("context-declared", "pass", f"{declared} tokens (max_model_len in /v1/models)", {"tokens": declared, "source": "models"})
        if self.seen.get("context_error"):
            tokens = self.seen["context"] = self.seen["context_error"]
            return Check("context-declared", "pass", f"{tokens} tokens (the server's own error for an answer too long)", {"tokens": tokens, "source": "error"})
        self.need("chat")
        try:
            result = self.gate.call("chat/completions", self.body({"messages": [{"role": "user", "content": "Reply with exactly: OK"}], "max_tokens": 100_000_000}), self.job)
        except G.GateError as error:
            m = re.search(r"maximum context length is ([0-9]+)", str(error))
            if m:
                self.seen["context"] = int(m.group(1))
                self.know_context(int(m.group(1)))
                return Check("context-declared", "pass", f"{m.group(1)} tokens (the server's own error for an answer too long)", {"tokens": int(m.group(1)), "source": "error"})
            return Check("context-declared", "unknown", f"the server didn't say: {error.kind}: {short(str(error), 120)}")
        return Check("context-declared", "unknown", f"an answer of {result.tokens_out} tokens; the server named no limit")

    def p_context_recall(self):
        self.need("chat")
        bound = self.args.context_max
        declared = self.seen.get("context")
        room = self.small
        if declared:
            room = min(self.small, declared // 4)  # the answer's room, out of the context
            bound = min(bound, declared - room - 256)
        steps = [n for n in (4096, 8192, 16384, 32768, 65536, 131072) if n < bound] + [bound]
        steps = sorted(set(s for s in steps if s >= 1024))
        rng = rng_for(self.args.seed, "context")
        passed, failed, counted, truncated = 0, None, {}, False
        for target in steps:
            first, last = f"MARK-{nonce(rng)}", f"MARK-{nonce(rng)}"
            text = filler(first, last, target)
            question = "What are the two markers (MARK- and 8 hex digits) in this text, the first and the last? Reply with both, separated by a space, nothing else."
            try:
                result = self.chat({"messages": [{"role": "user", "content": text + "\n\n" + question}], "max_tokens": room})
            except G.GateError as error:
                failed = (target, f"{error.kind}: {short(str(error), 100)}")
                break
            answer, _ = mc.answer_of("chat/completions", result.data)
            counted[target] = result.tokens_in
            if first in answer and last in answer:
                passed = result.tokens_in
            elif mc.truncated("chat/completions", result):
                failed = (target, f"truncated by the cap ({result.cap} tokens, {result.tokens_out} used) before the answer")
                truncated = True
                break
            else:
                failed = (target, f"the markers not both given back: {short(answer, 60)}")
                break
        data = {"bound": bound, "steps": steps, "recalled_at": passed, "prompt_tokens": counted}
        if truncated:
            return Check("context-recall", "truncated", f"both markers recalled up to {passed} tokens; at about {failed[0]}: {failed[1]}: not a wrong answer", {**data, "truncated": True})
        if failed and (not declared or failed[0] < declared - 2048):
            return Check("context-recall", "fail", f"both markers recalled up to {passed} tokens; at about {failed[0]}: {failed[1]}", data)
        if failed:
            return Check("context-recall", "pass", f"recalled up to {passed} tokens; the next step was at the declared limit ({failed[1]})", data)
        note = f" (bounded by --context-max {self.args.context_max})" if not declared or declared > self.args.context_max else ""
        return Check("context-recall", "pass", f"both markers recalled at {passed} tokens{note}", data)

    # speed
    def throughput_once(self, upto=300):
        result = self.chat({"messages": [{"role": "user", "content": f"Count from 1 to {upto}, the numbers separated by spaces, nothing else."}], "max_tokens": max(upto * 4, self.small)})
        first = result.first_token if result.first_token is not None else result.first_byte
        gen = max(0.001, result.seconds - first)
        return result, first, result.tokens_out / gen

    def p_throughput(self):
        self.need("chat")
        try:
            result, first, rate = self.throughput_once()
        except G.GateError as error:
            return Check("throughput", "fail", f"{error.kind}: {error}")
        data = {"tokens_per_second": round(rate, 1), "first_token": round(first, 3), "tokens_out": result.tokens_out, "estimated": result.estimated}
        if result.tokens_out < 50:
            return Check("throughput", "unknown", f"only {result.tokens_out} tokens: too few to measure", data)
        return Check("throughput", "pass", f"{rate:.1f} tokens/s for {result.tokens_out} tokens{' (estimated)' if result.estimated else ''}; first token after {first:.2f} s", data)

    def p_parallel(self):
        self.need("chat")
        n = self.args.parallel
        out, errors = [], []

        def one():
            try:
                out.append(self.throughput_once())
            except G.GateError as error:
                errors.append(error)

        started = time.monotonic()
        threads = [threading.Thread(target=one) for _ in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        wall = time.monotonic() - started
        if errors:
            return Check("parallel", "fail", f"{len(errors)} of {n} failed: {errors[0].kind}: {short(str(errors[0]), 80)}")
        total = sum(r.tokens_out for r, _, _ in out)
        return Check("parallel", "pass", f"{n} at once: {total / wall:.1f} tokens/s in all, {min(x for _, _, x in out):.1f} to {max(x for _, _, x in out):.1f} each",
                     {"requests": n, "tokens_per_second": round(total / wall, 1)})

    def p_long_stream(self):
        self.need("streaming")
        seconds = self.args.long_seconds
        try:
            result = self.chat({"messages": [{"role": "user", "content": "Count from 1 to 5000, the numbers separated by spaces, nothing else."}], "max_tokens": 30000})
        except G.GateError as error:
            return Check("long-stream", "fail", f"{error.kind}: {error}")
        data = {"seconds": round(result.seconds, 1), "tokens_out": result.tokens_out}
        if result.seconds < min(100, seconds):
            return Check("long-stream", "unknown", f"done in {result.seconds:.0f} s: too fast to show the 100 s cut doesn't apply", data)
        return Check("long-stream", "pass", f"a stream of {result.seconds:.0f} s came through whole ({result.tokens_out} tokens): the proxy's 100 s cut spares a stream", data)

    # the run
    def wanted(self, name):
        only = split(self.args.only)
        skip = split(self.args.skip)
        if name == "parallel" and self.args.parallel <= 1 and name not in only:
            return False
        if name == "long-stream" and not self.args.long and name not in only:
            return False
        if only and name not in only and GROUP_OF.get(name) not in only:
            return False
        return name not in skip and GROUP_OF.get(name) not in skip

    def run(self):
        for name in ORDER:
            if name.startswith("vision-"):
                if name == "vision-code":
                    for vname, check in self.vision():
                        self.results[vname] = check
                continue
            if not self.wanted(name):
                continue
            if name not in ("reachable", "open-pod", "auth") and "reachable" in self.results and self.results["reachable"].status != "pass":
                self.results[name] = Check(name, "unknown", "the pod didn't answer")
                continue
            try:
                self.results[name] = getattr(self, "p_" + name.replace("-", "_"))()
            except Unknown as why:
                self.results[name] = Check(name, "unknown", str(why))
            except G.GateError as error:
                self.results[name] = Check(name, "fail", f"{error.kind}: {error}")
                if error.kind == "budget":
                    break
        return [self.results[n] for n in ORDER if n in self.results]


def split(text):
    return [t.strip() for t in (text or "").split(",") if t.strip()]


def filler(first, last, tokens):
    """About TOKENS tokens of plain sentences, FIRST at the start and LAST at the end."""
    nouns = ["harbour", "lantern", "meadow", "engine", "library", "orchard", "bridge", "kettle", "window", "garden"]
    verbs = ["passed", "watched", "repaired", "painted", "measured", "carried", "followed", "described"]
    lines = [f"The first marker is {first}."]
    size, i = 0, 0
    while size < tokens * 4:
        line = f"Line {i}: the {nouns[i % 10]} {verbs[i % 8]} the {nouns[(i * 7 + 3) % 10]} near the {nouns[(i * 3 + 1) % 10]}."
        lines.append(line)
        size += len(line) + 1
        i += 1
    lines.append(f"The last marker is {last}.")
    return "\n".join(lines)


def recommendations(results):
    r = {c.name: c for c in results}
    out = []

    def failed(name):
        return name in r and r[name].status == "fail"

    if failed("open-pod"):
        out.append("The pod answers without a key: restart its server with an API key (vLLM --api-key) and send nothing until then.")
    if "models" in r and "set model" in r["models"].evidence:
        out.append(r["models"].evidence.split("; ", 1)[-1])
    if failed("responses"):
        out.append("No Responses API: Codex can't drive Muse (step 2's option A); try opencode (chat-completions) instead.")
    if any(failed(n) for n in ("tools-forced", "tools-auto", "tools-parallel")):
        out.append("Tool calling is missing or broken: vLLM needs --enable-auto-tool-choice --tool-call-parser <the model's parser>; without it, only text tasks.")
    cut = [c.name for c in results if c.status == "truncated"]
    if cut:
        out.append(f"{len(cut)} probe(s) cut by the answer's cap before Muse finished ({', '.join(cut)}): it reasons first; raise [limits] min_output_tokens in config.toml.")
    if failed("usage"):
        out.append("No usage in the stream: the budgets count estimated tokens.")
    if failed("streaming"):
        out.append("The pod doesn't stream: answers past 100 s will be cut by RunPod's proxy.")
    if any(failed(n) for n in GROUPS["vision"]):
        missed = [n for n in GROUPS["vision"] if failed(n)]
        out.append(f"Vision: {len(missed)} of the vision probes failed ({', '.join(missed)}): keep screenshots with Claude.")
    return out


def run(args):
    cfg = G.load_config()
    gate = G.Gate(cfg)
    probe = Probe(args, gate, cfg)
    started = G.now_utc()
    results = probe.run()
    counts = {s: sum(1 for c in results if c.status == s) for s in ("pass", "fail", "unknown", "truncated")}
    report = {
        "tool": "muse probe", "version": 1, "time": started, "model": probe.model, "wire_api": cfg["endpoint"]["wire_api"],
        "seed": args.seed, "results": [c.json() for c in results], "summary": counts, "recommendations": recommendations(results),
    }
    folder = G.state_dir()
    cb.ensure_dir(folder, 0o700)
    path = os.path.join(folder, f"probe-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}.json")
    cb.write_private(path, json.dumps(report, indent=2).encode())
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print_report(report, path)
    error = probe.seen.get("reach_error")
    if error is not None:
        return error.exit_code  # the pod down (69), the key refused (77), ...
    return 0


def print_report(report, path):
    print(f"muse probe, {report['time']}, model {report['model'] or '(none)'}")
    if any(c["data"].get("warning") == "open pod" for c in report["results"]):
        print("")
        print("!" * 72)
        print("!! THE POD ANSWERS WITHOUT A KEY. Anyone who finds its address can use it.")
        print("!! Restart its server with an API key before sending anything.")
        print("!" * 72)
    print("")
    width = max([len(c["name"]) for c in report["results"]] + [4])
    for c in report["results"]:
        print(f"{c['status'].upper():8} {c['name'].ljust(width)}  {c['evidence']}")
    s = report["summary"]
    print("")
    print(f"{s['pass']} passed, {s['fail']} failed, {s['unknown']} unknown" + (f", {s['truncated']} truncated by the cap" if s.get("truncated") else ""))
    for line in report["recommendations"]:
        print(f"- {line}")
    print(f"report: {path}")
