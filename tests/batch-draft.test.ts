import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { duplexPair, Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parse, stringify } from "yaml";
import { detectSourceLang, runBatch } from "../scripts/batch-draft.js";
import { discoverInputs } from "../scripts/batch-input.js";
import { companyOf, digest, parseDraft, type Draft } from "../scripts/batch-store.js";
import { validateRepository } from "../scripts/validate.js";

function draft(slug = "sample", en = "How would you recover a stalled transfer?", zh = "卡住的转账怎么恢复？"): Draft {
  return {
    company_en: slug.toUpperCase(), company_zh: "示例", slug, region: "global", sector_en: "Payments", sector_zh: "支付",
    session: {
      id: slug + "-swe-01", role_tag: "SWE", period: "2025 Q4",
      title: { en: "Backend Engineer", zh: "后端工程师" },
      rounds: [{
        name: { en: "Engineering", zh: "工程面" },
        questions: { en: [en], zh: [zh] },
      }],
    },
  };
}

function workspace(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "batch-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  function write(path: string, value: string) {
    const file = join(base, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  const read = (path: string) => readFileSync(join(base, path), "utf8");
  const report = () => JSON.parse(read("outbox/report.json"));
  const logs: string[] = [];
  async function run(args: string[] = [], env: NodeJS.ProcessEnv = {}) {
    logs.length = 0;
    return runBatch(args, base, env, line => logs.push(line));
  }
  return { base, write, read, report, run, logs };
}

interface Call {
  path: string;
  method?: string;
  headers: IncomingHttpHeaders;
  body: { input?: string; messages?: { role: string; content: string }[]; temperature?: number; stream: boolean };
  prompt: string;
}

// Sandboxes may disallow bind(2). Keep the same Node HTTP parser, server and event stream in memory.
function memoryFetch(server: Server, url: URL, init: RequestInit) {
  return new Promise<Response>((resolve, reject) => {
    const [client, peer] = duplexPair();
    server.emit("connection", peer);
    const headers = Object.fromEntries(new Headers(init.headers));
    request(url, { method: init.method, headers, createConnection: () => client }, res => {
      resolve(new Response(Readable.toWeb(res) as ReadableStream, { status: res.statusCode }));
    }).on("error", reject).end(init.body);
  });
}

async function endpoint(t: TestContext, answer: (call: Call, n: number) => string | Promise<string>) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const call = {
      path: req.url!, method: req.method, headers: req.headers, body,
      prompt: body.input ?? body.messages?.[0]?.content,
    };
    calls.push(call);
    const output = await answer(call, calls.length);
    const chat = call.path.endsWith("/chat/completions");
    const text = chat ? "<think>draft\nnotes</think>\n" + output : output;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": keepalive\r\n\r\n");
    for (let i = 0; i < text.length; i += 13) {
      const delta = text.slice(i, i + 13);
      const event = chat ? { choices: [{ delta: { content: delta } }] } : { type: "response.output_text.delta", delta };
      res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
    }
    const usage = { total_tokens: 42 };
    const end = chat ? { choices: [], usage } : { type: "response.completed", response: { output_text: output, usage } };
    res.end(`data: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
  });
  let address: string;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const bound = server.address();
    assert.ok(bound && typeof bound !== "string");
    address = `http://${bound.address}:${bound.port}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    address = "http://example.invalid";
    t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => memoryFetch(server, url, init));
  }
  const env = { OPENAI_API_KEY: randomUUID(), OPENAI_BASE_URL: address + "/v1", OPENAI_MODEL: "test" };
  return { calls, env };
}

