import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { root } from "../scripts/model.js";
import { loadCorpus } from "../scripts/validate.js";

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(root, ".test-scaffold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath,
    ["--import", "tsx", join(root, "scripts/scaffold.ts"), ...args], { cwd: dir, encoding: "utf8" });
  return { dir, run };
}

const labels = ["--en", "Example: Labs #1", "--zh", "示例实验室", "--sector-en", "R&D", "--sector-zh", "研发"];
const args = ["--slug", "example-1", ...labels];

test("scaffold writes one valid V3 starter session and preserves existing files", t => {
  const { dir, run } = workspace(t);
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  const file = join(dir, "data/companies/example-1.yaml");
  assert.match(readFileSync(file, "utf8"), /# Starter session template/);
  const corpus = loadCorpus(dir);
  assert.equal(corpus.company_count, 1);
  assert.equal(corpus.session_count, 1);
  assert.equal(corpus.question_count, 1);
  const company = corpus.companies[0]!;
  assert.equal(company.region, "global");
  assert.equal(company.slug, "example-1");
  assert.deepEqual(company.company, { en: "Example: Labs #1", zh: "示例实验室" });
  assert.deepEqual(company.sector, { en: "R&D", zh: "研发" });

  writeFileSync(file, "existing edits");
  const duplicate = run(...args);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /already exists/);
  assert.equal(readFileSync(file, "utf8"), "existing edits");
});

test("scaffold validates the region before writing and places it after the slug", t => {
  const { dir, run } = workspace(t);
  const invalid = run(...args, "--region", "asia");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--region.*global.*cn.*general/);
  assert.deepEqual(readdirSync(dir), []);
  const result = run(...args, "--region", "cn");
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(join(dir, "data/companies/example-1.yaml"), "utf8"), /slug: example-1\nregion: cn\n/);
  assert.equal(loadCorpus(dir).companies[0]!.region, "cn");
});

test("scaffold rejects invalid slugs and metadata before writing", t => {
  const { dir, run } = workspace(t);
  for (const slug of ["../escape", "Uppercase", "double--dash"]) {
    const result = run("--slug", slug, ...labels);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /slug/);
  }
  const invalid = run(...args.slice(0, -1), "研发\n服务");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /sector\/zh/);
  assert.deepEqual(readdirSync(dir), []);
});

test("scaffold prints usage for missing arguments and supports --help", t => {
  const { dir, run } = workspace(t);
  const usage = /Usage: npm run scaffold -- --slug .*--en .*--zh .*--sector-en .*--sector-zh/;
  const missing = run(...args.slice(0, -2));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, usage);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, usage);
  assert.deepEqual(readdirSync(dir), []);
});
