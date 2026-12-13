import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { parseAllDocuments } from "yaml";
import { discoverInputs } from "./batch-input.js";
import { isMain, questionPairs, type CompanyFile } from "./model.js";
import { loadCorpus } from "./validate.js";

const usage = "Usage: npm run check-overlap -- --against-dir <DIR_OR_FILE> [--threshold 0.25]";

export function ngrams(text: string, n: 3 | 6, keepShort = false): Set<string> {
  // A Han character is one token. A run of Latin letters or digits is one token.
  const tokens = text.normalize("NFKC").toLowerCase()
    .match(/\p{Script=Han}|[\p{Script=Latin}\p{Number}]+/gu) ?? [];
  const result = new Set<string>();
  if (keepShort && tokens.length && tokens.length < n) result.add(tokens.join(" "));
  for (let i = 0; i + n <= tokens.length; i++) result.add(tokens.slice(i, i + n).join(" "));
  return result;
}

export function grams(text: string) {
  return ngrams(text, 6);
}

export function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  if (a.size > b.size) return jaccard(b, a);
  let common = 0;
  for (const gram of a) if (b.has(gram)) common++;
  return common / (a.size + b.size - common);
}

// Compare each translation separately so metadata and the other language cannot dilute a match.
function samples(value: unknown): Set<string>[] {
  if (typeof value === "string") return [grams(value)];
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(samples);
  if ("questions" in value) return samples(value.questions);
  if ("rounds" in value) return samples(value.rounds);
  if ("sessions" in value) return samples(value.sessions);
  if ("companies" in value) return samples(value.companies);
  const fields = Object.entries(value);
  const bilingual = fields.filter(([key]) => key === "en" || key === "zh");
  return (bilingual.length ? bilingual : fields).flatMap(([, child]) => samples(child));
}

function records(path: string): unknown[] {
  const ext = extname(path).toLowerCase();
  if (ext === ".jsonl") {
    // Match the batch gate: compare the full note and each line, excluding metadata.
    return discoverInputs(path).flatMap(({ note: { text } }) => [...new Set([text, ...text.split("\n")])]);
  }
  const source = readFileSync(path, "utf8");
  if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
    const cells = source.split(/\r?\n/).flatMap(line =>
      line.replace(/^\s*(?:\d+[.)]|[-*+])\s+/, "").split(/(?<!\\)\|/));
    return [source, ...source.split(/^#{1,6}[ \t]+[^\n]*$/m), ...cells];
  }
  return ext === ".json" ? [JSON.parse(source)] :
    parseAllDocuments(source, { prettyErrors: false }).map(doc => {
      if (doc.errors.length) throw doc.errors[0];
      return doc.toJS({ maxAliasCount: 0 });
    });
}

export function compare(companies: CompanyFile[], dir: string) {
  const results = questionPairs(companies).map(({ id, en, zh }) =>
    ({ id, sets: [grams(en), grams(zh)], max: 0, file: "" }));
  // Only pairs sharing at least one six-gram can have nonzero Jaccard similarity.
  const index = new Map<string, typeof results>();
  for (const result of results) {
    for (const set of result.sets) {
      for (const gram of set) {
        const list = index.get(gram) ?? [];
        list.push(result);
        index.set(gram, list);
      }
    }
  }
  const single = lstatSync(dir).isFile();
  const files = single ? [dir] : readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(jsonl?|md|markdown|txt|ya?ml)$/i.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)).sort();
  let usable = false;
  for (const path of files) {
    try {
      for (const record of records(path)) {
        for (const sample of samples(record)) {
          if (!sample.size) continue;
          usable = true;
          const candidates = new Set(Array.from(sample).flatMap(gram => index.get(gram) ?? []));
          for (const result of candidates) {
            for (const set of result.sets) {
              const score = jaccard(set, sample);
              if (score > result.max) {
                result.max = score;
                result.file = single ? basename(path) : relative(dir, path);
              }
            }
          }
        }
      }
    } catch (error) {
      throw Error(`${path}: ${error}`);
    }
  }
  if (!usable) throw Error("No comparable JSON, JSONL, Markdown, text or YAML with at least six tokens");
  return results.map(({ id, max, file }) => ({ id, max, file }));
}

function main() {
  const { values } = parseArgs({ options: {
    "against-dir": { type: "string" }, threshold: { type: "string", default: "0.25" },
    help: { type: "boolean", short: "h" },
  } });
  const dir = values["against-dir"];
  if (values.help) return console.log(usage);
  if (!dir) throw Error("Expected --against-dir");
  const threshold = Number(values.threshold);
  if (!values.threshold.trim() || !(threshold >= 0 && threshold <= 1)) throw Error("Expected --threshold between 0 and 1");
  for (const { id, max, file } of compare(loadCorpus().companies, dir)) {
    const failed = max > threshold;
    console.log(`${failed ? "FAIL" : "PASS"}  ${max.toFixed(4)}  ${id}  ${file || "-"}`);
    if (failed) process.exitCode = 1;
  }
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
