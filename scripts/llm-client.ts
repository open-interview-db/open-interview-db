import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";

function objectSetting(env: NodeJS.ProcessEnv, name: string): Record<string, unknown> {
  const source = env[name]?.trim();
  if (!source) return {};
  try {
    const value = JSON.parse(source);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // JSON parser diagnostics can contain parts of the configured value.
  }
  throw Error(`${name} must be a JSON object`);
}

function configuration(base: string, overrides: NodeJS.ProcessEnv) {
  const file = join(base, ".env");
  const defaults = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const env = { ...defaults, ...overrides };
  function required(name: string) {
    const value = env[name]?.trim();
    if (!value) throw Error(`Missing ${name}`);
    return value;
  }
  const url = URL.parse(required("OPENAI_BASE_URL"));
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error("OPENAI_BASE_URL must be an HTTP(S) base URL without credentials, query or fragment");
  }
  const wire = env.OPENAI_WIRE_API?.trim() || "responses";
  if (wire !== "responses" && wire !== "chat") throw Error("OPENAI_WIRE_API must be responses or chat");
  url.pathname = url.pathname.replace(/\/+$/, "") + (wire === "chat" ? "/chat/completions" : "/responses");
  const key = required("OPENAI_API_KEY");
  const headers = new Headers();
  const extra = objectSetting(env, "OPENAI_EXTRA_HEADERS_JSON");
  try {
    for (const [name, value] of Object.entries(extra)) {
      if (typeof value !== "string") throw Error();
      headers.set(name, value);
    }
    headers.set("Authorization", `Bearer ${key}`);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "text/event-stream");
    headers.set("User-Agent", env.OPENAI_USER_AGENT?.trim() || "openai-node/4.0.0");
  } catch {
    throw Error("Invalid HTTP headers. Check OPENAI_EXTRA_HEADERS_JSON, OPENAI_USER_AGENT and OPENAI_API_KEY");
  }
  return { url, wire, headers, model: required("OPENAI_MODEL"), extraBody: objectSetting(env, "OPENAI_EXTRA_BODY_JSON") };
}

class ClientError extends Error {
  constructor(message: string, readonly retry = false) {
    super(message);
  }
}

// UTF-8 characters, lines and even the blank line between events may span chunks.
async function* frames(body: NonNullable<Response["body"]>) {
  let pending = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const events = (pending + chunk).split(/\r?\n\r?\n|\r\r/);
    pending = events.pop()!;
    yield* events;
  }
  if (pending) yield pending;
}

interface StreamEvent {
  type?: string;
  delta?: string;
  error?: unknown;
  usage?: unknown;
  response?: {
    output_text?: string;
    output?: { content?: { text?: string }[] }[];
    usage?: unknown;
  };
  choices?: { delta?: { content?: string }; finish_reason?: string }[];
}

async function readStream(response: Response, wire: string) {
  if (!response.ok) {
    await response.body?.cancel();
    const code = response.status;
    throw new ClientError(`LLM HTTP ${code}`, code === 429 || code === 408 || code >= 500);
  }
  if (!response.body) throw new ClientError("Missing SSE response body");
  let text = "";
  let usage: unknown;
  for await (const frame of frames(response.body)) {
    const lines = frame.split(/\r\n|\r|\n/);
    const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    if (!data.trim()) continue;
    if (data.trim() === "[DONE]") break;
    let event: StreamEvent;
    try {
      event = JSON.parse(data);
      if (!event || typeof event !== "object" || Array.isArray(event)) throw Error();
    } catch {
      throw new ClientError("Invalid SSE event JSON");
    }
    const type = event.type ?? lines.find(line => line.startsWith("event:"))?.slice(6).trim();
    if (event.error || type === "error" || type === "response.failed" || type === "response.incomplete") {
      throw new ClientError("LLM stream reported a failed or incomplete response");
    }
    usage = event.usage ?? usage;
    if (wire === "chat") {
      const choice = event.choices?.[0];
      if (choice?.finish_reason === "length" || choice?.finish_reason === "content_filter") {
        throw new ClientError("Incomplete chat completion");
      }
      text += choice?.delta?.content ?? "";
    } else if (type === "response.output_text.delta") {
      text += event.delta ?? "";
    } else if (type === "response.completed") {
      const result = event.response;
      usage = result?.usage ?? usage;
      if (!text.trim()) {
        const parts = result?.output?.flatMap(item => item.content?.map(c => c.text) ?? []);
        text = result?.output_text?.trim() || parts?.join("") || "";
      }
      break;
    }
  }
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!text || /<\/?think>/i.test(text)) throw new ClientError("Missing or incomplete LLM output");
  return { text, usage };
}

export function createLlmClient(base: string, env: NodeJS.ProcessEnv = process.env) {
  const { url, wire, headers, model, extraBody } = configuration(base, env);
  return async (prompt: string) => {
    const body = JSON.stringify(wire === "chat"
      ? { model, messages: [{ role: "user", content: prompt }], stream: true, temperature: 0.4, ...extraBody }
      : { model, input: prompt, stream: true, ...extraBody });
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(120_000);
      try {
        const response = await fetch(url, { method: "POST", body, headers, signal, redirect: "error" });
        return await readStream(response, wire);
      } catch (error) {
        // Avoid leaking request details in provider, fetch or decoder diagnostics.
        const timedOut = signal.aborted || (error instanceof Error && error.name === "TimeoutError");
        const failure = error instanceof ClientError ? error :
          new ClientError(timedOut ? "LLM request timed out" : "LLM network request failed", true);
        if (!failure.retry || attempt >= 2) throw failure;
        await delay(500 * 2 ** attempt);
      }
    }
  };
}
