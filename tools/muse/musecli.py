"""muse: talk to Muse, the model the owner hosts on a RunPod pod (README.md).

Step 1: `muse config`, `muse ask`, `muse probe`, `muse qualify`. Every model call
goes through the gate (muse-gate.py), which alone reads the key, checks what
leaves and keeps the budgets. Here Muse gets no tools and no access to this
server: it sees only what a command sends, and answers in text. Step 2, `muse
run` (run.py), gives it hands only inside codex-box's box, the gate its only
way out.
"""

import argparse
import base64
import getpass
import importlib.util
import json
import os
import re
import secrets
import stat
import sys
import tempfile
import time

TOOL = os.path.dirname(os.path.realpath(__file__))
if TOOL not in sys.path:
    sys.path.insert(0, TOOL)


def _load(name, path):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


G = _load("muse_gate", os.path.join(TOOL, "muse-gate.py"))
cb = G.cb
import pngdraw  # noqa: E402

GateError = G.GateError
TEXT_CAP = 256 * 1024


def say(*parts):
    print("muse:", *parts, file=sys.stderr, flush=True)


def stamp():
    return time.strftime("%Y%m%dt%H%M%S", time.gmtime())


def new_job(prefix):
    return f"{prefix}-{stamp()}-{secrets.token_hex(2)}"


# ---------------------------------------------------------------- what may be sent


def deny_reason(path, cfg):
    extra = cfg["privacy"]["deny"]
    return G.denied_components(os.path.abspath(path).split("/"), extra) or G.denied_components(os.path.realpath(path).split("/"), extra)


def open_checked(path, real, cap, what):
    """Open REAL (no link at its end), check it is the file the path resolved to, read at most CAP."""
    try:
        fd = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise GateError("usage", f"{what} {cb.shown(path, 200)}: {error.strerror}")
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise GateError("refused", f"refused: {what} {cb.shown(path, 200)} is not a plain file")
        if os.path.realpath(f"/proc/self/fd/{f.fileno()}") != real:
            raise GateError("refused", f"refused: {what} {cb.shown(path, 200)} changed while being opened")
        if st.st_size > cap:
            raise GateError("refused", f"refused: {what} {cb.shown(path, 200)} is {st.st_size} bytes, over {cap}")
        return f.read(cap + 1)


def in_projects_folder(real):
    """Whether a real path is in a projects folder: the projects root, or genie-local's projects/."""
    return any(real.startswith(os.path.realpath(top) + "/") for top in (G.projects_root(), os.path.join(G.genie_local_root(), "projects")))


def genie_local_file(path, real):
    """The path in genie-local of a file muse ask may send as genie-local's; None if its real
    path is not in the repository genie-local means (G.genie_local_root()); else a refusal.

    Judged by the real path (links resolved): not in the repository's projects folder (each
    project there is its own, allowed by its own name), not in .git, not in another
    repository or a worktree inside it, and tracked as a plain file by the repository's own
    index (`git ls-files`, the path taken literally): an untracked or ignored file is not
    genie-local's."""
    top = os.path.realpath(G.genie_local_root())
    if not real.startswith(top + "/"):
        return None
    shown, rel = cb.shown(path, 200), real[len(top) + 1 :]
    if in_projects_folder(real):
        raise GateError("refused", f"refused: {shown} is in the projects folder: each project there is its own, allowed by its own name, never as {G.GENIE_LOCAL}")
    if ".git" in rel.split("/"):
        raise GateError("refused", f"refused: {shown} is in git's own folder (.git), never sent to Muse")
    folder = os.path.dirname(real)
    while folder.startswith(top + "/"):
        if os.path.lexists(os.path.join(folder, ".git")):
            raise GateError("refused", f"refused: {shown} is in another repository or a worktree inside {G.GENIE_LOCAL} "
                                       f"({cb.shown(folder[len(top) + 1 :], 120)}): only the files {top} itself tracks are {G.GENIE_LOCAL}'s")
        folder = os.path.dirname(folder)
    git_dir = os.path.join(top, ".git")
    if os.path.islink(git_dir) or not os.path.isdir(git_dir):
        raise GateError("refused", f"refused: {top} ({G.GENIE_LOCAL}) is not a plain git checkout")
    with tempfile.TemporaryDirectory(prefix="muse-git-") as home:
        listed = cb.run([cb.GIT, *cb.GIT_SAFE, "--literal-pathspecs", "-C", top, f"--git-dir={git_dir}", f"--work-tree={top}",
                         "ls-files", "--stage", "-z", "--error-unmatch", "--", rel], env=cb.git_env(home), capture_output=True, timeout=60)
    want = os.fsencode(rel)
    for item in listed.stdout.split(b"\0") if listed.returncode == 0 else []:
        meta, _, name = item.partition(b"\t")
        if name == want and meta.split(b" ")[0] in (b"100644", b"100755"):
            return rel
    raise GateError("refused", f"refused: {shown} is not a file {G.GENIE_LOCAL} tracks (git ls-files): untracked and ignored files are not sent")


