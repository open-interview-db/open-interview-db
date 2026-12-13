import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { build } from "../scripts/build.js";
import { compare, grams, jaccard } from "../scripts/check-overlap.js";
import { languages, questionPairs, roles, root, type CompanyFile, type Session } from "../scripts/model.js";
import { loadCorpus, periodPattern, validateCompany } from "../scripts/validate.js";

const questions = { en: ["How would you find a missing payment?"], zh: ["支付记录丢了怎么排查？"] };
const round = { name: { en: "Phone screen", zh: "电话面" }, questions };
const session: Session = {
  id: "sample-swe-01", role_tag: "SWE", period: "2026 Q1",
  title: { en: "Backend Engineer", zh: "后端开发" }, rounds: [round],
};
const company: CompanyFile = {
  company: { en: "Sample", zh: "示例" }, slug: "sample", region: "global",
  sector: { en: "Payments", zh: "支付" }, sessions: [session],
};

function workspace(t: TestContext, inputs: string[] = []) {
  const dir = mkdtempSync(join(root, ".test-interviews-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const input of inputs) cpSync(join(root, input), join(dir, input), { recursive: true });
  mkdirSync(join(dir, "data/companies"), { recursive: true });
  return dir;
}

const withSession = (changes: object) => ({ ...company, sessions: [{ ...session, ...changes }] });
const withRound = (changes: object) => withSession({ rounds: [{ ...round, ...changes }] });
const errors = (changes: object) => validateCompany(withRound({ questions: { ...questions, ...changes } })).join("\n");

test("company, session, round and bilingual objects reject missing, extra or malformed fields", () => {
  assert.deepEqual(validateCompany(company, "sample.yaml"), []);
  assert.match(validateCompany(company, "other.yaml").join(), /expected filename sample.yaml/);
  for (const change of [{ questions: [] }, { company: "Sample" }, { sector: { en: "Tech" } },
    { region: undefined }, { region: "us" }, { slug: "../unsafe" }, { sessions: [] }, { sessions: undefined }]) {
    assert.ok(validateCompany({ ...company, ...change }).length);
  }
  for (const change of [{ id: "other-swe-01" }, { id: "sample-#1" }, { role_tag: "Developer" },
    { period: undefined }, { category: "Coding" }, { title: { ...session.title, fr: "Extra" } }, { rounds: [] }]) {
    assert.ok(validateCompany(withSession(change)).length);
  }
  for (const change of [{ name: { en: "", zh: "一面" } }, { name: null }, { extra: true }, { questions: undefined }]) {
    assert.ok(validateCompany(withRound(change)).length);
  }
  for (const change of [{ en: "Not a list" }, { en: [] }, { zh: [] }, { zh: undefined }, { fr: [] }, { zh: [1] }]) {
    assert.ok(errors(change));
  }
});

test("role labels match the schema and period accepts only supported quarters and ranges", () => {
  const schema = JSON.parse(readFileSync(join(root, "schema/company-file.schema.json"), "utf8"));
  assert.deepEqual(schema.definitions.session.properties.role_tag.enum, Object.keys(roles));
  for (const period of ["2024 Q1", "2026 Q4", "2024-2026", "2025-2026"]) {
    assert.deepEqual(validateCompany(withSession({ period })), []);
  }
  for (const period of ["Classic", "2023 Q4", "2027 Q1", "2026 Q0", "2025 Q5", "2024-2025", "2026-2026", "2025–2026"]) {
    assert.ok(validateCompany(withSession({ period })).length, period);
  }
});

test("the contributor example and submission form match the session schema", () => {
  const guide = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");
  const sample = guide.match(/```yaml\n([\s\S]+?)\n```/)?.[1];
  assert.ok(sample);
  assert.deepEqual(validateCompany(parse(sample, { maxAliasCount: 0 })), []);

  const form = parse(readFileSync(join(root, ".github/ISSUE_TEMPLATE/submit-question.yml"), "utf8"));
  assert.equal(form.name, "Submit an interview session");
  const field = (id: string) => form.body.find((item: { id?: string }) => item.id === id);
  for (const id of ["company", "role_tag", "period", "rounds"]) {
    assert.equal(field(id).validations.required, true, id);
  }
  assert.deepEqual(field("role_tag").attributes.options, Object.keys(roles));
  const supported = new RegExp(periodPattern);
  for (const period of field("period").attributes.options) assert.match(period, supported);
  const [grant] = field("permission").attributes.options;
  assert.equal(grant.required, true);
  assert.match(grant.label, /CC BY 4\.0/);
});

test("translations must pair within each round even when session totals agree", () => {
  const rounds = [
    { ...round, questions: { ...questions, en: [...questions.en, "Why?"] } },
    { ...round, questions: { ...questions, zh: [...questions.zh, "为什么？"] } },
  ];
  const issues = validateCompany(withSession({ rounds }));
  assert.equal(issues.filter(issue => issue.includes("mismatched question counts")).length, 2);
});

test("both languages require one line, one or two sentences and at most 300/160 characters", () => {
  for (const [lang, char, max] of [["en", "a", 300], ["zh", "题", 160]] as const) {
    assert.equal(errors({ [lang]: [char.repeat(max)] }), "");
    for (const text of [char.repeat(max + 1), char.repeat(max - 1) + "😀"]) {
      assert.match(errors({ [lang]: [text] }), new RegExp(String(max)));
    }
    for (const text of ["", " ", "\u200b", char + "\n" + char, char + "\u2028" + char, lang === "en" ? "纯中文" : "English"]) {
      assert.ok(errors({ [lang]: [text] }));
    }
  }
  assert.equal(errors({ en: ["What changed? Why?"], zh: ["改了什么？为什么？"] }), "");
  assert.match(errors({ en: ["One. Two. Three."] }), /1–2/);
  assert.match(errors({ zh: ["一。二。三。"] }), /1–2/);
});

test("English questions reject even one CJK character and Chinese questions require one", () => {
  for (const char of ["题", "\u3400", "\u9fff"]) {
    assert.match(errors({ en: [`How would you retry ${char}?`] }), /questions\/en\/0: .*contains CJK/);
  }
  for (const text of ["How would you retry?", "SQL 123？", "𠀀"]) {
    assert.match(errors({ zh: [text] }), /questions\/zh\/0: .*must contain CJK/);
  }
  assert.equal(errors({ en: ["How do you index this SQL query?"], zh: ["这条 SQL 怎么建索引？"] }), "");
});

test("normalizes and screens questions and metadata for placeholders, PII, NDA and source domains", () => {
  for (const fragment of ["TBD", "todo", "...", "…", "待补充", "ＴＯＤＯ"]) {
    assert.match(errors({ zh: ["题目" + fragment] }), /placeholder/);
  }
  for (const fragment of ["a.b+alias@example.org", "x＠example.com", "x@\u200bexample.com", "名字@例子。中国"]) {
    assert.match(errors({ en: ["Ask " + fragment] }), /email address/);
  }
  for (const fragment of ["NDA", "N.D.A.", "non-disclosure agreement", "保密协议"]) {
    assert.match(errors({ zh: ["题目涉及" + fragment] }), /NDA/);
  }
  for (const host of ["1point3acres.com", "interviewcoder.co", "interviewdb.io", "darkinterview.com", "showoffer.io"]) {
    assert.match(errors({ en: [`See https://www.${host.toUpperCase()}/123`] }), /forbidden source domain/);
  }
  assert.equal(errors({ en: ["Design a booking calendar."] }), "");
  assert.match(validateCompany({ ...company, sector: { ...company.sector, en: "a@b.org" } }).join(), /email address/);
  assert.match(validateCompany(withSession({ title: { ...session.title, zh: "待定" } })).join(), /placeholder/);
  assert.match(validateCompany(withRound({ name: { ...round.name, en: "show\u200boffer．io" } })).join(), /forbidden source/);
});

test("checks decoded YAML, comments, unique slugs and session IDs within and across files", t => {
  const base = workspace(t);
  const dir = join(base, "data/companies");
  const file = join(dir, "sample.yaml");
  const source = JSON.stringify(company);
  writeFileSync(file, source.replace("Sample", "me\\u0040example.org"));
  assert.throws(() => loadCorpus(base), /email address/);
  writeFileSync(file, stringify(company) + "\n# ShowOffer.io\n");
  assert.throws(() => loadCorpus(base), /forbidden source domain/);
  writeFileSync(file, source);
  writeFileSync(join(dir, "second.yaml"), source);
  assert.throws(() => loadCorpus(base), /second.yaml: duplicate slug sample .*sample.yaml/);
  rmSync(join(dir, "second.yaml"));
  writeFileSync(join(dir, "sample-swe.yaml"), stringify({ ...company, slug: "sample-swe" }));
  assert.throws(() => loadCorpus(base), /duplicate session id sample-swe-01/);
  assert.match(validateCompany({ ...company, sessions: [session, session] }).join(), /duplicate session id/);
});

function outputs(dir: string) {
  const files = ["README.md", "README.zh-CN.md", "dist/questions.json"];
  for (const folder of ["companies", "by-role"]) {
    for (const entry of readdirSync(join(dir, folder), { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(relative(dir, join(entry.parentPath, entry.name)));
    }
  }
  return new Map(files.map(file => [file, readFileSync(join(dir, file), "utf8")]));
}

const readmes = ["README.md", "README.zh-CN.md"];
const unescapeMarkdown = (text: string) => text.replace(/\\([\\|`*~\[\]<>])/g, "$1");

test("company files use the assigned regions independently of interview language", () => {
  const cn = [
    "bytedance", "alibaba", "tencent", "meituan", "pinduoduo", "xiaohongshu", "ant-group",
    "huawei", "kuaishou", "baidu", "xiaomi", "netease", "mihoyo", "trip-com",
    "byd", "sensetime", "iflytek", "megvii", "ping-an", "seres", "tal",
    "sangfor", "tongcheng-travel", "zuoyebang", "zhuanzhuan", "genki-forest",
  ];
  const general = ["mbb-consulting", "wall-street-ib", "b2b-saas-sales", "hr-and-career"];
  for (const { slug, region } of loadCorpus().companies) {
    assert.equal(region, cn.includes(slug) ? "cn" : general.includes(slug) ? "general" : "global", slug);
  }
});

test("rebuilds are byte-identical and both indexes, role links and numbered rounds match the snapshot", t => {
  const base = workspace(t, ["data", ...readmes]);
  const corpus = loadCorpus(base);
  const sessions = corpus.companies.flatMap(c => c.sessions);
  const active = new Set(sessions.map(s => s.role_tag));
  build(base);
  const pages = outputs(base);
  build(base);
  assert.deepEqual(outputs(base), pages);
  assert.equal(pages.size, 3 + corpus.companies.length * 2 + active.size);
  const { generated_at, ...snapshot } = JSON.parse(pages.get("dist/questions.json")!);
  assert.equal(new Date(generated_at).toISOString(), generated_at);
  assert.deepEqual(snapshot, corpus);
  assert.equal(snapshot.company_count, corpus.companies.length);
  assert.equal(snapshot.session_count, sessions.length);
  assert.equal(snapshot.question_count, sessions.flatMap(s => s.rounds.flatMap(r => r.questions.zh)).length);

  for (const lang of languages) {
    const zh = lang === "zh";
    const readme = pages.get(zh ? "README.zh-CN.md" : "README.md")!;
    const index = unescapeMarkdown(readme.split("<!-- AUTO-STATS:START -->")[1]!.split("<!-- AUTO-STATS:END -->")[0]!);
    const { company_count, session_count, question_count } = corpus;
    assert.equal(index.trimStart().split("\n")[0], zh
      ? `${company_count} 个公司和行业分类 · ${session_count} 场面试 · ${question_count} 道题`
      : `${company_count} companies and industry groups · ${session_count} sessions · ${question_count} questions`);

    const headings = zh ? ["中国公司", "海外公司", "通用行业与跨公司岗位"]
      : ["Global & US", "China tech & AI", "Industry & cross-company"];
    const groups = index.split(/^## /m)[0]!.split(/^### /m).slice(1);
    assert.deepEqual(groups.map(group => group.split("\n")[0]), headings);
    const order = zh ? ["cn", "global", "general"] : ["global", "cn", "general"];
    for (const [i, group] of groups.entries()) {
      const slugs = [...group.matchAll(/\]\(companies\/(?:zh\/)?([\w-]+)\.md\)/g)].map(m => m[1]!);
      const expected = corpus.companies.filter(c => c.region === order[i]).map(c => c.slug);
      assert.deepEqual(slugs.sort(), expected.sort());
    }

    for (const c of corpus.companies) {
      const path = `companies/${zh ? "zh/" : ""}${c.slug}.md`;
      const count = c.sessions.flatMap(s => s.rounds.flatMap(r => r.questions[lang])).length;
      assert.ok(index.includes(`| [${c.company[lang]}](${path}) | ${c.sector[lang]} | ${c.sessions.length} | ${count} |`), path);
      const page = unescapeMarkdown(pages.get(path)!);
      assert.doesNotMatch(page, /^\s*\||^[- :]+\|[- :]+\|/m);
      assert.ok(page.includes(`# ${c.company[lang]}\n`));
      assert.ok(page.includes(zh ? "(../../README.zh-CN.md)" : "(../README.md)"));
      assert.ok(page.includes(`(${zh ? ".." : "zh"}/${c.slug}.md)`));
      const questions = c.sessions.at(-1)!.rounds.at(-1)!.questions[lang];
      assert.ok(page.trimEnd().endsWith(`${questions.length}. ${questions.at(-1)}`), path);
      const sections = page.split(/^## /m).slice(1);
      assert.equal(sections.length, c.sessions.length);
      for (const [i, s] of c.sessions.entries()) {
        const role = `by-role/${s.role_tag.toLowerCase().replace("/", "-")}.md`;
        assert.ok(index.includes(`(${role}${zh ? "#中文" : ""})`));
        assert.ok(pages.get(role)!.includes(`(../${path}#${s.id})`));
        if (zh) assert.ok(pages.get(role)!.includes("## 中文\n"));
        const section = sections[i]!;
        assert.ok(section.startsWith(`<a name="${s.id}"></a>${s.title[lang]}\n`), s.id);
        assert.ok(section.includes(`\`${s.period}\` · \`${zh ? roles[s.role_tag] : s.role_tag}\``), s.id);
        const lines = s.rounds.flatMap(r => [`**${r.name[lang]}**`, ...r.questions[lang].map((q, j) => `${j + 1}. ${q}`)]);
        assert.deepEqual(section.split("\n").filter(line => /^(\*\*|\d+\. )/.test(line)), lines, s.id);
      }
    }
  }
});

test("indexes omit empty regions and sort ranked companies before unlisted slugs", t => {
  const base = workspace(t, readmes);
  for (const slug of ["zoo", "anthropic", "alpha", "openai"]) {
    const data = { ...company, slug, sessions: [{ ...session, id: slug + "-swe-01" }] };
    writeFileSync(join(base, "data/companies", slug + ".yaml"), stringify(data));
  }
  build(base);
  for (const file of readmes) {
    const index = readFileSync(join(base, file), "utf8").split("<!-- AUTO-STATS:START -->")[1]!.split(/^## /m)[0]!;
    assert.deepEqual(index.match(/^### .+$/gm), [file === "README.md" ? "### Global & US" : "### 海外公司"]);
    const slugs = [...index.matchAll(/\/([\w-]+)\.md\)/g)].map(m => m[1]);
    assert.deepEqual(slugs, ["openai", "anthropic", "alpha", "zoo"]);
  }
});

test("README sections are in order and documentation links resolve to files, forms and anchors", () => {
  const issueForm = "https://github.com/open-interview-db/open-interview-db/issues/new?template=";
  for (const file of [...readmes, "CONTRIBUTING.md", "MAINTAINERS.md", "NOTICE.md"]) {
    const source = readFileSync(join(root, file), "utf8");
    const links = [...source.matchAll(/\]\(([^)\n]+)\)/g)].map(match => match[1]!);
    if (readmes.includes(file)) {
      const zh = file === "README.zh-CN.md";
      assert.deepEqual(source.match(/^## .+$/gm), zh
        ? ["## 公司索引", "## 按岗位浏览", "## 补充题目", "## 本地 MCP 服务"]
        : ["## Company index", "## By role", "## Contribute", "## Local MCP server"]);
      for (const link of [issueForm + "submit-question.yml", "data/companies/", "CONTRIBUTING.md",
        "MAINTAINERS.md#adopt-a-company-or-track", "LICENSE-CODE", "LICENSE-CONTENT",
        "NOTICE.md#open-source-attribution-log", "NOTICE.md#removal"]) {
        assert.ok(links.includes(link), `${file} missing ${link}`);
      }
    }
    for (const link of links) {
      const context = `${file} -> ${link}`;
      // Resolve GitHub forms locally. Other external sources can only be checked for URL syntax offline.
      const resolved = link.replace(issueForm, ".github/ISSUE_TEMPLATE/");
      if (/^https?:\/\//.test(resolved)) {
        assert.ok(URL.canParse(resolved), context);
        continue;
      }
      const [target, anchor] = resolved.split("#");
      const path = join(root, target || file);
      assert.ok(existsSync(path), context);
      if (!anchor) continue;
      const page = readFileSync(path, "utf8");
      const headings = [...page.matchAll(/^#{1,6} (.+)$/gm)].map(match => match[1]!.toLowerCase().replaceAll(" ", "-"));
      assert.ok(headings.includes(anchor) || page.includes(`<a name="${anchor}"></a>`), context);
    }
  }
});

test("Markdown punctuation in questions stays literal within a numbered item", t => {
  const base = workspace(t, readmes);
  const en = "Parse a | b and a * b when a < b.";
  writeFileSync(join(base, "data/companies/sample.yaml"), stringify(withRound({ questions: { ...questions, en: [en] } })));
  build(base);
  const page = readFileSync(join(base, "companies/sample.md"), "utf8");
  assert.ok(page.includes("1. Parse a \\| b and a \\* b when a \\< b."));
  assert.ok(unescapeMarkdown(page).includes(en));
});

test("missing markers fail before writes, stale generated logs and roles are removed, notes survive", t => {
  const base = workspace(t, readmes);
  const data = join(base, "data/companies");
  writeFileSync(join(data, "sample.yaml"), stringify(company));
  const other = { ...company, slug: "other", sessions: [{ ...session, id: "other-hr-01", role_tag: "HR" }] };
  writeFileSync(join(data, "other.yaml"), stringify(other));
  writeFileSync(join(base, "README.zh-CN.md"), "# No markers\n");
  assert.throws(() => build(base), /AUTO-STATS/);
  assert.ok(!existsSync(join(base, "companies")));
  cpSync(join(root, "README.zh-CN.md"), join(base, "README.zh-CN.md"));
  build(base);
  const obsolete = ["companies/other.md", "companies/zh/other.md", "by-role/hr.md"];
  for (const file of obsolete) assert.ok(existsSync(join(base, file)));
  const manual = join(base, "by-role/notes.md");
  writeFileSync(manual, "Notes");
  rmSync(join(data, "other.yaml"));
  build(base);
  for (const file of obsolete) assert.ok(!existsSync(join(base, file)));
  assert.equal(readFileSync(manual, "utf8"), "Notes");
  for (const file of readmes) assert.doesNotMatch(readFileSync(join(base, file), "utf8"), /other\.md|by-role\/hr\.md/);
});

test("six-token Jaccard compares individual translations in nested YAML, JSON and Markdown", t => {
  assert.equal(grams("甲乙丙丁戊").size, 0);
  assert.equal(grams("甲乙丙丁戊己庚").size, 2);
  assert.equal(jaccard(grams("ＯＮＥ two, three four five six"), grams("one TWO three four five six")), 1);
  assert.equal(jaccard(grams("甲乙丙丁戊己庚"), grams("乙丙丁戊己庚辛")), 1 / 3);
  const dir = workspace(t);
  const second = {
    en: ["How would you replay a failed webhook?", "Why is the checkout page so slow?"],
    zh: ["失败的回调怎么重试？", "结账页面为什么这么慢？"],
  };
  const input = { ...company, sessions: [{ ...session, rounds: [round, { ...round, questions: second }] }] };
  writeFileSync(join(dir, "data/companies/a.yaml"), stringify(company));
  const bank = withRound({ questions: { zh: [second.zh[0]] } });
  writeFileSync(join(dir, "bank.json"), JSON.stringify({ companies: [bank] }));
  writeFileSync(join(dir, "cases.md"), `## Onsite\n\n**Round 2**\n1. Unrelated text\n2. ${second.en[1]}\n`);
  assert.deepEqual(compare([input], dir), [
    { id: "sample-swe-01/r1/q1", max: 1, file: "data/companies/a.yaml" },
    { id: "sample-swe-01/r2/q1", max: 1, file: "bank.json" },
    { id: "sample-swe-01/r2/q2", max: 1, file: "cases.md" },
  ]);
});

test("overlap scans JSONL note bodies and individual lines from a file or directory, ignoring metadata", t => {
  const dir = workspace(t);
  const path = join(dir, "notes.jsonl");
  const input = withRound({ questions: {
    en: ["How would you replay a failed webhook?", "one two three four five six seven", "How do we detect a stale index?"],
    zh: ["失败的回调怎么重试？", "第二个问题", "怎么判断索引已经过期？"],
  } });
  writeFileSync(path, [
    JSON.stringify({ text: "One unrelated topic", title: "How do we detect a stale index?" }),
    JSON.stringify({ body: "其他轮次和背景信息\n失败的回调怎么重试？\n后续讨论" }),
    JSON.stringify({ content: "two three four\nfive six seven eight" }),
  ].join("\r\n"));
  const expected = [
    { id: "sample-swe-01/r1/q1", max: 1, file: "notes.jsonl" },
    { id: "sample-swe-01/r1/q2", max: 1 / 3, file: "notes.jsonl" },
    { id: "sample-swe-01/r1/q3", max: 0, file: "" },
  ];
  assert.deepEqual(compare([input], path), expected);
  assert.deepEqual(compare([input], dir), expected);
  writeFileSync(path, '{"text":"valid first row"}\n{"text":');
  assert.throws(() => compare([input], path), /notes.jsonl:2: invalid JSON/);
});

test("overlap CLI scans every pair and fails only above the threshold", t => {
  const dir = workspace(t);
  const corpus = loadCorpus();
  const pair = questionPairs(corpus.companies).find(q => grams(q.zh).size)!;
  writeFileSync(join(dir, "case.md"), pair.zh);
  function run(...args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/check-overlap.ts", "--against-dir", dir, ...args],
      { cwd: root, encoding: "utf8" });
  }
  const duplicate = run();
  assert.equal(duplicate.status, 1, duplicate.stderr);
  assert.ok(duplicate.stdout.includes(`FAIL  1.0000  ${pair.id}  case.md`));
  assert.equal(duplicate.stdout.trim().split("\n").length, corpus.question_count);
  assert.equal(run("--threshold", "1").status, 0);
});