test("discovers nested notes, JSON arrays and JSONL with normalized fields and stable hashes", t => {
  const { base, write } = workspace(t);
  write("inbox/.hidden/f.md", "ignored");
  write("inbox/README.zh.txt", "ignored");
  write("inbox/one/.tmp.md", "ignored");
  write("inbox/one/ignore.yaml", "ignored");
  write("inbox/one/a.md", "\uFEFFCompany: Sample\r\nCompany ZH: 示例\r\nSector EN: Payments\r\nSector ZH: 支付\r\n" +
    "Role: SWE\r\nPeriod: 2025 Q4\r\nSlug: sample\r\n\r\nDesign: retries\r\n");
  write("inbox/one/b.txt", "What about distributed locks?");
  write("inbox/rows.json", JSON.stringify([{ id: 2, company_en: "Sample", content: " funds\r\n transfer " }]));
  write("inbox/rows.jsonl", '\n{"id":"2","text":"funds\\n transfer","company_en":"Sample"}\n' +
    '{"title":"Screen","stage":"Phone","body":"Concurrency"}\n');
  symlinkSync(join(base, "inbox/one"), join(base, "inbox/alias"));
  const items = discoverInputs(join(base, "inbox"));
  assert.deepEqual(items.map(i => i.source), ["one/a.md", "one/b.txt", "rows.json:1", "rows.jsonl:2", "rows.jsonl:3"]);
  assert.deepEqual(items[0]!.note, {
    company: "Sample", company_zh: "示例", sector_en: "Payments", sector_zh: "支付", role: "SWE",
    period: "2025 Q4", slug: "sample", text: "Design: retries",
  });
  assert.deepEqual(items[1]!.note, { text: "What about distributed locks?" });
  assert.equal(items[2]!.hash, items[3]!.hash);
  assert.match(items[2]!.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(items[4]!.note, { text: "Concurrency", stage: "Phone", title: "Screen" });
  assert.equal(discoverInputs(join(base, "inbox/one/a.md"))[0]!.hash, items[0]!.hash);
  write("inbox/bad.jsonl", '\n{"text":');
  assert.throws(() => discoverInputs(join(base, "inbox")), /bad.jsonl:2: invalid JSON/);
});

test("dry-run lists only pending notes, honors limit and needs no config or output", async t => {
  const { base, run, write, logs } = workspace(t);
  assert.equal(await run(["--dry-run"]), 0);
  assert.match(logs.join("\n"), /0 pending/);
  await assert.rejects(run(["--input", "missing", "--dry-run"]), /ENOENT/);
  write("inbox/a.md", "Design a ledger");
  write("inbox/b.txt", "Design a queue");
  assert.equal(await run(["--dry-run", "--limit", "1"]), 0);
  assert.match(logs.join("\n"), /PENDING  a.md/);
  assert.doesNotMatch(logs.join("\n"), /b.txt/);
  assert.ok(!existsSync(join(base, "outbox")));
  write("inbox/output/report.json", "{}");
  assert.equal(await run(["--dry-run", "--out", "inbox/output"]), 0);
  assert.match(logs.join("\n"), /2 pending/);
  assert.equal(await run(["--help"]), 0);
  assert.match(logs[0]!, /--apply-only/);
  for (const args of [["--max-overlap", "1.1"], ["--concurrency", "9"], ["--concurrency", "0"],
    ["--limit", "2.5"], ["--max-retries", "-1"], ["--dry-run", "--apply-only"]]) {
    await assert.rejects(run(args), /--/);
  }
});

for (const wire of ["responses", "chat"]) {
  test(`${wire} streams a complete draft, strips reasoning, captures usage and repairs CJK in English`, async t => {
    const { base, run, write, read, report, logs } = workspace(t);
    const { calls, env } = await endpoint(t, (_, n) =>
      n === 1 ? stringify(draft("sample", "How would you retry 付款?")) : "```yaml\n" + stringify(draft()) + "```");
    write("inbox/sample.md", "Company: Sample\nRole: SWE\n\nHandling retries in payments");
    assert.equal(await run([], { ...env, OPENAI_WIRE_API: wire }), 0, logs.join("\n"));
    assert.equal(calls.length, 2);
    const first = calls[0]!;
    assert.equal(first.method, "POST");
    assert.equal(first.path, wire === "chat" ? "/v1/chat/completions" : "/v1/responses");
    assert.equal(first.headers.accept, "text/event-stream");
    assert.equal(first.headers["user-agent"], "openai-node/4.0.0");
    assert.equal(first.headers["content-type"], "application/json");
    assert.ok(first.headers.authorization === `Bearer ${env.OPENAI_API_KEY}`);
    assert.equal(first.body.stream, true);
    if (wire === "chat") {
      assert.equal(first.body.temperature, 0.4);
      assert.deepEqual(first.body.messages, [{ role: "user", content: first.prompt }]);
    } else assert.equal(first.body.input, first.prompt);
    assert.match(first.prompt, /"filename":"sample.md"/);
    assert.match(first.prompt, /"company":"Sample"/);
    assert.match(first.prompt, /Handling retries in payments/);
    assert.ok(calls[1]!.prompt.startsWith(first.prompt));
    assert.match(calls[1]!.prompt, /sample-swe-01\/rounds\/0\/questions\/en\/0: English question contains CJK characters/);
    const [result] = report().results;
    assert.equal(result.status, "PASS");
    assert.equal(result.attempts, 2);
    assert.equal(result.usage.total_tokens, 42);
    assert.equal(result.draft, `drafts/sample/${result.hash}.yaml`);
    assert.deepEqual(parse(read("outbox/" + result.draft)), draft());
    assert.doesNotMatch(read("outbox/report.json"), /Handling retries|<think>/);
    assert.ok(!logs.join("").includes(env.OPENAI_API_KEY));
    assert.ok(!existsSync(join(base, "data")));
  });
}

test("preserves supplied company fields and fixes the ID prefix before validating and saving", async t => {
  const { run, write, report, read } = workspace(t);
  const canonical = {
    slug: "snapchat", company_en: "Snap", company_zh: "Snap",
    sector_en: "Social Media", sector_zh: "社交媒体",
  };
  const { env, calls } = await endpoint(t, () => stringify(draft("snap")));
  write("inbox/notes.jsonl", JSON.stringify({ ...canonical, text: "Handle retries" }));
  assert.equal(await run(["--apply"], env), 0);
  assert.equal(calls.length, 1);
  const result = report().results[0];
  assert.equal(result.draft, `drafts/snapchat/${result.hash}.yaml`);
  const expected = { ...draft(canonical.slug), ...canonical };
  assert.deepEqual(parse(read("outbox/" + result.draft)), expected);
  assert.deepEqual(parse(read("data/companies/snapchat.yaml")), companyOf(expected));
  assert.ok("errors" in parseDraft(stringify(draft()), { slug: "../unsafe" }));
  assert.ok("errors" in parseDraft(stringify(draft()), { company_en: "https://example.invalid" }));
});

test("overlap checks each language and line, reports failures, retries failed items and accepts equality", async t => {
  const { run, write, report, base } = workspace(t);
  const { calls, env } = await endpoint(t, () => stringify(draft()));
  const copied = draft().session.rounds[0]!.questions.zh[0]!;
  write("inbox/sample.txt", "Several unrelated details about a long phone interview.\n" + copied + "\nFinal round.");
  assert.equal(await run(["--max-retries", "1"], env), 1);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.prompt, /r1\/q1\/zh: 6-gram overlap 1.000000 exceeds 0.2/);
  assert.equal(report().results[0].maxOverlap, 1);
  assert.deepEqual(report().summary, { PASS: 0, SKIP: 0, FAIL: 1 });
  assert.ok(!existsSync(join(base, "outbox/drafts")));
  assert.equal(await run(["--max-retries", "0", "--max-overlap", "1"], env), 0);
  assert.equal(calls.length, 3);
  assert.equal(report().results[0].status, "PASS");
});

