import test from "node:test";
import assert from "node:assert/strict";
import { aliceResponse, fitAliceText, safeHistory, persistentHistory } from "../api/index.js";

test("Alice response uses required response envelope and persistent state", () => {
  const history = [{ role: "user", text: "тест" }, { role: "assistant", text: "ответ" }];
  const result = aliceResponse("Привет", false, history, history);
  assert.equal(result.version, "1.0");
  assert.equal(result.response.text, "Привет");
  assert.equal(result.response.end_session, false);
  assert.deepEqual(result.session_state.history, history);
  assert.deepEqual(result.user_state_update.history, history);
});

test("long responses stay within Alice limit", () => {
  const value = fitAliceText(("Это короткое предложение. ").repeat(100));
  assert.ok(value.length <= 1024);
  assert.ok(value.endsWith("."));
});

test("history filters malformed messages and keeps last 8", () => {
  const input = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: String(i) }));
  input.push({ role: "hacker", text: "ignore" }, { role: "user", text: 17 });
  const result = safeHistory(input);
  assert.equal(result.length, 8);
  assert.equal(result[0].text, "4");
  assert.equal(result[7].text, "11");
});

test("persistent memory is compact and keeps last 4 short messages", () => {
  const input = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "x".repeat(300) + i }));
  const result = persistentHistory(input);
  assert.equal(result.length, 4);
  assert.ok(result.every(item => item.text.length <= 60));
  assert.ok(Buffer.byteLength(JSON.stringify({ history: result }), "utf8") < 1024);
});

test("GET health check returns an ok response", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "GET" }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.service, "alice-openrouter");
});

test("launch request returns a valid Alice greeting without external API keys", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "POST", body: { request: { command: "" }, state: { session: { history: [] }, user: {} } } }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.version, "1.0");
  assert.match(payload.response.text, /Привет/);
  assert.equal(payload.response.end_session, false);
});


test("POST sends OpenRouter request and returns updated Alice memory", async () => {
  const handler = (await import("../api/index.js")).default;
  const oldKey = process.env.OPENROUTER_API_KEY;
  const oldModel = process.env.OPENROUTER_MODEL;
  const oldFetch = globalThis.fetch;
  let capturedUrl;
  let capturedOptions;
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENROUTER_MODEL = "openrouter/free";
  globalThis.fetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return new Response(JSON.stringify({
      choices: [{ message: { content: "Тестовый ответ." } }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    let payload;
    const res = {
      status(code) { assert.equal(code, 200); return this; },
      json(value) { payload = value; return value; },
      setHeader() {}
    };
    await handler({
      method: "POST",
      body: {
        request: { command: "Скажи тест" },
        state: { session: { history: [] }, user: { history: [{ role: "user", text: "Привет" }] } }
      }
    }, res);
    assert.equal(capturedUrl, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(capturedOptions.headers.Authorization, "Bearer test-key");
    const requestBody = JSON.parse(capturedOptions.body);
    assert.equal(requestBody.model, "openrouter/free");
    assert.equal(requestBody.messages.at(-1).content, "Скажи тест");
    assert.equal(payload.response.text, "Тестовый ответ.");
    assert.equal(payload.user_state_update.history.at(-1).text, "Тестовый ответ.");
    assert.equal(payload.session_state.history.length, 2);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = oldKey;
    if (oldModel === undefined) delete process.env.OPENROUTER_MODEL;
    else process.env.OPENROUTER_MODEL = oldModel;
  }
});
