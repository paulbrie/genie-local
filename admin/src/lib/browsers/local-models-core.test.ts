import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  afterTags,
  afterV1,
  bodyError,
  chatError,
  chatRequest,
  chatStream,
  DIALECT_NAME,
  foldPieces,
  fromAppState,
  modelFacts,
  modelsFault,
  modelsWords,
  ollamaModels,
  openaiModels,
  precheck,
  reasoningLabel,
  refusalState,
  secondsLabel,
  stateSig,
  TAGS,
  V1_MODELS,
  type ModelsAnswer,
  type Piece,
} from "./local-models-core";

// /v1/models as Muse's server (muse-inference) answered it through the gateway on 2026-12-20
const MUSE_MODELS = '{"object":"list","data":[{"id":"glimmer_1_5","object":"model","created":1797788367,"owned_by":"executorch","context_length":131072}]}';
const OLLAMA_TAGS = JSON.stringify({
  models: [
    { name: "llama3.2:3b", model: "llama3.2:3b", size: 2019393189, details: { family: "llama", parameter_size: "3.2B", quantization_level: "Q4_K_M" } },
    { name: "nomic-embed-text:latest", size: 274302450, details: {} },
  ],
});
const URL_ = "http://127.0.0.1:8080";

/** A stream read as given, in these pieces, folded. */
const read = (dialect: "ollama" | "openai", parts: string[]) => {
  const s = chatStream(dialect);
  const pieces: Piece[] = [];
  for (const p of parts) pieces.push(...s.push(p));
  pieces.push(...s.end());
  return { pieces, ...foldPieces(pieces) };
};
/** An OpenAI-style chunk as Muse sends it. */
const chunk = (delta: Record<string, unknown>, finish?: string) =>
  `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "glimmer_1_5", choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

describe("the model lists of both dialects", () => {
  it("reads Ollama's /api/tags", () => {
    assert.deepEqual(ollamaModels(JSON.parse(OLLAMA_TAGS)), [
      { id: "llama3.2:3b", size: 2019393189, parameters: "3.2B", family: "llama" },
      { id: "nomic-embed-text:latest", size: 274302450 },
    ]);
    assert.deepEqual(ollamaModels({ models: [] }), []);
    assert.deepEqual(ollamaModels({ models: [{ model: "only-model-field" }, { name: "" }, null, 3] }), [{ id: "only-model-field" }]);
    assert.equal(ollamaModels({ models: Array.from({ length: 80 }, (_, i) => ({ name: `m${i}` })) })!.length, 50);
    for (const bad of [null, "x", [], {}, { models: "x" }, { data: [] }, JSON.parse(MUSE_MODELS)]) assert.equal(ollamaModels(bad), null, JSON.stringify(bad));
  });

  it("reads an OpenAI-style /v1/models, Muse's as it came", () => {
    assert.deepEqual(openaiModels(JSON.parse(MUSE_MODELS)), [{ id: "glimmer_1_5", contextLength: 131072, ownedBy: "executorch" }]);
    // vLLM's max_model_len, a list without `object`, a model without an id
    assert.deepEqual(openaiModels({ data: [{ id: "qwen", max_model_len: 32768, owned_by: "vllm" }, { object: "model" }] }), [{ id: "qwen", contextLength: 32768, ownedBy: "vllm" }]);
    assert.deepEqual(openaiModels({ object: "list", data: [] }), []);
    for (const bad of [null, {}, { data: "x" }, { object: "error", data: [] }, JSON.parse(OLLAMA_TAGS)]) assert.equal(openaiModels(bad), null, JSON.stringify(bad));
  });

  it("takes the app's own list (Ollama's) without a call, and nothing from an empty one", () => {
    const a = fromAppState({ url: "http://127.0.0.1:11434", list: [{ name: "llama3.2:3b", size: 2e9, family: "llama", parameters: "3.2B" }] });
    assert.deepEqual(a, { state: "ready", dialect: "ollama", models: [{ id: "llama3.2:3b", size: 2e9, parameters: "3.2B", family: "llama" }], url: "http://127.0.0.1:11434", tried: [] });
    assert.equal(fromAppState({ url: URL_, error: "HTTP 404 Not Found" }), null);
    assert.equal(fromAppState({ url: URL_, list: [] }), null);
    assert.equal(fromAppState(null), null);
    assert.equal(fromAppState(undefined), null);
  });
});

describe("what is known before asking", () => {
  it("says not connected, a browser, paused or not shared; else asks", () => {
    assert.equal(precheck(null)!.state, "offline");
    assert.equal(precheck({ kind: "chrome", state: {} })!.state, "failed");
    assert.deepEqual(precheck({ kind: "desktop", state: { paused: true, allow: { models: true }, models: { url: URL_ } } }), { state: "paused", dialect: null, models: [], tried: [], url: URL_ });
    assert.equal(precheck({ kind: "desktop", state: { allow: { models: false } } })!.state, "not-allowed");
    assert.equal(precheck({ kind: "desktop", state: { allow: { models: true }, models: { url: URL_, error: "HTTP 404 Not Found" } } }), null);
    // an app that hasn't said what it allows yet is asked, and answers for itself
    assert.equal(precheck({ kind: "desktop", state: {} }), null);
  });

  it("asks again only when the models, the switch or the pause change", () => {
    const s = { allow: { models: true }, models: { url: URL_, error: "HTTP 404 Not Found" }, paused: false };
    assert.equal(stateSig(s), stateSig({ ...s, allow: { models: true } }));
    assert.equal(stateSig(s), stateSig({ ...s, runs: 3 } as typeof s));
    assert.notEqual(stateSig(s), stateSig({ ...s, models: { url: URL_, error: "not reachable (connection refused)" } }));
    assert.notEqual(stateSig(s), stateSig({ ...s, paused: true }));
    assert.notEqual(stateSig(s), stateSig({ ...s, allow: { models: false } }));
  });

  it("reads the app's and the hub's refusals", () => {
    assert.equal(refusalState("that browser isn't connected (is Chrome open, with the extension paired?)"), "offline");
    assert.equal(refusalState("the browser disconnected"), "offline");
    assert.equal(refusalState("paused on this computer: its owner has to resume it (the tray icon)"), "paused");
    assert.equal(refusalState("Local models are switched off on this computer (its settings)"), "not-allowed");
    assert.equal(refusalState("Ollama at http://127.0.0.1:11434 didn't answer (error sending request)"), "no-server");
    assert.equal(refusalState('the browser didn\'t answer "ollama" within 15 s'), "failed");
    assert.equal(refusalState("GET /v1/models isn't relayed: only Ollama's list, show, chat, generate and embed calls are"), "failed");
    assert.equal(refusalState("the browser reconnected"), "failed");
  });
});

describe("telling the dialect", () => {
  it("settles on Ollama from /api/tags, and asks /v1/models otherwise", () => {
    const o = afterTags({ status: 200, body: OLLAMA_TAGS }, URL_)!;
    assert.equal(o.state, "ready");
    assert.equal(o.dialect, "ollama");
    assert.equal(o.models.length, 2);
    assert.deepEqual(o.tried, [{ path: TAGS, got: "HTTP 200" }]);
    assert.equal(afterTags({ status: 200, body: '{"models":[]}' })!.state, "empty");
    // Muse: 404; a server answering 200 with something else; an HTML page; a broken Ollama
    assert.equal(afterTags({ status: 404, body: '{"detail":"Not Found"}' }), null);
    assert.equal(afterTags({ status: 200, body: "{}" }), null);
    assert.equal(afterTags({ status: 200, body: "<html>hi</html>" }), null);
    assert.equal(afterTags({ status: 500, body: "" }), null);
  });

  it("a refusal of the first call settles it, in its words", () => {
    const why = "Ollama at http://127.0.0.1:11434 didn't answer (error sending request)";
    assert.deepEqual(afterTags({ refused: why }, URL_), { state: "no-server", dialect: null, models: [], url: URL_, error: why, tried: [{ path: TAGS, got: why }] });
    assert.equal(afterTags({ refused: "Local models are switched off on this computer (its settings)" })!.state, "not-allowed");
  });

  it("finds Muse's OpenAI-style server after Ollama's 404", () => {
    const a = afterV1({ status: 404, body: '{"detail":"Not Found"}' }, { status: 200, body: MUSE_MODELS }, URL_);
    assert.deepEqual(a, {
      state: "ready",
      dialect: "openai",
      models: [{ id: "glimmer_1_5", contextLength: 131072, ownedBy: "executorch" }],
      tried: [
        { path: TAGS, got: "HTTP 404: Not Found" },
        { path: V1_MODELS, got: "HTTP 200" },
      ],
      url: URL_,
    });
    assert.equal(afterV1({ status: 404, body: "" }, { status: 200, body: '{"object":"list","data":[]}' }).state, "empty");
    // Ollama answering after all wins, whatever /v1/models said
    assert.equal(afterV1({ status: 200, body: OLLAMA_TAGS }, { status: 404, body: "" }).dialect, "ollama");
  });

  it("says when a server speaks neither, with what each call got", () => {
    const a = afterV1({ status: 404, body: "404 page not found" }, { status: 404, body: "<!doctype html><title>404</title>" }, URL_);
    assert.equal(a.state, "neither");
    assert.equal(a.dialect, null);
    assert.equal(
      modelsWords(a),
      `Something answers at ${URL_}, but speaks neither Ollama's API (/api/tags: HTTP 404: 404 page not found) nor the OpenAI-style one (/v1/models: HTTP 404).`,
    );
    const b = afterV1({ status: 200, body: "{}" }, { status: 200, body: '{"hello":1}' });
    assert.deepEqual(b.tried, [
      { path: TAGS, got: "HTTP 200 but not Ollama's list" },
      { path: V1_MODELS, got: "HTTP 200 but not an OpenAI-style list" },
    ]);
  });

  it("a refusal of the second call says why", () => {
    const why = "GET /v1/models isn't relayed: only Ollama's list, show, chat, generate and embed calls are";
    const a = afterV1({ status: 404, body: "" }, { refused: why });
    assert.equal(a.state, "failed");
    assert.equal(a.error, why);
    assert.equal(modelsWords(a), `Couldn't ask the computer: ${why}`);
  });
});

