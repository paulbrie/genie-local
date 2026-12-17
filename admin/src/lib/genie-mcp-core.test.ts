import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { genieServices, isUnknownTool, parseMcpResponse, toolAnswer, toolCallBody } from "./genie-mcp-core";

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
    assert.deepEqual(toolAnswer({ content: [{ type: "text", text: "a" }, { type: "image", data: "x" }, { type: "text", text: "b" }] }), { text: "a\nb", isError: false, structured: null });
    assert.deepEqual(toolAnswer({ content: [{ type: "text", text: "nope" }], isError: true }), { text: "nope", isError: true, structured: null });
    assert.deepEqual(toolAnswer(undefined), { text: "", isError: false, structured: null });
  });
  it("carries structuredContent when it is an object", () => {
    const value = { mailbox: "box@x.sh", messages: [], next: "i1.4", more: false };
    assert.deepEqual(toolAnswer({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value }), { text: JSON.stringify(value), isError: false, structured: value });
    assert.equal(toolAnswer({ content: [], structuredContent: [1, 2] }).structured, null);
    assert.equal(toolAnswer({ content: [], structuredContent: "x" }).structured, null);
  });
  it("reads structuredContent out of the manager's event stream", () => {
    const value = { sent: false, refused: "limit", reason: "20 an hour" };
    const text = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: true } })}\n\n`;
    assert.deepEqual(toolAnswer(parseMcpResponse(text, 9)?.result), { text: JSON.stringify(value), isError: true, structured: value });
  });
  it("knows an older manager's Unknown tool", () => {
    assert.equal(isUnknownTool({ code: -32602, message: "Unknown tool: mail_inbox" }), true);
    assert.equal(isUnknownTool(null, "Unknown tool: mail_inbox"), true);
    assert.equal(isUnknownTool({ code: -32603, message: "Internal error" }), false);
    assert.equal(isUnknownTool(null, "No thread 12 in box@x.sh"), false);
  });
  it("shapes a tools/call", () => {
    assert.deepEqual(toolCallBody(3, "tracker_create_issue", { title: "t" }), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tracker_create_issue", arguments: { title: "t" } } });
  });
});
