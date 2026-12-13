import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { isMain, isRegion, type CompanyFile } from "./model.js";
import { validateCompany } from "./validate.js";

const usage = 'Usage: npm run scaffold -- --slug <slug> --en "<Company EN>" --zh "<公司中文>" --sector-en "<Sector EN>" --sector-zh "<领域中文>" [--region <global|cn|general>]';

function main() {
  const { values } = parseArgs({ options: {
    slug: { type: "string" }, en: { type: "string" }, zh: { type: "string" },
    "sector-en": { type: "string" }, "sector-zh": { type: "string" },
    region: { type: "string", default: "global" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) return console.log(usage);
  const { slug, en, zh, "sector-en": sectorEn, "sector-zh": sectorZh } = values;
  if (!slug || !en || !zh || !sectorEn || !sectorZh) throw Error("All five fields are required.");

  const { region } = values;
  if (!isRegion(region)) throw Error("Expected --region to be global, cn or general.");

  const company: CompanyFile = {
    company: { en, zh }, slug, region, sector: { en: sectorEn, zh: sectorZh },
    sessions: [{
      id: `${slug}-swe-01`, role_tag: "SWE", period: "2026 Q1",
      title: { en: "Starter session · Backend Engineer", zh: "示例场次 · 后端工程师" },
      rounds: [{
        name: { en: "Technical screen", zh: "技术初面" },
        questions: {
          en: ["How would you prevent a retried request from creating a second order?"],
          zh: ["请求重试时，如何避免重复下单？"],
        },
      }],
    }],
  };
  const issues = validateCompany(company);
  if (issues.some(issue => issue.startsWith("/slug "))) {
    throw Error("Invalid slug. Use lowercase letters and digits separated by single hyphens, e.g. example-pay.");
  }
  if (issues.length) throw Error(issues.join("\n"));

  const dir = "data/companies";
  const file = join(dir, `${slug}.yaml`);
  const header = "# Starter session template. Replace the example before opening a PR. / 提交前请替换示例场次。\n";
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(file, header + stringify(company, { lineWidth: 0 }), { flag: "wx" });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw Error(`${file} already exists. Append a session to it instead.`);
    }
    throw error;
  }
  console.log(`Created ${file}. Replace the starter session, then run npm run check.`);
}

if (isMain(import.meta)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(usage);
    process.exitCode = 1;
  }
}