test("skips low-signal notes, caches both outcomes and forces reprocessing", async t => {
  const { run, write, read, report } = workspace(t);
  const { calls, env } = await endpoint(t, call =>
    call.prompt.includes("Anyone hiring?") ? '{"skip":true,"reason":"No topics"}' : stringify(draft()));
  write("inbox/notes.jsonl", '{"body":"Anyone hiring?"}\n{"content":"Design a payments API"}\n');
  assert.equal(await run(["--limit", "1"], env), 0);
  assert.equal(report().results[0].reason, "No topics");
  assert.equal(await run(["--limit", "1"], env), 0);
  assert.deepEqual(report().summary, { PASS: 1, SKIP: 1, FAIL: 0 });
  const [skip, pass] = report().results;
  const state = JSON.parse(read("outbox/.state.json"));
  assert.equal(state[skip.hash].status, "skipped");
  assert.equal(state[pass.hash].status, "ok");
  assert.equal(await run(), 0);
  assert.deepEqual(report().summary, { PASS: 0, SKIP: 2, FAIL: 0 });
  assert.equal(calls.length, 2);
  assert.equal(await run(["--force"], env), 0);
  assert.equal(calls.length, 4);
});

test("concurrent workers bound requests, deduplicate inputs and checkpoint every completed item", async t => {
  const { run, write, read } = workspace(t);
  let active = 0;
  let peak = 0;
  const { calls, env } = await endpoint(t, async () => {
    peak = Math.max(peak, ++active);
    await delay(15);
    active--;
    return "skip: true";
  });
  write("batch.json", JSON.stringify(["first", "second", "third", "second"].map(text => ({ text }))));
  assert.equal(await run(["--input", "batch.json", "--out", "local", "--concurrency", "2"], env), 0);
  assert.equal(calls.length, 3);
  assert.equal(peak, 2);
  assert.equal(Object.keys(JSON.parse(read("local/.state.json"))).length, 3);
  assert.equal(JSON.parse(read("local/report.json")).results.length, 4);
});

