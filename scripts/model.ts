import { fileURLToPath, pathToFileURL } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));

export function isMain(meta: ImportMeta) {
  return meta.main ?? (process.argv[1] != null && pathToFileURL(process.argv[1]).href === meta.url);
}

export const regions = {
  global: { en: "Global & US", zh: "海外公司" },
  cn: { en: "China tech & AI", zh: "中国公司" },
  general: { en: "Industry & cross-company", zh: "通用行业与跨公司岗位" },
} as const;
export type Region = keyof typeof regions;

export function isRegion(value: string): value is Region {
  return Object.keys(regions).includes(value);
}

export const roles = {
  SWE: "软件工程", "AI/ML": "人工智能与机器学习", Frontend: "前端", Data: "数据", PM: "产品经理",
  Behavioral: "行为面试", Consulting: "咨询", Finance: "金融", Sales: "销售", HR: "人力资源",
};
export const languages = ["en", "zh"] as const;
export type Language = typeof languages[number];
type Bilingual<T> = Record<Language, T>;

export interface Round {
  name: Bilingual<string>;
  questions: Bilingual<string[]>;
}

export interface Session {
  id: string;
  role_tag: keyof typeof roles;
  period: string;
  title: Bilingual<string>;
  rounds: Round[];
}

export interface CompanyFile {
  company: Bilingual<string>;
  slug: string;
  region: Region;
  sector: Bilingual<string>;
  sessions: Session[];
}

export interface Corpus {
  company_count: number;
  session_count: number;
  question_count: number;
  companies: CompanyFile[];
}

export function questionCount(sessions: Session[]) {
  let count = 0;
  for (const { rounds } of sessions) {
    for (const { questions } of rounds) count += questions.en.length;
  }
  return count;
}

// Round and question positions are one-based within a stable session anchor.
export function questionPairs(companies: CompanyFile[]) {
  const pairs: { id: string; en: string; zh: string }[] = [];
  for (const session of companies.flatMap(c => c.sessions)) {
    for (const [r, { questions }] of session.rounds.entries()) {
      for (const [q, en] of questions.en.entries()) {
        pairs.push({ id: `${session.id}/r${r + 1}/q${q + 1}`, en, zh: questions.zh[q]! });
      }
    }
  }
  return pairs;
}
