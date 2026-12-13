import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createLlmClient } from "../scripts/llm-client.js";
import { root } from "../scripts/model.js";

function fixture(t: TestContext) {
  const base = mkdtempSync(join(root, ".test-llm-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { OPENAI_BASE_URL: "https://example.invalid/v1/", OPENAI_MODEL: "test", OPENAI_API_KEY: randomUUID() };
  return { base, env };
}

function completed(response: object) {
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
}

test("dotenv fills absent settings, honors explicit overrides and keeps credentials out of diagnostics", async t => {
  const { base, env } = fixture(t);
  const agent = randomUUID();
  const value = randomUUID();
  writeFileSync(join(base, ".env"), [
    `OPENAI_BASE_URL=${env.OPENAI_BASE_URL}`, `OPENAI_API_KEY=${env.OPENAI_API_KEY}`,
    "OPENAI_MODEL=unused", `OPENAI_USER_AGENT="${agent}"`,
    `OPENAI_EXTRA_HEADERS_JSON='{"X-Test":"${value}"}'`, 'OPENAI_EXTRA_BODY_JSON={"enable_thinking":false}',
  ].join("\n"));
  let request: Request | undefined;
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    request = new Request(url, options);
    return completed({ output_text: "first", output: [{ content: [{ text: "ignored" }] }] });
  });
  const ask = createLlmClient(base, { OPENAI_MODEL: env.OPENAI_MODEL });
  assert.equal((await ask("draft")).text, "first");
  assert.ok(request);
  assert.equal(request.url, env.OPENAI_BASE_URL + "responses");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.get("X-Test"), value);
  assert.equal(request.headers.get("User-Agent"), agent);
  assert.ok(request.headers.get("Authorization") === `Bearer ${env.OPENAI_API_KEY}`);
  assert.deepEqual(await request.json(), { model: env.OPENAI_MODEL, stream: true, input: "draft", enable_thinking: false });
  assert.throws(() => createLlmClient(base, { OPENAI_API_KEY: "" }), /Missing OPENAI_API_KEY/);
  for (const overrides of [
    { OPENAI_BASE_URL: env.OPENAI_API_KEY }, { OPENAI_WIRE_API: "other" }, { OPENAI_EXTRA_BODY_JSON: "[]" },
    { OPENAI_EXTRA_HEADERS_JSON: env.OPENAI_API_KEY }, { OPENAI_EXTRA_HEADERS_JSON: JSON.stringify({ "X-Test": [value] }) },
  ]) {
    assert.throws(() => createLlmClient(base, overrides), (e: Error) =>
      e.message.includes("OPENAI_") && !e.message.includes(env.OPENAI_API_KEY));
  }
});

test("Responses SSE decodes split UTF-8, multiline data, comments, completed-only content and usage", async t => {
  const { base, env } = fixture(t);
  const usage = { input_tokens: 2, output_tokens: 3 };
  const output = [{}, { content: [{ text: "问" }, { text: "题" }] }];
  const source = ": ping\r\n\r\nevent: response.completed\r\ndata: {\r\ndata: " +
    JSON.stringify({ response: { output, usage } }).slice(1) + "\r\n\r\n";
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of Buffer.from(source)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  })));
  assert.deepEqual(await createLlmClient(base, env)("draft"), { text: "问题", usage });
});

test("Chat retries a timeout, removes split reasoning blocks and captures trailing usage", async t => {
  const { base, env } = fixture(t);
  const usage = { prompt_tokens: 12, completion_tokens: 40 };
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) throw new DOMException("timeout", "TimeoutError");
    const chunks = ["<think>\n", "private</thi", "nk>\n文", "本", "<think>more</think>"];
    const events = chunks.map(content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`);
    events.push(`data: ${JSON.stringify({ choices: [], usage })}`, "data: [DONE]", "data: ignored");
    return new Response(events.join("\n\n"));
  });
  const ask = createLlmClient(base, { ...env, OPENAI_WIRE_API: "chat" });
  assert.deepEqual(await ask("draft"), { text: "文本", usage });
  assert.equal(attempts, 2);
});

test("HTTP 429 and 5xx retry, then stop after two retries", async t => {
  const { base, env } = fixture(t);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts === 1) return new Response(null, { status: 429 });
    return new Response(null, { status: 503 });
  });
  await assert.rejects(createLlmClient(base, env)("draft"), /HTTP 503/);
  assert.equal(attempts, 3);
});

test("HTTP 401, malformed events and failed responses never expose provider content or return partial text", async t => {
  const { base, env } = fixture(t);
  const detail = randomUUID();
  const partial = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
  const failures = [
    new Response(detail, { status: 401 }), new Response(`data: ${detail}`), new Response("data: null"),
    new Response(partial + `data: {"type":"response.failed","error":"${detail}"}`),
    new Response(partial + 'data: {"type":"response.incomplete"}'),
  ];
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => failures[attempts++]);
  const ask = createLlmClient(base, env);
  for (const _ of failures) {
    await assert.rejects(ask("draft"), (e: Error) => !e.message.includes(detail));
  }
  assert.equal(attempts, failures.length);
});
