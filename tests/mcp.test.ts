import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { callTool, getCompanySessions, listCompanies, searchSessions } from "../mcp/tools.js";
import { languages, root } from "../scripts/model.js";
import { loadCorpus } from "../scripts/validate.js";

const { companies } = loadCorpus();
const lookup = { slug: "bytedance", role_tag: "SWE", period: "2026 Q1", lang: "zh" } as const;
const search = {
  query: "gpu 额度 网关", company: "OpenAI", role_tag: "SWE", period: "2026 Q1", lang: "zh", limit: 1,
} as const;

test("list and company lookup count bilingual pairs once and keep full sessions intact by default", () => {
  assert.deepEqual(listCompanies(companies), {
    total: companies.length,
    companies: companies.map(({ sessions, ...company }) => ({
      ...company, session_count: sessions.length,
      question_count: sessions.flatMap(s => s.rounds.flatMap(r => r.questions.zh)).length,
    })),
  });
  for (const company of companies) {
    assert.deepEqual(getCompanySessions(companies, { slug: company.slug }), {
      ...company, total: company.sessions.length,
    });
  }
});

test("lookup intersects role and period, projecting every localized field without losing rounds", () => {
  const c = companies.find(c => c.slug === lookup.slug)!;
  const expected = c.sessions.filter(s => s.role_tag === lookup.role_tag && s.period === lookup.period);
  assert.equal(expected.find(s => s.id === "bytedance-swe-backend-01")?.rounds.length, 2);
  for (const lang of languages) {
    const result = getCompanySessions(companies, { ...lookup, lang });
    assert.equal(result.total, expected.length);
    assert.deepEqual(result.company, { [lang]: c.company[lang] });
    assert.deepEqual(result.sector, { [lang]: c.sector[lang] });
    assert.deepEqual(result.sessions, expected.map(s => ({
      ...s, title: { [lang]: s.title[lang] },
      rounds: s.rounds.map(r => ({
        name: { [lang]: r.name[lang] }, questions: { [lang]: r.questions[lang] },
      })),
    })));
  }
  assert.deepEqual(getCompanySessions(companies, { ...lookup, lang: "both" }).sessions, expected);
  for (const change of [{ period: "2025 Q4" }, { role_tag: "Frontend" }] as const) {
    const args = { ...lookup, ...change, lang: "both" } as const;
    const matches = c.sessions.filter(s => s.role_tag === args.role_tag && s.period === args.period);
    assert.deepEqual(getCompanySessions(companies, args), { ...c, sessions: matches, total: matches.length });
  }
  assert.equal(getCompanySessions(companies, { slug: "tencent", period: "2025-2026" }).total, 1);
});

test("search combines terms across rounds and matches only the requested language and filters", () => {
  const { slug, region, company, sector, sessions } = getCompanySessions(companies, { ...lookup, slug: "openai" });
  const infra = sessions.find(s => s.id === "openai-swe-infra-01");
  assert.ok(infra);
  assert.deepEqual(searchSessions(companies, search), { total: 1, results: [{ slug, region, company, sector, ...infra }] });
  for (const change of [
    { lang: "en" }, { company: "stripe" }, { role_tag: "Data" }, { period: "2024 Q2" }, { query: "GPU 不存在" },
  ] as const) {
    assert.deepEqual(searchSessions(companies, { ...search, ...change }), { total: 0, results: [] });
  }
  const both = searchSessions(companies, { query: "ＬＥＤＧＥＲ 额度", company: "openai" });
  assert.equal(both.total, 1);
  const openai = companies.find(c => c.slug === slug)!;
  assert.deepEqual(both.results[0]!.rounds, openai.sessions.find(s => s.id === infra.id)!.rounds);
});

test("search matches company slugs and localized names, titles, role tags and round names", () => {
  for (const company of ["字节跳动", "bytedance", "ByteDance"]) {
    const result = searchSessions(companies, { company, lang: "zh", query: "软件工程 社招 二面" });
    assert.deepEqual(result.results.map(s => s.id), ["bytedance-swe-backend-01"]);
  }
  assert.equal(searchSessions(companies, { query: "社招", lang: "en" }).total, 0);
  assert.ok(searchSessions(companies, { query: "webhook", company: "stripe" }).total > 0);
});