test("draft gate rejects malformed, unsafe or structurally invalid output before persistence", () => {
  const good = draft();
  for (const raw of [
    "bad: [", "skip: false", "skip: true\nsession: {}", "[]", "slug: &x s\ncompany: *x",
    stringify(good) + "\n---\n" + stringify(good), stringify({ ...good, slug: "../outside" }),
    stringify(draft("company-slug")),
    stringify({ ...good, comment: "extra" }), stringify({ ...good, company_en: "TODO" }),
    stringify({ ...good, session: { ...good.session, period: "2027 Q2" } }),
    stringify({ ...good, session: { ...good.session, role_tag: "Engineer" } }),
    stringify(draft("sample", "a".repeat(301))), stringify(draft("sample", "One. Two. Three.")),
    stringify(draft("sample", "A\nB")), stringify(draft("sample", "See https://example.invalid")),
    stringify(draft("sample", "Call (415) 555-0101 for details.")),
    stringify(draft("sample", "Email me@example.org")), stringify(good) + "# NDA\n",
  ]) assert.ok("errors" in parseDraft(raw), raw);
  assert.deepEqual(parseDraft("skip: true"), { skip: "No concrete interview topics" });
});

for (const mode of ["--apply", "--apply-only"]) {
  test(`${mode} preserves existing YAML, assigns unique sequential IDs, creates a new company and safely resumes`, async t => {
    const { base, write, read, run, logs } = workspace(t);
    const old = companyOf(draft("sample", "How would you deduplicate scheduled payments?", "如何避免定时付款重复扣款？"));
    old.region = "cn";
    old.company.en = "Original name";
    old.sector.zh = "金融服务";
    old.sessions[0]!.id = "sample-swe-07";
    const original = "# Preserve this comment\n" + stringify(old, { lineWidth: 0 });
    write("data/companies/sample.yaml", original);
    const other = draft("new-firm");
    other.session.role_tag = "AI/ML";
    const { calls, env } = await endpoint(t, call => {
      if (call.prompt.includes("model drift")) return stringify(other);
      return stringify(call.prompt.includes("settlement")
        ? draft("sample", "How do you reconcile an unsettled transfer?", "尚未结算的转账如何对账？") : draft());
    });
    write("inbox/batch.json", JSON.stringify(["model drift", "settlement", "payment retries"].map(text => ({ text }))));
    if (mode === "--apply") {
      assert.equal(await run([mode], env), 0, logs.join("\n"));
    } else {
      assert.equal(await run([], env), 0);
      assert.equal(read("data/companies/sample.yaml"), original);
      rmSync(join(base, "inbox"), { recursive: true });
      assert.equal(await run([mode]), 0);
    }
    assert.match(logs.join("\n"), /Applied 3 session/);
    assert.match(logs.join("\n"), /npm run check.*git diff/);
    const corpus = validateRepository(base);
    assert.equal(corpus.company_count, 2);
    assert.equal(corpus.session_count, 4);
    const [created, updated] = corpus.companies;
    assert.deepEqual(created!.company, companyOf(other).company);
    assert.deepEqual(created!.sector, companyOf(other).sector);
    assert.equal(created!.sessions[0]!.id, "new-firm-ml-01");
    assert.equal(updated!.region, "cn");
    assert.deepEqual(updated!.company, old.company);
    assert.deepEqual(updated!.sector, old.sector);
    assert.deepEqual(updated!.sessions.map(s => s.id), ["sample-swe-07", "sample-swe-08", "sample-swe-09"]);
    assert.deepEqual(updated!.sessions[0], old.sessions[0]);
    const merged = read("data/companies/sample.yaml");
    assert.ok(merged.startsWith(original));
    assert.equal(await run(["--apply-only"]), 0);
    assert.equal(read("data/companies/sample.yaml"), merged);
    assert.equal(validateRepository(base).session_count, 4);
    assert.equal(calls.length, 3);
  });
}

