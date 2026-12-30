// The saved voice settings (store/voice.ts): an old save from the Kokoro days loads and falls back to the browser voice.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { parseVoice } from "./voice";

describe("parseVoice", () => {
  it("drops the removed Kokoro engine and voice, keeping the rest", () => {
    const s = parseVoice(
      JSON.stringify({ enabled: true, rate: 1.5, engine: "kokoro", kokoroVoice: "bm_george", voiceURI: "x", jarvis: true }),
    );
    assert.deepEqual(s, { enabled: true, rate: 1.5, voiceURI: "x", jarvis: true });
  });

  it("loads a saved browser-engine value and legacy saves with no engine", () => {
    assert.deepEqual(parseVoice('{"enabled":false,"engine":"browser","voiceURI":null}'), {
      enabled: false,
      rate: 1,
      voiceURI: null,
      jarvis: false,
    });
    assert.equal(parseVoice('{"rate":9}')?.rate, 2);
  });

  it("returns null for nothing or junk", () => {
    assert.equal(parseVoice(null), null);
    assert.equal(parseVoice("{nope"), null);
    assert.equal(parseVoice("5"), null);
  });
});