describe("the page's words", () => {
  const base = (state: ModelsAnswer["state"], extra: Partial<ModelsAnswer> = {}): ModelsAnswer => ({ state, dialect: null, models: [], tried: [], url: URL_, ...extra });

  it("has a sentence for every state, and marks the faults", () => {
    assert.equal(modelsWords(base("ready", { dialect: "openai" })), `OpenAI-style server at ${URL_} on that computer`);
    assert.equal(modelsWords(base("ready", { dialect: "ollama" })), `Ollama server at ${URL_} on that computer`);
    assert.match(modelsWords(base("empty", { dialect: "ollama" })), /^Ollama answers at .* but has no model yet/);
    assert.equal(modelsWords(base("empty", { dialect: "openai" })), `An OpenAI-style server answers at ${URL_} but lists no model.`);
    assert.match(modelsWords(base("offline")), /isn't connected/);
    assert.match(modelsWords(base("paused")), /paused on that computer/);
    assert.match(modelsWords(base("not-allowed")), /“Ask my local models” in Spiridush Desktop's Settings/);
    assert.match(modelsWords(base("no-server")), new RegExp(`^Nothing answers at ${URL_} on that computer: start its model server`));
    assert.match(modelsWords(base("no-server", { url: undefined })), /^Nothing answers at the app's address/);
    assert.equal(modelsWords(base("failed", { error: "boom" })), "Couldn't ask the computer: boom");
    assert.deepEqual(
      (["ready", "empty", "offline", "paused", "not-allowed", "no-server", "neither", "failed"] as const).filter(modelsFault),
      ["offline", "no-server", "neither", "failed"],
    );
    assert.deepEqual(DIALECT_NAME, { ollama: "Ollama", openai: "OpenAI-style" });
  });

  it("says what a model's server says of it", () => {
    assert.deepEqual(modelFacts({ id: "glimmer_1_5", contextLength: 131072, ownedBy: "executorch" }), ["131,072-token context", "owned by executorch"]);
    assert.deepEqual(modelFacts({ id: "llama3.2:3b", size: 2019393189, parameters: "3.2B", family: "llama" }), ["3.2B", "2.0 GB", "llama"]);
    assert.deepEqual(modelFacts({ id: "x" }), []);
  });

  it("counts the reasoning and the time", () => {
    assert.equal(reasoningLabel(1240, 4200, true), "thinking… 1,240 characters · 4.2 s");
    assert.equal(reasoningLabel(1, 6800, false), "1 character · 6.8 s");
    assert.equal(secondsLabel(-5), "0.0");
    assert.equal(secondsLabel(7400), "7.4");
    assert.equal(secondsLabel(12_400), "12");
  });
});

describe("error bodies", () => {
  it("reads the shapes servers use", () => {
    assert.equal(bodyError('{"error":"model \\"x\\" not found, try pulling it first"}'), 'model "x" not found, try pulling it first');
    assert.equal(bodyError('{"error":{"message":"The model `gpt` does not exist","type":"invalid_request_error"}}'), "The model `gpt` does not exist");
    assert.equal(bodyError('{"error":{"type":"server_error"}}'), "server_error");
    assert.equal(bodyError('{"detail":"Not Found"}'), "Not Found");
    assert.equal(bodyError('{"detail":[{"loc":["body","model"],"msg":"field required"}]}'), "field required");
    assert.equal(bodyError('{"object":"error","message":"max_tokens too large","code":400}'), "max_tokens too large");
    assert.equal(bodyError("404 page not found\n"), "404 page not found");
    assert.equal(bodyError("<html><body>Bad gateway</body></html>"), undefined);
    assert.equal(bodyError(""), undefined);
    assert.equal(bodyError("x".repeat(400)), undefined);
  });

  it("says a chat's failure: the relay's refusal as said, a server's with its status", () => {
    assert.equal(chatError(502, '{"ok":false,"error":"Local models are switched off on this computer (its settings)"}'), "Local models are switched off on this computer (its settings)");
    assert.equal(chatError(404, '{"error":{"message":"model glimmer_9 not found"}}'), "HTTP 404: model glimmer_9 not found");
    assert.equal(chatError(500, ""), "HTTP 500");
  });
});

describe("the chat call", () => {
  it("sends Ollama exactly what the page always sent, and an OpenAI-style server its own", () => {
    assert.deepEqual(chatRequest("ollama", "llama3.2:3b", "hi"), { path: "/api/chat", body: { model: "llama3.2:3b", messages: [{ role: "user", content: "hi" }], stream: true } });
    assert.deepEqual(chatRequest("openai", "glimmer_1_5", "hi"), {
      path: "/v1/chat/completions",
      body: { model: "glimmer_1_5", messages: [{ role: "user", content: "hi" }], stream: true },
    });
  });
});

describe("reading Ollama's stream", () => {
  const lines = [
    { model: "m", message: { role: "assistant", content: "Hel" }, done: false },
    { model: "m", message: { role: "assistant", content: "lo" }, done: false },
    { model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" },
  ].map((l) => JSON.stringify(l) + "\n");

  it("reads an NDJSON line per piece, as before", () => {
    const r = read("ollama", lines);
    assert.equal(r.answer, "Hello");
    assert.equal(r.reasoning, "");
    assert.equal(r.done, true);
    assert.equal(r.finish, "stop");
    assert.equal(r.error, undefined);
  });

  it("reads lines split anywhere, a last line with no newline, and skips what isn't JSON", () => {
    const whole = lines.join("");
    const parts = [whole.slice(0, 7), whole.slice(7, 50), whole.slice(50, 51), whole.slice(51, -1)];
    assert.equal(read("ollama", parts).answer, "Hello");
    assert.equal(read("ollama", ["not json\n", "\n", lines[0], "{broken\n", lines[1]]).answer, "Hello");
  });

  it("keeps a thinking model's thinking apart, and an error as an error", () => {
    const r = read("ollama", [JSON.stringify({ message: { thinking: "hmm", content: "" } }) + "\n", JSON.stringify({ message: { content: "yes" } }) + "\n"]);
    assert.equal(r.reasoning, "hmm");
    assert.equal(r.answer, "yes");
    const e = read("ollama", [lines[0], '{"error":"model requires more system memory"}\n']);
    assert.equal(e.answer, "Hel");
    assert.equal(e.error, "model requires more system memory");
  });
});

describe("reading an OpenAI-style stream", () => {
  // as Muse streamed it on 2026-12-20: role first, the reasoning, the answer, finish_reason, [DONE]; no usage
  const muse = [
    chunk({ role: "assistant" }),
    chunk({ reasoning_content: "We" }),
    chunk({ reasoning_content: " need three." }),
    chunk({ content: "red" }),
    chunk({ content: ", blue, yellow" }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ];

  it("keeps the reasoning apart from the answer, and ends at [DONE]", () => {
    const r = read("openai", muse);
    assert.equal(r.reasoning, "We need three.");
    assert.equal(r.answer, "red, blue, yellow");
    assert.equal(r.finish, "stop");
    assert.equal(r.done, true);
    assert.equal(r.error, undefined);
    // the pieces come in order: all the reasoning before the answer
    assert.deepEqual(
      r.pieces.map((p) => (p.reasoning ? "r" : p.answer ? "a" : p.done ? "end" : p.finish ? "fin" : "?")),
      ["r", "r", "a", "a", "fin", "end"],
    );
  });

  it("reads events split anywhere: inside the JSON, inside `data:`, between the newlines", () => {
    const whole = muse.join("");
    for (const size of [1, 3, 7, 64, 333]) {
      const parts: string[] = [];
      for (let i = 0; i < whole.length; i += size) parts.push(whole.slice(i, i + size));
      const r = read("openai", parts);
      assert.equal(r.reasoning, "We need three.", `pieces of ${size}`);
      assert.equal(r.answer, "red, blue, yellow", `pieces of ${size}`);
      assert.equal(r.done, true);
    }
  });

  it("takes CRLF, comments, event names, no blank lines, a multi-line event and no [DONE]", () => {
    const crlf = muse.join("").replace(/\n/g, "\r\n");
    assert.equal(read("openai", [crlf]).answer, "red, blue, yellow");
    const plain = ': keep-alive\n\nevent: message\nid: 1\nretry: 100\n' + muse.map((m) => m.replace(/\n\n$/, "\n")).join("");
    const r = read("openai", [plain]);
    assert.equal(r.reasoning, "We need three.");
    assert.equal(r.answer, "red, blue, yellow");
    const multi = 'data: {"choices":[{"delta":\ndata: {"content":"two lines"}}]}\n\n';
    assert.equal(read("openai", [multi]).answer, "two lines");
    const noDone = read("openai", [chunk({ content: "cut" })]);
    assert.equal(noDone.answer, "cut");
    assert.equal(noDone.done, false);
    // a last event with no newline at all
    assert.equal(read("openai", ['data: {"choices":[{"delta":{"content":"end"}}]}']).answer, "end");
  });

  it("reads `reasoning` as well as `reasoning_content`, and a length cut-off", () => {
    const r = read("openai", [chunk({ reasoning: "think" }), chunk({ content: "ok" }, "length")]);
    assert.equal(r.reasoning, "think");
    assert.equal(r.finish, "length");
  });

  it("an error in the stream is an error, after what came before it", () => {
    const r = read("openai", [chunk({ content: "par" }), 'data: {"error":{"message":"the model crashed","type":"server_error"}}\n\n']);
    assert.equal(r.answer, "par");
    assert.equal(r.error, "the model crashed");
    assert.equal(read("openai", ['data: {"object":"error","message":"context too long"}\n\n']).error, "context too long");
  });

  it("reads a server that doesn't stream: one JSON body, its reasoning apart", () => {
    const body = JSON.stringify({
      id: "chatcmpl-2",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "red, blue, yellow", reasoning_content: "We need three." }, finish_reason: "stop" }],
    });
    const r = read("openai", [body.slice(0, 20), body.slice(20)]);
    assert.equal(r.answer, "red, blue, yellow");
    assert.equal(r.reasoning, "We need three.");
    assert.equal(r.done, true);
    // nothing shows before the end: it can't be read in parts
    assert.deepEqual(chatStream("openai").push(body), []);
    assert.equal(read("openai", ['{"error":{"message":"bad model"}}']).error, "bad model");
    assert.equal(read("openai", ["{not json"]).error, "the server's answer couldn't be read");
    // NDJSON from a server that calls it OpenAI's
    assert.equal(read("openai", [JSON.stringify({ choices: [{ delta: { content: "a" } }] }) + "\n" + JSON.stringify({ choices: [{ delta: { content: "b" } }] }) + "\n"]).answer, "ab");
  });

  it("skips what says nothing: empty deltas, no choices, unreadable events", () => {
    const r = read("openai", ['data: {"choices":[]}\n\n', "data: {}\n\n", "data: nope\n\n", chunk({ content: "" }), chunk({ content: "x" })]);
    assert.equal(r.answer, "x");
    assert.equal(r.error, undefined);
  });
});