test("apply filters near duplicates in either language within a company before allocating IDs", async t => {
  const { base, write, run, logs, read } = workspace(t);
  // Only the three-token threshold is met in English (4/6 vs 1/3 for six tokens).
  const old = draft("sample", "How do you detect duplicate ledger entries?", "账本里怎么找重复转账？");
  write("data/companies/sample.yaml", stringify(companyOf(old)));
  const similar = draft("sample", "How do you detect duplicate ledger postings?", "如何排查重复记账？");
  similar.session.period = "2026 Q1";
  const first = draft("sample", "Which index speeds up lookups?", "订单查询变慢后怎么定位问题？");
  const second = draft("sample", "What causes read latency?", "订单查询变慢后怎么定位原因？");
  second.session.title.zh = "排查查询延迟";
  const other = draft("other", similar.session.rounds[0]!.questions.en[0]!);
  const drafts = [similar, first, second, other];
  const { env } = await endpoint(t, (_, n) => stringify(drafts[n - 1]));
  write("inbox/rows.json", JSON.stringify(drafts.map((_, i) => ({ text: "note " + i }))));
  assert.equal(await run(["--apply"], env), 0);
  assert.match(logs.join("\n"), /Applied 2 session.*Skipped 2 duplicate/);
  const { companies } = validateRepository(base);
  assert.deepEqual(companies.map(c => c.sessions.map(s => s.id)), [["other-swe-01"], ["sample-swe-01", "sample-swe-02"]]);
  const merged = read("data/companies/sample.yaml");
  assert.equal(await run(["--apply-only"]), 0);
  assert.match(logs.join("\n"), /Applied 0 session.*Skipped 4 duplicate/);
  assert.equal(read("data/companies/sample.yaml"), merged);
});

test("apply detects six-gram matches across reordered questions even below the three-gram threshold", async t => {
  const { write, run, logs, read } = workspace(t);
  const old = draft();
  const next = draft();
  // Six shared trigrams out of 18, but three shared six-grams out of seven.
  old.session.rounds[0]!.questions = {
    en: ["How do you reconcile transfers after a timeout?", "Can requests be retried safely?", "Where are pending transactions stored?"],
    zh: ["超时后转账怎么对账？", "重试是否安全？", "待处理的流水存在哪里？"],
  };
  next.session.rounds[0]!.questions = {
    en: ["Who owns the audit trail?", "ＨＯＷ do you reconcile transfers after a timeout!", "Which logs contain settlement timestamps?"],
    zh: ["谁维护审计记录？", "转账迟迟没结果，如何核对？", "哪些日志记录了结算时间？"],
  };
  const original = stringify(companyOf(old));
  write("data/companies/sample.yaml", original);
  write("inbox/note.md", "Reconcile transfers");
  const { env } = await endpoint(t, () => stringify(next));
  assert.equal(await run(["--apply"], env), 0);
  assert.match(logs.join("\n"), /Applied 0 session.*Skipped 1 duplicate/);
  assert.equal(read("data/companies/sample.yaml"), original);
});

test("apply checks the entire batch first and rejects edits that invalidate a recorded overlap check", async t => {
  const { write, read, run, report, base } = workspace(t);
  const before = stringify(companyOf(draft("sample", "What would you monitor?")));
  write("data/companies/sample.yaml", before);
  write("inbox/a.md", "Paying an invoice");
  write("inbox/b.md", "Handling timeouts");
  const { env } = await endpoint(t, (_, n) => stringify(draft(n === 1 ? "sample" : "zulu")));
  assert.equal(await run([], env), 0);
  const file = "outbox/" + report().results[1].draft;
  write(file, stringify(draft("zulu", "Invalid 题")));
  await assert.rejects(run(["--apply-only"]), /contains CJK/);
  write(file, stringify(draft("zulu", "What changed?")));
  await assert.rejects(run(["--apply-only"]), /draft changed/);
  assert.equal(read("data/companies/sample.yaml"), before);
  assert.ok(!existsSync(join(base, "data/companies/zulu.yaml")));
});