def genie_local_published(rel, data):
    """Whether DATA, the bytes read to be sent, is the plain file at REL in a branch of
    genie-local's remote origin (the tip of a refs/remotes/origin/* ref, as the caller's last
    fetch left them; nothing is fetched here), byte for byte: tracked is not public, pushed is.
    An uncommitted edit, an unpushed commit, a file only added (git add -N) or another file
    linked over a tracked name is not."""
    top = os.path.realpath(G.genie_local_root())
    with tempfile.TemporaryDirectory(prefix="muse-git-") as home:
        env = cb.git_env(home)
        git = [cb.GIT, *cb.GIT_SAFE, "--literal-pathspecs", "-C", top, f"--git-dir={os.path.join(top, '.git')}", f"--work-tree={top}"]
        blob = cb.run(git + ["hash-object", "--no-filters", "--stdin"], input=data, stdin=None, env=env, capture_output=True, timeout=60)
        refs = cb.run(git + ["for-each-ref", "--format=%(objectname)", "refs/remotes/origin"], env=env, capture_output=True, timeout=60)
        if blob.returncode != 0 or refs.returncode != 0:
            return False
        want, name = blob.stdout.strip(), os.fsencode(rel)
        for tip in sorted(set(refs.stdout.split())):
            listed = cb.run(git + ["ls-tree", "--full-tree", "-z", tip.decode(), "--", rel], env=env, capture_output=True, timeout=60)
            for item in listed.stdout.split(b"\0") if listed.returncode == 0 else []:
                meta, _, path = item.partition(b"\t")
                fields = meta.split(b" ")
                if path == name and len(fields) == 3 and fields[0] in (b"100644", b"100755") and fields[1] == b"blob" and fields[2] == want:
                    return True
    return False


def genie_local_npmrc(path, cfg):
    """Whether PATH, refused by its name, may still go as genie-local's own .npmrc: the file it
    leads to is named .npmrc, nothing else in the path given nor in the real one is closed, and
    .npmrc is not on config.toml's deny list. That it is genie-local's (tracked, not in projects/)
    and its text plain settings (G.npmrc_problem) check_file sees after; else the refusal stands."""
    extra = cfg["privacy"]["deny"]
    real = os.path.realpath(path)
    if G.GENIE_LOCAL not in cfg["privacy"]["projects"] or os.path.basename(real) != ".npmrc":
        return False
    for whole in (os.path.abspath(path), real):
        parts = whole.split("/")
        if G.denied_components(parts[:-1] if parts[-1] == ".npmrc" else parts, extra):
            return False
    return not G.denied_components([".npmrc"], extra, builtin=False)


