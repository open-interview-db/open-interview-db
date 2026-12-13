import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { Document, parseDocument } from "yaml";
import { jaccard, ngrams } from "./check-overlap.js";
import { isRegion, languages, type CompanyFile, type Language, type Region, type Session } from "./model.js";
import { safetyIssues, validateCompany, validateRepository } from "./validate.js";

export interface Draft {
  company_en: string;
  company_zh: string;
  slug: string;
  region: Region;
  sector_en: string;
  sector_zh: string;
  session: Session;
}

export function companyOf(d: Draft): CompanyFile {
  return {
    company: { en: d.company_en, zh: d.company_zh }, slug: d.slug, region: d.region,
    sector: { en: d.sector_en, zh: d.sector_zh }, sessions: [d.session],
  };
}

type Parsed = { draft: Draft } | { skip: string } | { errors: string[] };
const companyFields = ["slug", "region", "company_en", "company_zh", "sector_en", "sector_zh"] as const;

// Use the same validation path for model responses and files read back during apply.
export function parseDraft(raw: string, metadata: Record<string, string | undefined> = {}, fallbackRegion?: Region): Parsed {
  const doc = parseDocument(raw, { prettyErrors: false });
  const errors = [...doc.errors, ...doc.warnings].map(e => `Invalid YAML: ${e.message} at offset ${e.pos[0]}`);
  if (errors.length) return { errors };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return { errors: ["YAML aliases are not allowed"] };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { errors: ["Expected one YAML object"] };
  if ("skip" in value && value.skip === true && Object.keys(value).every(k => k === "skip" || k === "reason")) {
    const reason = "reason" in value && typeof value.reason === "string" ? value.reason : "";
    return { skip: reason.trim() || "No concrete interview topics" };
  }

  const fields = [...companyFields, "session"];
  if (Object.keys(value).some(k => !fields.includes(k))) errors.push(`Only these fields are allowed: ${fields.join(", ")}`);
  // The wrapper is untrusted until the entire single-session company passes the V3 schema.
  const draft = value as Draft;
  const originalSlug = draft.slug;
  for (const key of companyFields) {
    const override = metadata[key];
    if (override === undefined) continue;
    if (key === "region") {
      if (!isRegion(override)) return { errors: ["Invalid region override"] };
      draft.region = override;
    } else draft[key] = override;
  }
  if (draft.region === undefined && fallbackRegion) draft.region = fallbackRegion;
  const id = draft.session?.id;
  if (metadata.slug && typeof originalSlug === "string" && typeof id === "string" &&
      id.startsWith(originalSlug + "-") && !id.startsWith(metadata.slug + "-")) {
    draft.session.id = metadata.slug + id.slice(originalSlug.length);
  }
  errors.push(...validateCompany(companyOf(draft)));
  if (!errors.length) errors.push(...safetyIssues(raw));
  if (draft.slug === "company-slug" || draft.company_en === "Company name") errors.push("Replace template company metadata");
  const decoded = JSON.stringify(value).normalize("NFKC").replace(/\p{Cf}/gu, "");
  if (/(?:https?:\/\/|www\.)/iu.test(decoded)) errors.push("Remove URLs");
  const phone = /(?:\+\d{1,3}[- .]?\(?\d{2,4}\)?[- .]?\d{3,4}[- .]?\d{4}|(?<!\d)1[3-9]\d{9}|\(?\d{3}\)?[- .]\d{3}[- .]\d{4})(?!\d)/u;
  if (phone.test(decoded)) errors.push("Remove phone numbers");
  return errors.length ? { errors } : { draft };
}

export type State = Record<string,
  { status: "ok"; draft: string; digest: string; maxOverlap: number; sourceLang?: Language }
  | { status: "skipped"; sourceLang?: Language } | { status: "failed" }>;

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function rejectLinks(...paths: string[]) {
  for (const path of paths) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error(`Unexpected symbolic link: ${path}`);
  }
}

const sha256 = /^[a-f0-9]{64}$/;

export function readState(file: string): State {
  rejectLinks(dirname(file), join(dirname(file), "drafts"), file);
  if (!existsSync(file)) return {};
  try {
    const state: State = JSON.parse(readFileSync(file, "utf8"));
    if (state && typeof state === "object" && !Array.isArray(state) && Object.entries(state).every(([hash, entry]) => {
      if (!sha256.test(hash)) return false;
      if (entry.status === "failed") return true;
      if (entry.sourceLang !== undefined && !languages.includes(entry.sourceLang)) return false;
      if (entry.status !== "ok") return entry.status === "skipped";
      return typeof entry.digest === "string" && sha256.test(entry.digest)
        && typeof entry.maxOverlap === "number" && entry.maxOverlap >= 0 && entry.maxOverlap <= 1
        && typeof entry.draft === "string" && entry.draft === join("drafts", basename(dirname(entry.draft)), hash + ".yaml");
    })) return state;
  } catch {
    // JSON parser errors may contain local file contents. Do not overwrite a broken checkpoint.
  }
  throw Error(`Invalid batch state: ${file}`);
}