test("forced skip retires an earlier draft so apply cannot pick it up", async t => {
  const { write, run, base } = workspace(t);
  write("data/companies/sample.yaml", stringify(companyOf(draft())));
  write("inbox/note.md", "Phone screen on money transfers");
  const { env } = await endpoint(t, (_, n) => n === 1 ? stringify(draft("another")) : "skip: true");
  assert.equal(await run([], env), 0);
  assert.equal(await run(["--force", "--apply"], env), 0);
  assert.equal(validateRepository(base).session_count, 1);
});

test("orphaned drafts, broken state and linked output directories fail safely", async t => {
  const { write, run, read, base } = workspace(t);
  const yaml = stringify(draft());
  const hash = "a".repeat(64);
  write(`outbox/drafts/sample/${hash}.yaml`, yaml);
  await assert.rejects(run(["--apply-only"]), /missing overlap check/);
  assert.ok(!existsSync(join(base, "data")));
  const state = JSON.stringify({ [hash]: { status: "ok" } });
  write("outbox/.state.json", state);
  await assert.rejects(run(["--apply-only"]), /Invalid batch state/);
  assert.equal(read("outbox/.state.json"), state);
  mkdirSync(join(base, "local"));
  symlinkSync(join(base, "outbox"), join(base, "local/drafts"));
  await assert.rejects(run(["--out", "local", "--apply-only"]), /symbolic link/);
});

test("global IDs also reserve numeric suffixes owned by a shorter company slug", async t => {
  const { write, run, base } = workspace(t);
  const old = companyOf(draft("group"));
  old.sessions[0]!.id = "group-pay-swe-01";
  write("data/companies/group.yaml", stringify(old));
  write("inbox/group-pay.txt", "Transaction recovery");
  const { env } = await endpoint(t, () => stringify(draft("group-pay")));
  assert.equal(await run(["--apply"], env), 0);
  assert.equal(validateRepository(base).companies.find(c => c.slug === "group-pay")!.sessions[0]!.id, "group-pay-swe-02");
});

test("source detection requires 15 Han characters and at least as many as Latin or numeric tokens", () => {
  assert.equal(detectSourceLang("怎么处理热键？"), "en");
  assert.equal(detectSourceLang("题".repeat(14)), "en");
  assert.equal(detectSourceLang("题".repeat(15)), "zh");
  assert.equal(detectSourceLang("Redis 集群扩容期间如何保证缓存数据一致性和 API 可用性？"), "zh");
  assert.equal(detectSourceLang("题".repeat(15) + " SQL v2 123".repeat(5)), "zh");
  assert.equal(detectSourceLang("题".repeat(15) + " SQL v2 123".repeat(5) + " 42"), "en");
});

test("preflight validates source and region before requests and preserves old hashes", async t => {
  const { base, write, run } = workspace(t);
  const file = "inbox/notes.json";
  write(file, '[{"text":"Retry","slug":"sample"}]');
  assert.equal(discoverInputs(join(base, file))[0]!.hash, digest('{"text":"Retry","slug":"sample"}'));
  await assert.rejects(run(["--source-lang", "fr"]), /--source-lang/);
  for (const field of ["region", "source_lang"]) {
    for (const value of ["invalid", "", null]) {
      write(file, JSON.stringify([{ text: "Valid" }, { text: "Retry", [field]: value }]));
      await assert.rejects(run(), new RegExp("notes.json:2: .*" + field));
    }
  }
  assert.ok(!existsSync(join(base, "outbox")));
});