def check_file(path, cfg):
    """(project, path in it, text) of a file muse ask may send, or a refusal."""
    reason = deny_reason(path, cfg)
    npmrc = bool(reason) and genie_local_npmrc(path, cfg)
    if reason and not npmrc:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is {reason}, never sent to Muse")
    real = os.path.realpath(path)
    lexical = os.path.abspath(path)
    root = os.path.realpath(G.projects_root())
    allowed = cfg["privacy"]["projects"]
    project = rel = None
    for name in allowed:
        if name == G.GENIE_LOCAL:
            continue  # the repository itself (below), never a folder of that name in the projects root
        top = os.path.join(root, name)
        if real.startswith(top + "/"):
            project, rel = name, os.path.relpath(real, top)
            break
    if project is None and G.GENIE_LOCAL in allowed:
        rel = genie_local_file(path, real)
        project = G.GENIE_LOCAL if rel is not None else None
    if project is None:
        for name in allowed:
            if name != G.GENIE_LOCAL and (lexical.startswith(os.path.join(root, name) + "/") or lexical.startswith(os.path.join(G.projects_root(), name) + "/")):
                raise GateError("refused", f"refused: {cb.shown(path, 200)} is a link that leads out of {name}")
        genie_tops = (G.genie_local_root(), os.path.realpath(G.genie_local_root()))
        projects_tops = (G.projects_root(), root, os.path.join(G.genie_local_root(), "projects"))
        if G.GENIE_LOCAL in allowed and any(lexical.startswith(t + "/") for t in genie_tops) and not any(lexical.startswith(t + "/") for t in projects_tops):
            raise GateError("refused", f"refused: {cb.shown(path, 200)} is a link that leads out of {G.GENIE_LOCAL}")
        listed = ", ".join(allowed) or "none yet"
        genie = os.path.realpath(G.genie_local_root())
        hint = f"; {G.GENIE_LOCAL}, the repository at {genie}, is not one" if real.startswith(genie + "/") and not in_projects_folder(real) else ""
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is not in a project allowed for Muse (config.toml [privacy] projects: {listed}){hint}")
    if npmrc and project != G.GENIE_LOCAL:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is {reason}, never sent to Muse")
    data = open_checked(path, real, cfg["limits"]["max_file_bytes"], "--file")
    if project == G.GENIE_LOCAL and not genie_local_published(rel, data):
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is not as a branch of {G.GENIE_LOCAL}'s origin has it (refs/remotes/origin, at {cb.shown(rel, 200)}): "
                                   f"only what is pushed to that public repository goes as {G.GENIE_LOCAL}'s; push it first (an uncommitted edit, "
                                   f"an unpushed commit or a file only added is not public)")
    if b"\0" in data:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is not text")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is not UTF-8 text")
    if npmrc:
        problem = G.npmrc_problem(text, cfg["privacy"]["deny"])
        if problem:
            raise GateError("refused", f"refused: {cb.shown(path, 200)} is {reason}, never sent to Muse "
                                       f"({G.GENIE_LOCAL}'s own .npmrc goes only as plain settings; this one has {problem})")
    return project, rel, text


def projects_folder_refusal(path, real, cfg, what):
    """A file from the projects root is taken only out of a project allowed for Muse; the
    folder genie-local there never is one (the name means the repository)."""
    root = os.path.realpath(G.projects_root())
    if real.startswith(root + "/"):
        project = real[len(root) + 1 :].split("/", 1)[0]
        if project == G.GENIE_LOCAL:
            return GateError("refused", f"refused: {what}{cb.shown(path, 200)} is in {os.path.join(root, project)}, which muse never opens "
                                        f"({G.GENIE_LOCAL} means the repository at {G.genie_local_root()})")
        if project not in cfg["privacy"]["projects"]:
            return GateError("refused", f"refused: {what}{cb.shown(path, 200)} is in {cb.shown(project, 40)}, a project not allowed for Muse")
    return None


def check_image(path, cfg):
    """(mime, bytes) of a picture muse ask may send, or a refusal."""
    reason = deny_reason(path, cfg)
    if reason:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is {reason}, never sent to Muse")
    real = os.path.realpath(path)
    refusal = projects_folder_refusal(path, real, cfg, "")
    if refusal:
        raise refusal
    limits = cfg["limits"]
    data = open_checked(path, real, limits["max_image_bytes"], "--image")
    size = pngdraw.image_size(data)
    if not size:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is not a PNG or a JPEG")
    kind, width, height = size
    if max(width, height) > limits["max_image_side"]:
        raise GateError("refused", f"refused: {cb.shown(path, 200)} is {width}x{height}: downscale it to {limits['max_image_side']} px on its long side first")
    return f"image/{kind}", data


def read_text_file(path, cfg, what):
    """A prompt, system prompt or schema: from anywhere but a closed path, and from the projects
    folder only out of a project allowed for Muse (as a picture)."""
    reason = deny_reason(path, cfg)
    if reason:
        raise GateError("refused", f"refused: {what} {cb.shown(path, 200)} is {reason}, never sent to Muse")
    real = os.path.realpath(path)
    refusal = projects_folder_refusal(path, real, cfg, what + " ")
    if refusal:
        raise refusal
    data = open_checked(path, real, TEXT_CAP, what)
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise GateError("usage", f"{what} {cb.shown(path, 200)}: not UTF-8 text")