test("a session appears once regardless of matches, and total precedes the default or explicit limit", () => {
  const ids = companies.flatMap(c => c.sessions.filter(s => s.role_tag === "SWE").map(s => s.id));
  assert.ok(ids.length > 10);
  for (const limit of [undefined, 1, 100]) {
    const result = searchSessions(companies, { query: "sWe", role_tag: "SWE", limit });
    assert.equal(result.total, ids.length);
    assert.deepEqual(result.results.map(s => s.id), ids.slice(0, limit ?? 10));
  }
});

test("region filters precede totals and search limits and are excluded from company lookup", () => {
  const cn = companies.filter(c => c.region === "cn");
  assert.equal(cn.length, 26);
  assert.deepEqual(callTool(companies, "list_companies", { region: "cn" }), listCompanies(cn));
  assert.equal(getCompanySessions(companies, lookup).region, "cn");
  const args = { query: "SWE", role_tag: "SWE", limit: 1 } as const;
  const expected = searchSessions(cn, args);
  assert.ok(expected.total > 1);
  assert.equal(expected.results.length, 1);
  assert.equal(expected.results[0]!.region, "cn");
  assert.deepEqual(callTool(companies, "search_sessions", { ...args, region: "cn" }), expected);
  assert.throws(() => callTool(companies, "get_company_sessions", { ...lookup, region: "cn" }), /Invalid/);
  assert.throws(() => callTool(companies, "list_companies", { region: "us" }), /Invalid/);
  assert.throws(() => callTool(companies, "search_sessions", { ...args, region: "us" }), /Invalid/);
});

test("tool dispatch rejects invalid arguments, unknown companies and obsolete tools", () => {
  assert.throws(() => callTool(companies, "list_companies", { extra: true }), /Invalid/);
  for (const args of [{}, { slug: " " }, { ...lookup, lang: "fr" }, { ...lookup, role_tag: "unknown" },
    { ...lookup, period: "2027 Q1" }, { ...lookup, role: "SWE" }]) {
    assert.throws(() => callTool(companies, "get_company_sessions", args), /Invalid/);
  }
  for (const args of [{}, { query: " " }, { ...search, period: "Classic" }, { ...search, company: "" },
    { ...search, round: "OA" }, ...[0, 101, 1.5, "1"].map(limit => ({ ...search, limit }))]) {
    assert.throws(() => callTool(companies, "search_sessions", args), /Invalid/);
  }
  assert.throws(() => callTool(companies, "search_sessions", { query: "__" }), /Search query/);
  assert.throws(() => callTool(companies, "get_company_sessions", { slug: "missing" }), /Unknown company/);
  assert.throws(() => callTool(companies, "search_questions"), /Unknown tool/);
});

test("real MCP stdio handshake exposes three read-only tools, structured results and errors", { timeout: 15000 }, async () => {
  const client = new Client({ name: "open-interview-db-test", version: "3.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "mcp/server.ts"], cwd: root,
  });
  const calls = [
    { name: "list_companies", arguments: {} },
    { name: "get_company_sessions", arguments: lookup },
    { name: "search_sessions", arguments: search },
  ];
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "open-interview-db");
    assert.equal(client.getServerVersion()?.version, "3.0.0");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), calls.map(c => c.name).sort());
    for (const tool of tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
      });
    }
    for (const request of calls) {
      const result = await client.callTool(request);
      const expected = callTool(companies, request.name, request.arguments);
      assert.ok(!result.isError);
      assert.deepEqual(result.structuredContent, expected);
      assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
    }
    for (const request of [
      { name: "get_company_sessions", arguments: { slug: "missing" } },
      { name: "search_sessions", arguments: { query: "GPU", limit: 0 } },
    ]) {
      const result = await client.callTool(request);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent, undefined);
      assert.match(JSON.stringify(result.content), /Unknown company|Invalid search_sessions/);
    }
  } finally {
    await client.close();
  }
});
