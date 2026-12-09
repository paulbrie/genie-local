import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { genieServices, parseMcpResponse, toolAnswer, toolCallBody } from "./genie-mcp-core";

describe("genieServices", () => {
  it("finds the genie-* http servers with a real bearer token", () => {
    const text = JSON.stringify({
      mcpServers: {
        "local-genie": { command: "node", args: ["x"] },
        "genie-tracker": { type: "http", url: "https://m/api/vps/mcp/tracker", headers: { Authorization: "Bearer tok" } },
        "genie-notify": { type: "http", url: "https://m/api/vps/mcp/notify", headers: { Authorization: "Bearer REPLACE_WITH_GENIE_VPS_TOKEN" } },
        "genie-mail": { type: "http", url: "ftp://m", headers: { Authorization: "Bearer tok" } },
        "genie-storage": { type: "http", url: "https://m/s" },
      },
    });
    assert.deepEqual(genieServices(text), { tracker: { url: "https://m/api/vps/mcp/tracker", token: "tok" } });
  });
  it("is empty for no file, bad JSON or no servers", () => {
    assert.deepEqual(genieServices(null), {});
    assert.deepEqual(genieServices("{"), {});
    assert.deepEqual(genieServices(JSON.stringify({ mcpServers: [] })), {});
  });
});

describe("parseMcpResponse", () => {
  it("reads the manager's event stream, picking the answer to the call", () => {
    const text = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"Created TER-42"}]}}\n\n';
    assert.deepEqual(parseMcpResponse(text, 7), { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "Created TER-42" }] } });
  });
  it("reads a plain JSON body, and null for nothing", () => {
    assert.deepEqual(parseMcpResponse('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"no such tool"}}'), { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no such tool" } });
    assert.equal(parseMcpResponse(""), null);
    assert.equal(parseMcpResponse(": keep-alive\n"), null);
  });
});

describe("toolAnswer / toolCallBody", () => {
  it("joins the text contents and carries isError", () => {
    assert.deepEqual(toolAnswer({ content: [{ type: "text", text: "a" }, { type: "image", data: "x" }, { type: "text", text: "b" }] }), { text: "a\nb", isError: false });
    assert.deepEqual(toolAnswer({ content: [{ type: "text", text: "nope" }], isError: true }), { text: "nope", isError: true });
    assert.deepEqual(toolAnswer(undefined), { text: "", isError: false });
  });
  it("shapes a tools/call", () => {
    assert.deepEqual(toolCallBody(3, "tracker_create_issue", { title: "t" }), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tracker_create_issue", arguments: { title: "t" } } });
  });
});
