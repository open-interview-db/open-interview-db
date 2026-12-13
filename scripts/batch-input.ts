import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import { isRegion, type Language } from "./model.js";

export interface BatchItem {
  source: string;
  filename: string;
  hash: string;
  note: { text: string; source_lang?: Language; [key: string]: string | undefined };
}

const fields = [
  "id", "slug", "company", "company_en", "company_zh", "sector_en", "sector_zh", "role", "stage", "period", "title", "region", "source_lang",
];
const supported = /\.(md|txt|json|jsonl)$/i;

function* files(dir: string, out?: string): Generator<string> {
  const entries = readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    if (entry.name.startsWith(".") || /^readme/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (path === out) continue;
    if (entry.isDirectory()) yield* files(path, out);
    if (entry.isFile() && supported.test(entry.name)) yield path;
  }
}

function textNote(raw: string) {
  const fieldsFound: Record<string, string> = {};
  const lines = raw.trim().split("\n");
  let index = 0;
  for (const line of lines) {
    const match = line.match(/^([^:：]+)[:：](.*)$/);
    if (!match) break;
    const key = match[1]!.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!fields.includes(key)) break;
    fieldsFound[key] = match[2]!;
    index++;
  }
  return { ...fieldsFound, text: lines.slice(index).join("\n") };
}

function parseJson(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw Error(`${source}: invalid JSON`);
  }
}

function item(value: unknown, source: string, filename: string): BatchItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`${source}: expected an object`);
  const record = value as Record<string, unknown>;
  const body = [record.text, record.body, record.content].find(v => typeof v === "string" && v.trim());
  if (typeof body !== "string") throw Error(`${source}: expected non-empty text, body or content`);

  // Canonical field order and text aliases keep hashes stable when batches are reformatted or reordered.
  const normalize = (s: string) => s.replace(/\r\n?/g, "\n").trim().normalize("NFC");
  const note: BatchItem["note"] = { text: normalize(body) };
  for (const field of fields) {
    const v = record[field];
    if (v === undefined || (v === null && field !== "region" && field !== "source_lang")) continue;
    if (typeof v !== "string" && !(field === "id" && typeof v === "number")) {
      throw Error(`${source}: expected a string for ${field}`);
    }
    let cleaned = normalize(String(v));
    if (field === "region" || field === "source_lang") cleaned = cleaned.toLowerCase();
    if (field === "region" && !isRegion(cleaned)) throw Error(`${source}: expected region to be global, cn or general`);
    if (field === "source_lang" && cleaned !== "en" && cleaned !== "zh") {
      throw Error(`${source}: expected source_lang to be en or zh`);
    }
    if (cleaned) note[field] = cleaned;
  }
  // The filename can be the only clue to the company in a free-form note.
  const context = /\.(md|txt)$/i.test(filename) && !note.slug && !note.company && !note.company_en && !note.company_zh
    ? { filename: normalize(filename), note } : note;
  const hash = createHash("sha256").update(JSON.stringify(context)).digest("hex");
  return { source, filename, note, hash };
}

export function discoverInputs(path: string, out?: string): BatchItem[] {
  if (path === out || (out && path === join(out, "report.json"))) throw Error("Keep batch input separate from output");
  const stat = lstatSync(path);
  if (!stat.isDirectory() && !(stat.isFile() && supported.test(path))) {
    throw Error("Expected a directory or a .md, .txt, .json or .jsonl file");
  }
  const result: BatchItem[] = [];
  for (const file of stat.isDirectory() ? files(path, out) : [path]) {
    const filename = basename(file);
    const source = stat.isDirectory() ? relative(path, file) : filename;
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const extension = extname(file).toLowerCase();
    if (extension === ".json") {
      const rows = parseJson(raw, source);
      if (!Array.isArray(rows)) throw Error(`${source}: expected a JSON array`);
      rows.forEach((row, i) => result.push(item(row, `${source}:${i + 1}`, filename)));
    } else if (extension === ".jsonl") {
      for (const [i, line] of raw.split("\n").entries()) {
        if (!line.trim()) continue;
        const label = `${source}:${i + 1}`;
        result.push(item(parseJson(line, label), label, filename));
      }
    } else {
      result.push(item(textNote(raw), source, filename));
    }
  }
  return result;
}