export function writeAtomic(path: string, content: string, mode = 0o600) {
  rejectLinks(dirname(path), path);
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readDrafts(out: string, state: State, threshold: number, existing: Map<string, CompanyFile>) {
  const dir = join(out, "drafts");
  rejectLinks(dir);
  const groups = new Map<string, Draft[]>();
  if (!existsSync(dir)) return groups;
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile() && /\.ya?ml$/i.test(f.name))
    .map(f => join(f.parentPath, f.name)).sort();
  for (const file of files) {
    const label = relative(out, file);
    const key = basename(file, extname(file));
    const entry = Object.hasOwn(state, key) ? state[key] : undefined;
    // A forced rewrite can skip a note, fail, or change its company. Ignore superseded files.
    if (entry && (entry.status !== "ok" || entry.draft !== label)) continue;
    const raw = readFileSync(file, "utf8");
    const parsed = parseDraft(raw, {}, existing.get(basename(dirname(file)))?.region);
    if ("errors" in parsed) {
      throw Error(`${label}: ${parsed.errors.join("\n")} Re-run batch-draft with --force to regenerate the draft.`);
    }
    if ("skip" in parsed) throw Error(`${label}: expected a session draft`);
    if (basename(dirname(file)) !== parsed.draft.slug) throw Error(`${label}: draft directory must match its slug`);
    if (!entry) throw Error(`${label}: missing overlap check. Reprocess the note before applying.`);
    if (entry.digest !== digest(raw) || entry.maxOverlap > threshold) {
      throw Error(`${label}: draft changed or exceeds the overlap limit. Recheck with --force before applying.`);
    }
    const { draft } = parsed;
    const group = groups.get(draft.slug) ?? [];
    group.push(draft);
    groups.set(draft.slug, group);
  }
  return groups;
}

interface Change {
  path: string;
  before?: string;
  after: string;
  mode: number;
}

// Keep languages separate. Union per-question grams so order and round boundaries do not matter.
function questionSets(session: Session) {
  return languages.map(lang => {
    const questions = session.rounds.flatMap(r => r.questions[lang]);
    // A question shorter than the window contributes its whole normalized phrase.
    const collect = (n: 3 | 6) => new Set(questions.flatMap(q => [...ngrams(q, n, true)]));
    return { three: collect(3), six: collect(6) };
  });
}

function duplicate(a: ReturnType<typeof questionSets>, b: ReturnType<typeof questionSets>) {
  return a.some(({ three, six }, i) => jaccard(three, b[i]!.three) >= 0.45 || jaccard(six, b[i]!.six) >= 0.35);
}

export function applyDrafts(base: string, out: string, state: State, threshold: number) {
  const dir = join(base, "data/companies");
  rejectLinks(join(base, "data"), dir);
  const populated = existsSync(dir) && readdirSync(dir).some(name => /\.ya?ml$/i.test(name));
  const companies = populated ? validateRepository(base).companies : [];

  const existing = new Map(companies.map(c => [c.slug, c]));
  const groups = readDrafts(out, state, threshold, existing);

  // IDs are unique repository-wide, including when one company slug prefixes another.
  const last = new Map<string, bigint>();
  for (const { sessions } of companies) {
    for (const { id } of sessions) {
      const match = id.match(/^(.+)-(\d+)$/);
      if (match && BigInt(match[2]!) > (last.get(match[1]!) ?? 0n)) last.set(match[1]!, BigInt(match[2]!));
    }
  }

  const changes: Change[] = [];
  let added = 0;
  let duplicates = 0;
  for (const [slug, drafts] of groups) {
    const path = join(dir, slug + ".yaml");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw Error(`Expected a regular file: ${path}`);
    const before = stat ? readFileSync(path, "utf8") : undefined;
    const current = existing.get(slug);
    if (!current && drafts.some(d => d.region !== drafts[0]!.region)) {
      throw Error(`${slug}: conflicting region values for a new company. Resolve the drafts before applying.`);
    }
    const company = current ?? { ...companyOf(drafts[0]!), sessions: [] };
    // Retain existing comments, quoted scalars, metadata and session order.
    const doc = before === undefined ? new Document(company) : parseDocument(before);
    const count = company.sessions.length;
    const seen = company.sessions.map(questionSets);
    for (const { session } of drafts) {
      const sets = questionSets(session);
      if (seen.some(previous => duplicate(sets, previous))) {
        duplicates++;
        continue;
      }
      seen.push(sets);
      const { id, ...content } = session;
      const role = session.role_tag === "AI/ML" ? "ml" : session.role_tag.toLowerCase();
      const prefix = `${slug}-${role}`;
      const next = (last.get(prefix) ?? 0n) + 1n;
      last.set(prefix, next);
      const appended = { id: `${prefix}-${String(next).padStart(2, "0")}`, ...content };
      company.sessions.push(appended);
      doc.addIn(["sessions"], appended);
    }
    if (company.sessions.length === count) continue;
    added += company.sessions.length - count;
    const after = doc.toString({ lineWidth: 0 });
    const errors = [...validateCompany(company, path), ...safetyIssues(after)];
    if (errors.length) throw Error(`${slug}: ${errors.join("\n")}`);
    changes.push({ path, before, after, mode: stat ? stat.mode & 0o777 : 0o644 });
  }

  const written: Change[] = [];
  try {
    for (const change of changes) {
      writeAtomic(change.path, change.after, change.mode);
      written.push(change);
    }
    const corpus = validateRepository(base);
    return { added, duplicates, corpus };
  } catch (error) {
    for (const { path, before, mode } of written.reverse()) {
      if (before === undefined) rmSync(path);
      else writeAtomic(path, before, mode);
    }
    throw error;
  }
}