# ---------------------------------------------------------------- requests and answers


def data_url(mime, data):
    return f"data:{mime};base64," + base64.b64encode(data).decode()


def request_body(wire, system, text, images=(), max_tokens=None, schema=None):
    """A chat-completions or Responses request for one question (and its pictures)."""
    if wire == "responses":
        content = [{"type": "input_text", "text": text}] + [{"type": "input_image", "image_url": data_url(m, d)} for m, d in images]
        body = {"input": [{"role": "user", "content": content}]}
        if system:
            body["instructions"] = system
        if max_tokens:
            body["max_output_tokens"] = max_tokens
        if schema is not None:
            body["text"] = {"format": {"type": "json_schema", "name": "answer", "schema": schema, "strict": True}}
        return "responses", body
    if images:
        content = [{"type": "text", "text": text}] + [{"type": "image_url", "image_url": {"url": data_url(m, d)}} for m, d in images]
    else:
        content = text
    messages = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": content}]
    body = {"messages": messages}
    if max_tokens:
        body["max_tokens"] = max_tokens
    if schema is not None:
        body["response_format"] = {"type": "json_schema", "json_schema": {"name": "answer", "schema": schema, "strict": True}}
    return "chat/completions", body


def answer_of(endpoint, data):
    """(text, tool calls as (name, arguments)) from an answer of either API."""
    calls, texts = [], []
    if not isinstance(data, dict):
        return "", calls
    if endpoint == "responses":
        for item in data.get("output") or []:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "message":
                for part in item.get("content") or []:
                    if isinstance(part, dict) and part.get("type") == "output_text":
                        texts.append(part.get("text") or "")
            elif item.get("type") == "function_call":
                calls.append((item.get("name"), item.get("arguments")))
        return "".join(texts), calls
    choices = data.get("choices") or [{}]
    message = (choices[0] or {}).get("message") or {}
    for call in message.get("tool_calls") or []:
        fn = (call or {}).get("function") or {}
        calls.append((fn.get("name"), fn.get("arguments")))
    return message.get("content") or "", calls


def finish_of(endpoint, data):
    """Why an answer ended: "stop", "length" (its cap), "tool_calls", ... or None if it doesn't say."""
    if not isinstance(data, dict):
        return None
    if endpoint == "responses":
        if data.get("status") == "incomplete":
            reason = (data.get("incomplete_details") or {}).get("reason")
            return "length" if reason in (None, "max_output_tokens", "max_tokens", "length") else reason
        return "stop" if data.get("status") == "completed" else data.get("status")
    choices = data.get("choices") or [{}]
    return (choices[0] or {}).get("finish_reason")


def truncated(endpoint, result):
    """Whether an answer was cut by its cap (the model was still reasoning or writing), not
    finished: the server's own finish reason, or every token of the cap used."""
    if finish_of(endpoint, result.data) == "length":
        return True
    cap = getattr(result, "cap", None)
    return bool(cap) and not result.estimated and result.tokens_out >= cap


def json_in(text):
    """The JSON value an answer holds (bare, or in a ``` fence), or raises ValueError."""
    text = text.strip()
    m = re.search(r"```(?:json)?\s*\n(.*?)\n\s*```", text, re.S)
    if m:
        text = m.group(1)
    return json.loads(text)


