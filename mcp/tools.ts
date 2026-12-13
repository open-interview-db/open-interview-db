import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Ajv } from "ajv";
import { languages, questionCount, regions, roles, type CompanyFile, type Language, type Region, type Session } from "../scripts/model.js";
import { periodPattern } from "../scripts/validate.js";

type Filters = Partial<Pick<Session, "role_tag" | "period">> & { lang?: Language | "both" };
type RegionFilter = { region?: Region };
type Search = Filters & RegionFilter & { query: string; company?: string; limit?: number };

function matches(s: Session, { role_tag, period }: Filters) {
  return (!role_tag || s.role_tag === role_tag) && (!period || s.period === period);
}

function localize<T>(value: Record<Language, T>, lang: Filters["lang"]) {
  if (lang === "en") return { en: value.en };
  if (lang === "zh") return { zh: value.zh };
  return value;
}

function metadata({ slug, region, company, sector }: CompanyFile, lang: Filters["lang"]) {
  return { slug, region, company: localize(company, lang), sector: localize(sector, lang) };
}

function project({ title, rounds, ...session }: Session, lang: Filters["lang"]) {
  return {
    ...session, title: localize(title, lang),
    rounds: rounds.map(({ name, questions }) => ({
      name: localize(name, lang), questions: localize(questions, lang),
    })),
  };
}

export function listCompanies(companies: CompanyFile[], { region }: RegionFilter = {}) {
  if (region) companies = companies.filter(c => c.region === region);
  return {
    total: companies.length,
    companies: companies.map(({ sessions, ...company }) => ({
      ...company, session_count: sessions.length, question_count: questionCount(sessions),
    })),
  };
}

export function getCompanySessions(companies: CompanyFile[], args: Filters & { slug: string }) {
  const company = companies.find(c => c.slug === args.slug);
  if (!company) throw Error(`Unknown company: ${args.slug}`);
  const sessions = company.sessions.filter(s => matches(s, args)).map(s => project(s, args.lang));
  return { ...metadata(company, args.lang), total: sessions.length, sessions };
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[-_]+/g, " ").trim();

export function searchSessions(companies: CompanyFile[], args: Search) {
  const terms = normalize(args.query).split(/\s+/).filter(Boolean);
  if (!terms.length) throw Error("Search query must contain a word or character");
  const companyFilter = args.company && normalize(args.company);
  const selected = languages.filter(lang => !args.lang || args.lang === "both" || args.lang === lang);
  const found = companies.flatMap(c => {
    if (args.region && c.region !== args.region) return [];
    if (args.company && ![c.slug, c.company.en, c.company.zh].some(name => normalize(name) === companyFilter)) return [];
    return c.sessions.filter(s => {
      if (!matches(s, args)) return false;
      const haystack = normalize([
        c.slug, s.id, s.role_tag, s.period,
        ...selected.flatMap(lang => [
          c.company[lang], c.sector[lang], s.title[lang], lang === "zh" ? roles[s.role_tag] : "",
          ...s.rounds.flatMap(r => [r.name[lang], ...r.questions[lang]]),
        ]),
      ].join(" "));
      return terms.every(term => haystack.includes(term));
    }).map(s => ({ company: c, session: s }));
  });
  const results = found.slice(0, args.limit ?? 10).map(({ company, session }) => ({
    ...metadata(company, args.lang), ...project(session, args.lang),
  }));
  return { total: found.length, results };
}

// Publish and enforce the same argument schemas.
const ajv = new Ajv({ allErrors: true });
const text = { type: "string", pattern: "\\S" };
const region = { type: "string", enum: Object.keys(regions) };
const filters = {
  role_tag: { type: "string", enum: Object.keys(roles) },
  period: { type: "string", pattern: periodPattern },
  lang: { type: "string", enum: [...languages, "both"], default: "both" },
};

function tool<T>(
  name: string, description: string, properties: Record<string, object>, required: string[],
  handler: (companies: CompanyFile[], args: T) => Record<string, unknown>,
) {
  const inputSchema: Tool["inputSchema"] = { type: "object", properties, required, additionalProperties: false };
  const valid = ajv.compile<T>(inputSchema);
  const definition: Tool = {
    name, description, inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
  return {
    definition,
    run(companies: CompanyFile[], args: unknown) {
      if (!valid(args)) throw Error(`Invalid ${name} arguments: ${ajv.errorsText(valid.errors)}`);
      return handler(companies, args);
    },
  };
}

const tools = [
  tool("list_companies", "List companies and industry groups with slugs, sectors, session counts and question counts.",
    { region }, [], listCompanies),
  tool("get_company_sessions", "Read complete practice sessions by company slug. Filter by role tag and hiring period.",
    { slug: text, ...filters }, ["slug"], getCompanySessions),
  tool("search_sessions", "Find sessions matching all query terms across rounds and metadata in the selected language(s). Filter by company slug or name.", {
    query: text, company: text, region, ...filters,
    limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
  }, ["query"], searchSessions),
];

export const definitions = tools.map(t => t.definition);

export function callTool(companies: CompanyFile[], name: string, args: unknown = {}) {
  const tool = tools.find(t => t.definition.name === name);
  if (!tool) throw Error(`Unknown tool: ${name}`);
  return tool.run(companies, args);
}