test("source language priority is CLI, note, detection and region overrides the model independently", async t => {
  const { write, read, run, report } = workspace(t);
  const { env, calls } = await endpoint(t, () => stringify(draft()));
  write("inbox/a.md", "region: CN\nsource_lang: ZH\n\nRetries");
  write("inbox/b.txt", "如何在分布式环境下确保订单只扣款一次？");
  assert.equal(await run([], env), 0);
  assert.equal(calls.length, 2);
  for (const { prompt } of calls) {
    assert.match(prompt, /region: "global"/);
    assert.match(prompt, /Mainland China/);
  }
  const [a, b] = report().results;
  assert.equal(parse(read("outbox/" + a.draft)).region, "cn");
  assert.equal(parse(read("outbox/" + b.draft)).region, "global");
  assert.equal(await run(["--source-lang", "en"], env), 0);
  assert.equal(calls.length, 4);
  for (const call of calls.slice(2)) assert.doesNotMatch(call.prompt, /Mainland China/);
  assert.equal(await run(["--source-lang", "auto"], env), 0);
  assert.equal(calls.length, 5);
  assert.match(calls[4]!.prompt, /Mainland China/);
  assert.equal(report().results[0].hash, a.hash);
  assert.equal(report().results[1].reason, "cached ok");
});

test("ok and skipped cache entries retain legacy auto hits and refresh on explicit language mismatch", async t => {
  const { base, write, read, run, report } = workspace(t);
  const { env, calls } = await endpoint(t, (call, n) =>
    call.prompt.includes("low-signal") ? "skip: true" : stringify(draft(n === 1 ? "first" : "second")));
  write("inbox/notes.json", JSON.stringify(["Retry", "low-signal"].map(text => ({ text, source_lang: "zh" }))));
  assert.equal(await run([], env), 0);
  const keys = report().results.map((r: { hash: string }) => r.hash);
  const path = "outbox/.state.json";
  const legacy = JSON.parse(read(path));
  for (const hash of keys) {
    assert.equal(legacy[hash].sourceLang, "zh");
    delete legacy[hash].sourceLang;
  }
  write(path, JSON.stringify(legacy));
  assert.equal(await run(), 0);
  assert.equal(calls.length, 2);
  for (const [lang, count] of [["zh", 4], ["zh", 4], ["en", 6], ["auto", 8]] as const) {
    assert.equal(await run(["--source-lang", lang], env), 0);
    assert.equal(calls.length, count);
    const state = JSON.parse(read(path));
    assert.deepEqual(Object.keys(state), keys);
    for (const hash of keys) assert.equal(state[hash].sourceLang, lang === "auto" ? "zh" : lang);
  }
  assert.equal(await run(["--apply-only"]), 0);
  assert.deepEqual(validateRepository(base).companies.map(c => c.slug), ["second"]);
});

test("only legacy cached drafts for existing companies inherit region without rewriting the cache", async t => {
  const { base, write, read, run } = workspace(t);
  const { region, ...withoutRegion } = draft();
  const raw = stringify(withoutRegion);
  assert.ok("errors" in parseDraft(raw));
  assert.deepEqual(parseDraft(raw, { region: "cn" }), { draft: { ...withoutRegion, region: "cn" } });
  assert.ok("errors" in parseDraft(stringify({ ...withoutRegion, region: "invalid" })));
  const hash = digest("legacy");
  const path = "drafts/sample/" + hash + ".yaml";
  const state = JSON.stringify({ [hash]: { status: "ok", draft: path, digest: digest(raw), maxOverlap: 0 } });
  write("outbox/" + path, raw);
  write("outbox/.state.json", state);
  await assert.rejects(run(["--apply-only"]), /region.*--force/);
  assert.ok(!existsSync(join(base, "data")));
  const existing = companyOf(draft("sample", "How do you index orders?", "订单表怎么建索引？"));
  existing.region = "cn";
  write("data/companies/sample.yaml", stringify(existing));
  assert.equal(await run(["--apply-only"]), 0);
  const updated = validateRepository(base).companies[0]!;
  assert.equal(updated.region, "cn");
  assert.equal(updated.sessions.length, 2);
  assert.equal(read("outbox/" + path), raw);
  assert.equal(read("outbox/.state.json"), state);
  write("outbox/" + path, raw + "\n");
  await assert.rejects(run(["--apply-only"]), /draft changed/);
});

test("conflicting regions for a new slug block the entire apply even for duplicate sessions", async t => {
  const { base, write, run } = workspace(t);
  const { env } = await endpoint(t, (_, n) => stringify(n === 1 ? draft("alpha")
    : { ...draft(), region: n === 2 ? "cn" : "global" }));
  write("inbox/notes.json", JSON.stringify(["one", "two", "three"].map(text => ({ text }))));
  await assert.rejects(run(["--apply"], env), /sample: conflicting region/);
  assert.ok(!existsSync(join(base, "data")));
});