def schema_errors(schema, value, where="$"):
    """What VALUE breaks in a JSON schema (the subset muse uses: type, enum, const,
    properties, required, additionalProperties, items, minItems, maxItems, pattern,
    minimum, maximum); an empty list when it follows it."""
    errors = []
    if not isinstance(schema, dict):
        return errors
    kinds = schema.get("type")
    if kinds is not None:
        kinds = kinds if isinstance(kinds, list) else [kinds]
        checks = {
            "object": lambda v: isinstance(v, dict), "array": lambda v: isinstance(v, list), "string": lambda v: isinstance(v, str),
            "integer": lambda v: isinstance(v, int) and not isinstance(v, bool), "boolean": lambda v: isinstance(v, bool),
            "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool), "null": lambda v: v is None,
        }
        if not any(checks.get(k, lambda v: False)(value) for k in kinds):
            return [f"{where}: not {'/'.join(kinds)}"]
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{where}: not one of the allowed values")
    if "const" in schema and value != schema["const"]:
        errors.append(f"{where}: not the required value")
    if isinstance(value, dict):
        props = schema.get("properties") or {}
        for name in schema.get("required") or []:
            if name not in value:
                errors.append(f"{where}.{name}: missing")
        for name, item in value.items():
            if name in props:
                errors += schema_errors(props[name], item, f"{where}.{name}")
            elif schema.get("additionalProperties") is False:
                errors.append(f"{where}.{cb.shown(name, 40)}: not allowed")
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{where}: fewer than {schema['minItems']} items")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{where}: more than {schema['maxItems']} items")
        for i, item in enumerate(value):
            errors += schema_errors(schema.get("items") or {}, item, f"{where}[{i}]")
    if isinstance(value, str) and "pattern" in schema and not re.search(schema["pattern"], value):
        errors.append(f"{where}: doesn't match its pattern")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{where}: below {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{where}: above {schema['maximum']}")
    return errors


def usage_line(result, job):
    how = "estimated" if result.estimated else "counted"
    first = f", first token {result.first_token:.1f} s" if result.first_token is not None else ""
    return f"{result.tokens_in} in, {result.tokens_out} out ({how}){first}, {result.seconds:.1f} s, job {job}"


# ---------------------------------------------------------------- commands


def cmd_ask(args):
    cfg = G.load_config()
    wire = args.wire or cfg["endpoint"]["wire_api"]
    if (args.prompt is None) == (args.prompt_file is None):
        raise GateError("usage", "the prompt: as an argument (\"-\": from stdin) or --prompt-file FILE, one of them")
    if args.prompt_file is not None:
        prompt = read_text_file(args.prompt_file, cfg, "--prompt-file")
    else:
        prompt = sys.stdin.read(TEXT_CAP + 1) if args.prompt == "-" else args.prompt
    if not prompt or not prompt.strip() or len(prompt) > TEXT_CAP:
        raise GateError("usage", "the prompt: some text, up to 256 KB (\"-\" reads it from stdin, --prompt-file from a file)")
    if len(args.image) > cfg["limits"]["max_images"]:
        raise GateError("refused", f"refused: at most {cfg['limits']['max_images']} pictures")
    system = read_text_file(args.system, cfg, "--system") if args.system else None
    schema = None
    if args.json_schema:
        try:
            schema = json.loads(read_text_file(args.json_schema, cfg, "--json-schema"))
        except ValueError:
            raise GateError("usage", "--json-schema: not JSON")
        if not isinstance(schema, dict):
            raise GateError("usage", "--json-schema: a JSON schema is an object")
    blocks, projects = [], set()
    for path in args.file:
        project, rel, text = check_file(path, cfg)
        projects.add(project)
        blocks.append(f'<file project="{project}" path="{rel}">\n{text}\n</file>')
    images = [check_image(path, cfg) for path in args.image]
    text = prompt if not blocks else prompt.rstrip() + "\n\n" + "\n\n".join(blocks)
    if args.max_tokens is not None and not 1 <= args.max_tokens <= 1_000_000:
        raise GateError("usage", "--max-tokens: 1 to 1000000")
    # genie-local's files alone: the gate scans the request for secrets only, the names and
    # paths their text mentions not counting (README); the caller's own words (prompt, system
    # prompt, schema) are scanned whole here first. With any other project's file, all of it whole.
    genie_only = projects == {G.GENIE_LOCAL}
    if genie_only:
        deny = cfg["privacy"]["deny"]
        found = G.scan_text(prompt, "the prompt", None, deny)
        if system:
            G.scan_text(system, "the system prompt", None, deny, found)
        if schema is not None:
            found += G.scan_body({"schema": schema}, None, deny)
        if found:
            raise GateError("refused", G.refusal(found))
    job = args.job or new_job("ask")
    endpoint, body = request_body(wire, system, text, images, args.max_tokens, schema)
    gate = G.Gate(cfg, mentions=not genie_only)
    result = gate.call(endpoint, body, job)
    answer, calls = answer_of(endpoint, result.data)
    if schema is not None:
        try:
            json_in(answer)
        except ValueError:
            sys.stdout.write(answer + ("" if answer.endswith("\n") else "\n"))
            say(usage_line(result, job))
            raise GateError("failed", "the answer is not the JSON asked for")
    if calls and not answer:
        answer = "\n".join(f"(a tool call: {cb.shown(str(n), 60)} {cb.shown(str(a), 300)})" for n, a in calls)
    sys.stdout.write(answer + ("" if answer.endswith("\n") else "\n"))
    sys.stdout.flush()
    say(usage_line(result, job))
    if truncated(endpoint, result):
        say(f"the answer was cut by its cap ({result.cap} tokens): the model had not finished (--max-tokens, or [limits] in config.toml)")
        return 1
    return 0


def cmd_config(args):
    if args.action == "init":
        path = G.write_template(force=args.force)
        say(f"wrote {path} (mode 600), without a key")
        say(f"next: the pod's address and model in it, then the key: muse config key  (it goes to {G.key_path()}, mode 600)")
        return 0
    if args.action == "key":
        if sys.stdin.isatty():
            text = getpass.getpass("Muse's key (not shown): ")
        else:
            text = sys.stdin.read(4097)
        path = G.store_key(text)
        status = G.key_status()
        say(f"key: set (mode {status['mode']}) in {path}")
        return 0
    if args.action == "projects":
        return show_projects(args.json)
    return show_config(args.json)


def show_projects(as_json):
    """The projects Muse may be given and whether muse can call at all, nothing else (never the
    pod's address, the model or the key's file): what the admin's Chief of Staff page reads
    before it asks Muse anything of a thread (admin/src/lib/chief/doing-muse.ts)."""
    try:
        cfg = G.load_config()
    except GateError:
        cfg = None
    projects = [n for n in cfg["privacy"]["projects"] if n not in G.CLOSED_PROJECTS] if cfg else []
    ready = bool(cfg) and bool(cfg["endpoint"]["base_url"]) and bool(cfg["endpoint"]["model"]) and bool(G.key_status()["ok"])
    if as_json:
        print(json.dumps({"projects": projects, "ready": ready}))
    else:
        print("projects allowed: " + (", ".join(projects) or "none"))
        print("ready: " + ("yes" if ready else "no (muse config show says why)"))
    return 0 if cfg else G.EXIT["config"]


def show_config(as_json):
    try:
        cfg = G.load_config()
        problem = None
    except GateError as error:
        cfg, problem = None, str(error)
    key = G.key_status()
    root = G.projects_root()
    state = G.state_dir()
    genie = G.genie_local_root()
    lookalike = os.path.join(root, G.GENIE_LOCAL)
    report = {
        "settings": G.config_path(),
        "settings_problem": problem,
        "key": {"file": key["path"], "set": key["set"], "mode": key["mode"], "usable": key["ok"], "problem": key["problem"] if key["set"] else None},
        "closed_in_code": {
            "projects": list(G.CLOSED_PROJECTS),
            "files": [".env*", "client_secret*", "*.pem", "*.key", "id_*", ".npmrc", ".netrc", ".pgpass", "auth.json", "credentials*", "*.p12", "*.pfx", "*.keystore", "*.jks"],
            "folders": ["/".join(f) for f, _ in G.DENY_FOLDERS],
        },
        "genie_local": {
            "path": genie,
            "found": os.path.isdir(os.path.join(genie, ".git")) and not os.path.islink(os.path.join(genie, ".git")),
            "allowed": bool(cfg) and G.GENIE_LOCAL in cfg["privacy"]["projects"],
            "means": "the files this repository tracks, outside projects/ and .git, as a branch of origin has them (muse ask --file); a commit pushed to origin (muse run)",
            "never_opened": lookalike if os.path.lexists(lookalike) else None,
        },
        "state": state,
    }
    if cfg:
        e, t, lim, b = cfg["endpoint"], cfg["timeouts"], cfg["limits"], cfg["budget"]
        report.update({
            "base_url": e["base_url"] or None, "model": e["model"] or None, "wire_api": e["wire_api"],
            "timeouts": t, "limits": lim, "budget": b,
            "projects": [{"name": n, "path": genie, "found": report["genie_local"]["found"]} if n == G.GENIE_LOCAL else
                         {"name": n, "path": os.path.join(root, n), "found": os.path.isdir(os.path.join(root, n))} for n in cfg["privacy"]["projects"]],
            "deny": cfg["privacy"]["deny"],
        })
        try:
            _, spent_day = G.Ledger(cfg).spent("-")
            report["today"] = {"tokens_in": spent_day.get("tokens_in", 0), "tokens_out": spent_day.get("tokens_out", 0), "calls": spent_day.get("calls", 0)}
        except Exception:
            report["today"] = None
    probes = sorted(n for n in os.listdir(state) if n.startswith("probe-") and n.endswith(".json")) if os.path.isdir(state) else []
    report["last_probe"] = os.path.join(state, probes[-1]) if probes else None
    if as_json:
        print(json.dumps(report, indent=2))
        return 0 if cfg else G.EXIT["config"]
    print(f"settings: {report['settings']}" + (f"  ({problem})" if problem else ""))
    if cfg:
        print(f"  base_url: {report['base_url'] or 'not set'}")
        print(f"  model: {report['model'] or 'not set (muse probe lists what the pod serves)'}")
        print(f"  wire_api: {report['wire_api']}")
        print(f"  timeouts: connect {t['connect']} s, first byte {t['first_byte']} s, idle {t['idle']} s, request {t['request']} s, health {t['health']} s, retries after {t['retry_waits']} s")
        print(f"  limits: requests up to {lim['max_request_bytes']} bytes, answers up to {lim['max_response_bytes']} bytes, {lim['max_output_tokens']} tokens unless asked;"
              f" {lim['max_images']} pictures of {lim['max_image_bytes']} bytes and {lim['max_image_side']} px; files of {lim['max_file_bytes']} bytes")
        today = report.get("today") or {}
        print(f"  budget: {b['job_tokens']} tokens and {b['job_seconds']} s a job; {b['day_tokens']} tokens a day (today: {today.get('tokens_in', 0) + today.get('tokens_out', 0)} in {today.get('calls', 0)} calls)")
    if key["set"]:
        print(f"key: set (mode {key['mode']})" + ("" if key["ok"] else f", REFUSED until fixed: {key['problem']}"))
    else:
        print("key: not set (muse config key)")
    print(f"  file: {key['path']}")
    if cfg:
        projects = report["projects"]
        print("projects allowed: " + (", ".join(f"{p['name']}{'' if p['found'] else ' (no such folder)'}" for p in projects) or "none yet"))
        print("deny (config.toml): " + (", ".join(report["deny"]) or "none"))
    gl = report["genie_local"]
    print(f"{G.GENIE_LOCAL}: the repository at {genie}" + ("" if gl["found"] else " (not a plain git checkout: refused)")
          + (", allowed" if gl["allowed"] else ", not allowed (not in [privacy] projects)" if cfg else "")
          + ": its tracked files outside projects/ and .git, as origin has them; muse run: a commit pushed to origin, its tracked files only")
    if gl["never_opened"]:
        print(f"  {gl['never_opened']} is another folder: muse never opens it, under any name")
    closed = report["closed_in_code"]
    print(f"closed in code: projects {', '.join(closed['projects'])}; files {', '.join(closed['files'])}; folders {', '.join(closed['folders'])}")
    print(f"state: {state}" + (f" (last probe: {os.path.basename(report['last_probe'])})" if report["last_probe"] else ""))
    return 0 if cfg else G.EXIT["config"]


def cmd_gate(args):
    return G.serve(args.job, port=args.port, socket_path=args.socket, ready=True)


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser(prog="muse", description="talk to Muse, the owner's model on a RunPod pod (README.md)")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("config", help="the settings and the key (outside every repository)")
    p.add_argument("action", nargs="?", choices=("show", "init", "key", "projects"), default="show")
    p.add_argument("--force", action="store_true", help="init: write the template over the settings")
    p.add_argument("--json", action="store_true")

    p = sub.add_parser("ask", help="one question to Muse; the answer on stdout, usage on stderr")
    p.add_argument("prompt", nargs="?", help='the question ("-": from stdin)')
    p.add_argument("--prompt-file", help="the question from a file (a long prompt: up to 256 KB)")
    p.add_argument("--system", help="a file with the system prompt")
    p.add_argument("--file", action="append", default=[], help="a file of an allowed project, sent with the question (repeatable)")
    p.add_argument("--image", action="append", default=[], help="a PNG or JPEG (repeatable, up to 4)")
    p.add_argument("--max-tokens", type=int)
    p.add_argument("--json-schema", help="a file with a JSON schema the answer must follow")
    p.add_argument("--job", help="the job the call counts against (default: one of its own)")
    p.add_argument("--wire", choices=("chat", "responses"), help="override config.toml's wire_api")

    p = sub.add_parser("probe", help="what the pod serves and what Muse can do, measured")
    p.add_argument("--json", action="store_true", help="the report as JSON on stdout")
    p.add_argument("--only", help="probes to run, by name or group (comma-separated)")
    p.add_argument("--skip", help="probes to leave out, by name or group")
    p.add_argument("--context-max", type=int, default=32768, help="the most tokens the context probe sends (default 32768)")
    p.add_argument("--long", action="store_true", help="also a generation of over 100 s through the proxy")
    p.add_argument("--long-seconds", type=float, default=150, help=argparse.SUPPRESS)
    p.add_argument("--parallel", type=int, default=1, help="also measure tokens/s with N requests at once")
    p.add_argument("--seed", type=int, help="fixed pictures and nonces (tests)")

    p = sub.add_parser("qualify", help="the qualification suite: Muse, the mock, or answers in files")
    p.add_argument("--target", choices=("muse", "mock"), default="muse")
    p.add_argument("--mock-mode", choices=("perfect", "wrong", "hostile"), default="perfect", help=argparse.SUPPRESS)
    p.add_argument("--runs", type=int, default=3)
    p.add_argument("--only", help="task ids (comma-separated)")
    p.add_argument("--export-prompts", metavar="DIR", help="write the prompts for another model (no call is made)")
    p.add_argument("--score-answers", metavar="DIR", help="score answers written into an exported folder")
    p.add_argument("--label", help="the name of what answered (e.g. sonnet), in the results")
    p.add_argument("--json", action="store_true", help="the results as JSON on stdout")

    p = sub.add_parser("gate", help="the gate as a local proxy for one job (muse run starts its own)")
    p.add_argument("--job", required=True)
    where = p.add_mutually_exclusive_group(required=True)
    where.add_argument("--port", type=int)
    where.add_argument("--socket")

    p = sub.add_parser("run", help="Muse with hands: Codex in codex-box's box on a copy of one commit, its only way out the gate")
    p.add_argument("--project", required=True, help="a project of config.toml's [privacy] projects (genie-local: this repository, /opt/project)")
    p.add_argument("--commit", required=True)
    task = p.add_mutually_exclusive_group(required=True)
    task.add_argument("--prompt", help="a text file with the task")
    task.add_argument("--check-commit", action="store_true", help="check the project and commit only, without starting a job")
    p.add_argument("--time", default="40m")
    p.add_argument("--memory", default="8g")
    p.add_argument("--cpus", default="2")
    p.add_argument("--disk", default="2g", help="the work copy's room (a tmpfs, counted in memory)")
    p.add_argument("--agent", choices=("codex", "opencode"), default="codex")
    p.add_argument("--tokens", type=int, help="the job's token budget (default: config.toml's job_tokens)")
    p.add_argument("--effort", choices=("low", "medium", "high"), default="medium", help="the reasoning effort Codex asks for")

    p = sub.add_parser("_reap")
    p.add_argument("--job", required=True)
    p.add_argument("--at", type=int, required=True)

    args = parser.parse_args(argv)
    if os.getuid() == 0:
        say("run muse as the owner's user, not root")
        return 2
    try:
        if args.command == "probe":
            import probe

            return probe.run(args)
        if args.command == "qualify":
            import qualify

            return qualify.run(args)
        if args.command in ("run", "_reap"):
            import run

            return run.cmd_run(args) if args.command == "run" else run.cmd_reap(args)
        return {"config": cmd_config, "ask": cmd_ask, "gate": cmd_gate}[args.command](args)
    except GateError as error:
        say(str(error))
        return error.exit_code
    except KeyboardInterrupt:
        say("stopped")
        return 130
    except BrokenPipeError:
        return 1
