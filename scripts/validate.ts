import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Ajv } from "ajv";
import { parse } from "yaml";
import { isMain, languages, questionCount, questionPairs, root, type CompanyFile, type Corpus } from "./model.js";

const schema = JSON.parse(readFileSync(join(root, "schema/company-file.schema.json"), "utf8"));
export const periodPattern: string = schema.definitions.session.properties.period.pattern;
const isCompany = new Ajv({ allErrors: true }).compile<CompanyFile>(schema);

const forbidden = [
  [/\b(?:TBD|TODO|FIXME|lorem ipsum)\b|\.{3}|(?<!等)待(?:定|补充|完善|填写)|此处省略/iu, "placeholder"],
  [/[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)+/iu, "email address"],
  [/\bN[.\s-]*D[.\s-]*As?\b|non[-\s]?disclosure|保密协议|保密协定|签署保密|受保密约束/iu, "NDA mention"],
  [/(?<![\w-])(?:1point3acres\.com|interviewcoder\.co|interviewdb\.io|darkinterview\.com|showoffer\.io)(?![\w-])/iu, "forbidden source domain"],
] as const;

export function safetyIssues(text: string) {
  const normalized = text.normalize("NFKC").replace(/\p{Cf}/gu, "").replaceAll("。", ".");
  return forbidden.filter(([pattern]) => pattern.test(normalized)).map(([, reason]) => reason);
}

const sentences = {
  en: new Intl.Segmenter("en", { granularity: "sentence" }),
  zh: new Intl.Segmenter("zh", { granularity: "sentence" }),
};

const cjk = /[\u3400-\u9fff]/u;

export function validateCompany(value: unknown, file?: string): string[] {
  if (!isCompany(value)) {
    return (isCompany.errors ?? []).map(e =>
      `${e.instancePath || "/"} ${e.message}${e.params.additionalProperty ? " " + e.params.additionalProperty : ""}`);
  }
  const issues: string[] = [];
  function checkText(text: string, path: string) {
    for (const reason of safetyIssues(text)) issues.push(`${path}: ${reason}`);
    if (!text.replace(/\p{Cf}/gu, "").trim() || /[\r\n\u2028\u2029]/u.test(text)) {
      issues.push(`${path}: expected one non-empty line`);
    }
  }
  if (file && basename(file) !== value.slug + ".yaml") issues.push(`expected filename ${value.slug}.yaml`);
  const ids = new Set<string>();
  checkText(value.slug, "/slug");
  for (const lang of languages) {
    checkText(value.company[lang], "/company/" + lang);
    checkText(value.sector[lang], "/sector/" + lang);
  }
  for (const session of value.sessions) {
    const { id, title, rounds } = session;
    if (ids.has(id)) issues.push(`duplicate session id ${id}`);
    ids.add(id);
    if (!id.startsWith(value.slug + "-")) issues.push(`${id}: expected ID prefix ${value.slug}-`);
    checkText(id, "session id");
    for (const lang of languages) checkText(title[lang], `${id}/title/${lang}`);
    for (const [r, { name, questions }] of rounds.entries()) {
      const path = `${id}/rounds/${r}`;
      if (questions.en.length !== questions.zh.length) {
        issues.push(`${path}: mismatched question counts (en=${questions.en.length}, zh=${questions.zh.length})`);
      }
      for (const lang of languages) {
        checkText(name[lang], `${path}/name/${lang}`);
        for (const [q, text] of questions[lang].entries()) {
          const key = `${path}/questions/${lang}/${q}`;
          checkText(text, key);
          // Ajv counts Unicode code points. Also cap JS length, including surrogate pairs.
          const max = lang === "en" ? 300 : 160;
          if (text.length > max) issues.push(`${key}: must be at most ${max} characters`);
          if (lang === "en") {
            if (!/[a-z]/i.test(text)) issues.push(`${key}: missing en text`);
            if (cjk.test(text)) issues.push(`${key}: English question contains CJK characters`);
          } else if (!cjk.test(text) || !/\p{Script=Han}/u.test(text)) {
            issues.push(`${key}: Chinese question must contain CJK characters`);
          }
          if ([...sentences[lang].segment(text)].length > 2) issues.push(`${key}: use 1–2 sentences`);
        }
      }
    }
  }
  return issues;
}

export function loadCorpus(base = root): Corpus {
  const dir = join(base, "data/companies");
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && /\.ya?ml$/i.test(f.name)).map(f => f.name).sort();
  if (!files.length) throw Error("No company files in data/companies");
  const issues: string[] = [];
  const companies: CompanyFile[] = [];
  const slugs = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const file of files) {
    try {
      const raw = readFileSync(join(dir, file), "utf8");
      const value: unknown = parse(raw, { maxAliasCount: 0, prettyErrors: false });
      const errors = validateCompany(value, file);
      // Check comments as well as decoded strings, including escaped Unicode.
      if (!errors.length) errors.push(...safetyIssues(raw));
      issues.push(...errors.map(error => `${file}: ${error}`));
      if (!isCompany(value)) continue;
      function register(seen: Map<string, string>, key: string, label: string) {
        const first = seen.get(key);
        if (first && first !== file) issues.push(`${file}: duplicate ${label} ${key} (also in ${first})`);
        seen.set(key, file);
      }
      register(slugs, value.slug, "slug");
      for (const session of value.sessions) register(ids, session.id, "session id");
      companies.push(value);
    } catch (error) {
      issues.push(`${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (issues.length) throw Error(issues.join("\n"));
  // Files are sorted by slug. Preserve the interview order chosen by each contributor.
  const sessions = companies.flatMap(c => c.sessions);
  return { company_count: companies.length, session_count: sessions.length, question_count: questionCount(sessions), companies };
}

export { loadCorpus as validateRepository };

if (isMain(import.meta)) {
  try {
    const corpus = loadCorpus();
    const pairs = questionPairs(corpus.companies);
    const lengths = languages.map(lang => Math.max(...pairs.map(q => q[lang].length)));
    console.log(`Validated ${corpus.company_count} companies/groups, ${corpus.session_count} sessions and ${corpus.question_count} bilingual questions. Max lengths (EN/ZH): ${lengths.join("/")} characters.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
