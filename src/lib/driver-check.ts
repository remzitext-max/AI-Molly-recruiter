// Driver check bot: when a recruiter posts a driver card (photos of the license and
// medical card, the card text as the caption, then the MVR and PSP as PDFs) in a
// group set in Settings, the bot answers the card with what Safety (Steve) will ask
// about: missing card fields, red flags under Safety's rules, and what to finish
// before tagging Safety. It never approves or declines a driver: only Safety does.
// Files are read and dropped; only Telegram's file ids and the card text are kept.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Prisma } from "@prisma/client";
import { config } from "./config";
import { db } from "./db";
import { enqueue } from "./jobs/queue";
import { log } from "./redact";
import { getSettings } from "./settings";
import { providerFetch } from "../adapters/live/http";

const run = promisify(execFile);
const LLM_URL = "https://api.telnyx.com/v2/ai/openai/chat/completions";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const model = () => process.env.TELNYX_CHECK_MODEL || process.env.TELNYX_VISION_MODEL || "moonshotai/Kimi-K2.6";
/** Groq's free tier reads the documents when GROQ_API_KEY is set (Remzi: the bot must not spend Telnyx money). */
const groqModel = () => process.env.GROQ_CHECK_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct";
/** Groq takes at most 5 images in one request. */
export const MAX_PHOTOS = () => (process.env.GROQ_API_KEY ? 5 : 6);
const tgApi = (method: string) => `https://api.telegram.org/bot${config.telegram.botToken}/${method}`;

// ---------- card text ----------

export type CardFields = Partial<Record<
  "recruiter" | "type" | "name" | "nationality" | "auth" | "state" | "cdlState" | "cdlType" | "homeTime" | "experience" | "amazon" | "payment" | "miles" | "night" | "english" | "ready" | "note" | "phone" | "milesDay",
  string
>>;

// Normalized label (letters only, lowercase) -> field. Order matters: the first match wins.
const LABELS: [RegExp, keyof CardFields][] = [
  [/recruiter/, "recruiter"],
  [/drivertype/, "type"],
  [/drivername|^(full)?name$/, "name"],
  [/nationality|la+ng?uage/, "nationality"],
  [/greencard|workauth|citizen|legal/, "auth"],
  [/cdlstate/, "cdlState"],
  [/cdltype|domicil/, "cdlType"],
  [/^state$/, "state"],
  [/hometime/, "homeTime"],
  [/amazon/, "amazon"],
  [/experience/, "experience"],
  [/payment|pay$/, "payment"],
  // Steve's card format has "Miles Per Day": a daily number, never the weekly "Can drive".
  [/perday|daily/, "milesDay"],
  [/candrive|miles/, "miles"],
  [/night/, "night"],
  [/english/, "english"],
  [/ready/, "ready"],
  [/^note/, "note"],
  [/phone/, "phone"],
];

/** The labelled lines of a recruiter's driver card ("🗒Driver name: Mobley, Takhai A"). */
export function parseDriverCard(text: string): CardFields {
  const out: CardFields = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const key = line.slice(0, i).toLowerCase().replace(/[^a-z]/g, "");
    const value = line.slice(i + 1).trim();
    const hit = LABELS.find(([re]) => re.test(key));
    if (hit && !(hit[1] in out)) out[hit[1]] = value;
  }
  return out;
}

export function isDriverCard(text: string): boolean {
  const f = parseDriverCard(text);
  // Recruiters' card (Recruiter / CDL state / Experience) or Steve's minimum card
  // (Name, Phone, Payment Type, Miles Per Day, Legal Status...).
  return "name" in f && ("recruiter" in f || "cdlState" in f || "experience" in f || "milesDay" in f || ("phone" in f && ("payment" in f || "auth" in f)));
}

/** "3 YEARS", "2.5 yrs", "1 year 6 months", "18 months" -> years; null when no number. */
export function experienceYears(v: string | undefined): number | null {
  if (!v) return null;
  const y = v.match(/(\d+(?:[.,]\d+)?)\s*(?:\+\s*)?(?:years?|yrs?|y\b)/i);
  const m = v.match(/(\d+)\s*(?:months?|mos?|m\b)/i);
  if (!y && !m) {
    const bare = v.match(/^\s*(\d+(?:[.,]\d+)?)\s*$/);
    return bare ? Number(bare[1].replace(",", ".")) : null;
  }
  return (y ? Number(y[1].replace(",", ".")) : 0) + (m ? Number(m[1]) / 12 : 0);
}

/** The driver's last name from the card ("Mobley, Takhai A" -> mobley; "Takhai Mobley" -> mobley). */
const nameTokens = (s: string) => s.toLowerCase().normalize("NFD").replace(/[^a-z' -]/g, " ").split(/[\s-]+/).map((t) => t.replace(/'/g, "")).filter((t) => t.length >= 3);
function oneEditApart(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 5) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** A file name / caption names this driver: the last name (one typo allowed, "SHEIME" for Sheimo), or two of the name's words. */
export function namesDriver(driverName: string | null | undefined, text: string): boolean {
  const ln = lastName(driverName);
  if (!driverName || !ln) return false;
  const hay = nameTokens(text);
  const hit = (t: string) => hay.some((h) => oneEditApart(t, h));
  if (hit(ln)) return true;
  const words = [...new Set(nameTokens(driverName))];
  return words.length >= 2 && words.filter(hit).length >= 2;
}

/** The MVR/PSP belongs to this card: posted as a reply to the card or to the bot's answer, or it names the driver. */
export function pdfForCheck(c: { cardMessageId: number; botMessageIds: string; driverName: string | null }, m: { replyToId: number | null; fileName: string | null; caption: string | null }): boolean {
  if (m.replyToId && (m.replyToId === c.cardMessageId || c.botMessageIds.split(",").includes(String(m.replyToId)))) return true;
  return namesDriver(c.driverName, `${m.fileName ?? ""} ${m.caption ?? ""}`);
}

export function lastName(name: string | undefined | null): string | null {
  if (!name) return null;
  const n = name.includes(",") ? name.split(",")[0] : name.trim().split(/\s+/).at(-1) ?? "";
  const clean = n.toLowerCase().replace(/[^a-z'-]/g, "");
  return clean.length >= 3 ? clean : null;
}

type Lines = { flags: string[]; ok: string[] };

/** What the card itself tells Safety, before any document is read. */
export function checkCard(f: CardFields): Lines {
  const flags: string[] = [];
  const ok: string[] = [];
  const required: [keyof CardFields, string][] = [
    ["type", "Driver type"], ["name", "Driver name"], ["auth", "Green card / work auth / citizen"], ["cdlState", "CDL state"],
    ["cdlType", "CDL type (domiciled or not)"], ["homeTime", "Home time"], ["experience", "Experience"], ["ready", "Ready date"],
  ];
  const missing = required.filter(([k]) => !f[k]?.trim()).map(([, l]) => l);
  if (missing.length) flags.push(`Card is missing: ${missing.join(", ")}`);
  const team = /team/i.test(f.type ?? "");
  const yrs = experienceYears(f.experience);
  if (yrs !== null) {
    if (yrs < 2 && !team) flags.push(`Experience ${f.experience}: solo needs 2 years of verified CDL-A OTR`);
    else if (yrs < 2) flags.push(`Experience ${f.experience}: under 2 years, team only and only if management allows`);
    else ok.push(`Experience on the card: ${f.experience} (Safety still needs proof: PSP, PEVs or first/last paystubs)`);
  }
  if (/non[\s-]*domicil/i.test(f.cdlType ?? "")) flags.push("Non-domiciled CDL: send a valid EAD (work authorization) copy");
  if (f.state && f.cdlState && f.state.trim().toUpperCase() !== f.cdlState.trim().toUpperCase()) {
    flags.push(`Lives in ${f.state.trim()}, CDL from ${f.cdlState.trim()}: check for other licenses in the last 3 years (MVR for each)`);
  }
  return { flags, ok };
}

// ---------- AI reading ----------

async function llm(content: unknown[], maxTokens: number): Promise<string> {
  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey) {
    const res = await providerFetch(GROQ_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${groqKey}`, "Content-Type": "application/json" },
      timeoutMs: 120_000,
      body: JSON.stringify({ model: groqModel(), temperature: 0, max_completion_tokens: maxTokens, messages: [{ role: "user", content }] }),
    });
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return body.choices?.[0]?.message?.content ?? "";
  }
  if (!config.telnyx.apiKey) throw new Error("TELNYX_API_KEY not set");
  const res = await providerFetch(LLM_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.telnyx.apiKey}`, "Content-Type": "application/json" },
    timeoutMs: 120_000,
    body: JSON.stringify({ model: model(), temperature: 0, max_tokens: maxTokens, enable_thinking: false, messages: [{ role: "user", content }] }),
  });
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return body.choices?.[0]?.message?.content ?? "";
}

export function jsonIn(text: string): Record<string, unknown> | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

const str = (v: unknown) => (typeof v === "string" && v.trim() && !/^(null|unknown|n\/a|none)$/i.test(v.trim()) ? v.trim().slice(0, 160) : typeof v === "number" ? String(v) : null);
const date = (v: unknown) => { const s = str(v); return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") as Record<string, unknown>[] : []);
const digits = (v: unknown) => { const s = str(v)?.replace(/\D/g, ""); return s && s.length >= 5 ? s : null; };

const PHOTO_PROMPT = `These are photos a truck-driver recruiter posted: a driver's license, a CDL, a DOT medical examiner's certificate (medical card) and maybe other papers. Return ONLY a JSON object {"documents":[...]} with one entry per document you can see, each with these keys (null when you cannot read it clearly):
- doc_type: "CDL", "driver license", "medical card" or "other"
- full_name: the driver's name printed on it
- state: issuing state, two letters
- license_class: the class letter on a CDL (A, B or C)
- expiration_date: YYYY-MM-DD (for a medical card, the certificate's expiration date)
- birth_date: YYYY-MM-DD
- national_registry_number: on a medical card only, the medical examiner's National Registry number (digits)
- restrictions: restriction codes or words
Never return a license number.`;

export type PhotoDoc = { type: string; name: string | null; state: string | null; cls: string | null; expires: string | null; age: number | null; nrn: string | null };

function ageOn(birth: string, now: Date): number {
  const b = new Date(`${birth}T00:00:00Z`);
  let a = now.getUTCFullYear() - b.getUTCFullYear();
  if (now.getUTCMonth() < b.getUTCMonth() || (now.getUTCMonth() === b.getUTCMonth() && now.getUTCDate() < b.getUTCDate())) a--;
  return a;
}
const daysUntil = (d: string, now: Date) => Math.floor((Date.parse(`${d}T00:00:00Z`) - now.getTime()) / 864e5);

/** The documents on the photos. The birth date becomes the age and is not kept. */
export function parsePhotoDocs(reply: string, now = new Date()): PhotoDoc[] {
  return list(jsonIn(reply)?.documents).map((d) => {
    const birth = date(d.birth_date);
    return {
      type: (str(d.doc_type) ?? "other").toLowerCase(), name: str(d.full_name), state: str(d.state)?.toUpperCase() ?? null,
      cls: str(d.license_class)?.toUpperCase() ?? null, expires: date(d.expiration_date), age: birth ? ageOn(birth, now) : null, nrn: digits(d.national_registry_number),
    };
  });
}

/** Safety's rules on the license and medical card photos. */
export function checkPhotos(docs: PhotoDoc[], card: CardFields, now = new Date()): Lines {
  const flags: string[] = [];
  const ok: string[] = [];
  const cdl = docs.find((d) => d.type.includes("cdl")) ?? docs.find((d) => d.cls);
  const med = docs.find((d) => d.type.includes("medical"));
  if (!cdl) flags.push("No CDL photo found");
  else {
    if (cdl.cls && cdl.cls !== "A") flags.push(`CDL is class ${cdl.cls}, Safety needs class A`);
    if (cdl.expires) {
      const d = daysUntil(cdl.expires, now);
      if (d < 0) flags.push(`CDL expired on ${cdl.expires}`);
      else if (d < 30) flags.push(`CDL expires ${cdl.expires} (in ${d} days)`);
      else ok.push(`CDL${cdl.cls ? ` class ${cdl.cls}` : ""}${cdl.state ? ` ${cdl.state}` : ""}, valid to ${cdl.expires}`);
    }
    if (card.cdlState && cdl.state && card.cdlState.trim().toUpperCase() !== cdl.state) flags.push(`Card says CDL state ${card.cdlState.trim()}, the CDL photo is ${cdl.state}`);
  }
  const age = docs.map((d) => d.age).find((a) => a !== null);
  if (age != null) {
    if (age < 23) flags.push(`Driver is ${age}: Safety needs 23 or older`);
    else ok.push("Age 23+");
  }
  if (!med) flags.push("No medical card photo found (Safety needs a clear photo)");
  else if (med.expires) {
    const d = daysUntil(med.expires, now);
    if (d < 0) flags.push(`Medical card expired on ${med.expires}`);
    else if (d < 30) flags.push(`Medical card expires ${med.expires} (in ${d} days): renew at least 1 week before`);
    else ok.push(`Medical card valid to ${med.expires}`);
  } else flags.push("Medical card photo: expiration date not readable, send a clearer photo");
  return { flags, ok };
}

const REPORT_PROMPT = `Below is the text of a truck driver's report: an MVR (motor vehicle record) or an FMCSA PSP (Pre-Employment Screening Program) report. Return ONLY a JSON object with these keys (null or [] when not in the report):
- report: "MVR", "PSP" or "other"
- name: the driver's name in the report
- license_status: e.g. VALID, SUSPENDED (MVR)
- license_class: e.g. A (MVR)
- license_state: two letters (MVR)
- other_licenses: [states of other licenses listed, e.g. on a CDLIS section]
- medical_status: medical certification status, e.g. CERTIFIED, NOT CERTIFIED (MVR)
- medical_expiration: YYYY-MM-DD of the medical certificate on the MVR
- medical_examiner_registry_number: the medical examiner's National Registry number on the MVR (digits)
- violations: [{"date":"YYYY-MM-DD","description":"...","moving":true|false}] convictions and citations on the MVR; moving = a violation committed while driving (speeding, lane, following, signal, phone, reckless...), not paperwork, equipment, registration or insurance
- inspection_violations: [{"date":"YYYY-MM-DD","description":"...","moving":true|false,"out_of_service":true|false}] every violation found in the PSP's inspections, with the inspection date
- accidents: [{"date":"YYYY-MM-DD","description":"..."}] accidents/crashes in either report, with any fault, injury, fatal or tow detail
- suspensions: [{"date":"YYYY-MM-DD","description":"..."}] suspensions, revocations, disqualifications, withdrawals
- carriers: [{"name":"...","first_date":"YYYY-MM-DD","last_date":"YYYY-MM-DD","inspections":number}] every carrier in the PSP's inspections and crashes, with the first and last inspection date for it and how many inspections
- inspections_count: number of inspections (PSP)
Copy dates and words from the report, do not guess.

REPORT TEXT:
`;

type Event = { date: string | null; what: string; moving: boolean; oos?: boolean };
export type Report = {
  kind: string; name: string | null; status: string | null; cls: string | null; state: string | null; otherLicenses: string[];
  medStatus: string | null; medExpires: string | null; nrn: string | null; violations: Event[]; inspectionViolations: Event[];
  accidents: { date: string | null; what: string }[]; suspensions: { date: string | null; what: string }[];
  carriers: { name: string; first: string | null; last: string | null; inspections: number | null }[]; inspections: number | null;
};

const MOVING = /speed|mph|lane|follow|signal|yield|stop sign|red light|reckless|careless|phone|texting|hand[- ]?held|improper (turn|pass)|fail(ed|ure)? to (obey|stop|yield)|too fast|railroad|right of way/i;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);

export function parseReport(reply: string): Report | null {
  const j = jsonIn(reply);
  if (!j) return null;
  const events = (v: unknown): Event[] => list(v).map((e) => {
    const what = str(e.description) ?? "";
    return { date: date(e.date), what, moving: typeof e.moving === "boolean" ? e.moving : MOVING.test(what), ...(e.out_of_service === true ? { oos: true } : {}) };
  }).filter((e) => e.what || e.date);
  const plain = (v: unknown) => list(v).map((e) => ({ date: date(e.date), what: str(e.description) ?? "" })).filter((e) => e.what || e.date);
  return {
    kind: (str(j.report) ?? "other").toUpperCase(), name: str(j.name), status: str(j.license_status), cls: str(j.license_class), state: str(j.license_state),
    otherLicenses: Array.isArray(j.other_licenses) ? j.other_licenses.map(str).filter((s): s is string => !!s) : [],
    medStatus: str(j.medical_status), medExpires: date(j.medical_expiration), nrn: digits(j.medical_examiner_registry_number),
    violations: events(j.violations), inspectionViolations: events(j.inspection_violations), accidents: plain(j.accidents), suspensions: plain(j.suspensions),
    carriers: list(j.carriers).map((c) => ({ name: str(c.name) ?? "", first: date(c.first_date), last: date(c.last_date), inspections: num(c.inspections) })).filter((c) => c.name),
    inspections: num(j.inspections_count),
  };
}

const SERIOUS = /\b(dui|dwi|owi|alcohol|intoxicat|controlled substance|reckless|careless|hand[- ]?held|cell|phone|texting|racing|leaving the scene|hit and run|railroad|(1[5-9]|[2-9]\d)\s*\+?\s*(mph|over)|1[5-9]\s*-\s*\d+\s*miles|over 15)/i;
const BLOCKER = /\b(dui|dwi|owi|alcohol|intoxicat|controlled substance|refus\w* (to )?test|sap\b)/i;
const within3y = (d: string | null, now: Date) => !d || now.getTime() - Date.parse(`${d}T00:00:00Z`) <= 3 * 365.25 * 864e5;
const t = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** Name words, so "MOBLEY, TAKHAI A" and "Takhai Asante Mobley" can be compared. */
const nameWords = (n: string) => n.toLowerCase().replace(/[^a-z\s,'-]/g, " ").split(/[\s,]+/).map((w) => w.replace(/[^a-z]/g, "")).filter((w) => w.length > 1);
/** Same driver: the last name of one is in the other, and the first names start alike. */
export function sameName(a: string, b: string): boolean {
  const wa = nameWords(a), wb = nameWords(b);
  if (!wa.length || !wb.length) return true;
  const shared = wa.filter((w) => wb.includes(w));
  return shared.length >= 2 || (shared.length === 1 && wa.length === 1) || (shared.length === 1 && wb.length === 1);
}

/** PSP: years between the first and last inspection at each carrier, overlapping periods counted once. */
export function pspExperience(carriers: Report["carriers"]): number {
  const spans = carriers.filter((c) => c.first && c.last).map((c) => [t(c.first!), t(c.last!)] as [number, number]).sort((a, b) => a[0] - b[0]);
  let total = 0, cur: [number, number] | null = null;
  for (const s of spans) {
    if (cur && s[0] <= cur[1]) cur[1] = Math.max(cur[1], s[1]);
    else { if (cur) total += cur[1] - cur[0]; cur = [...s]; }
  }
  if (cur) total += cur[1] - cur[0];
  return total / (365.25 * 864e5);
}

/** Steve's verdicts in the Second team chat, Mar to Oct 2026: 471 approvals, 189 declines or passes. */
export const STEVE_APPROVED = 471, STEVE_DECLINED = 189;
const BASE = Math.round((100 * STEVE_APPROVED) / (STEVE_APPROVED + STEVE_DECLINED));

/** Violations that mean Safety declines the driver (Remzi): the bot answers only with these. */
const DECLINE: [RegExp, string][] = [
  [/\b(dui|dwi|owi|ovi|driving under the influence|driving while (intoxicated|impaired)|intoxicat)/i, "DUI"],
  // Drug and alcohol program: a Clearinghouse "prohibited" CDL downgrade (NC GS 20-17.4(l)), a refused or positive test, SAP.
  [/\b(alcohol|drugs?\b|controlled substance|clearinghouse|prohibited|refus\w* (to )?(test|submit)|positive (test|result)|\bsap\b|17\.4\s*\(l\))/i, "Drugs and/or alcohol"],
  [/\bcareless\b/i, "Careless driving"],
  [/\breckless\b/i, "Reckless driving"],
];
export type Decline = { label: string; kind: string; date: string | null; what: string };

/** Every DUI / careless / reckless line in the MVR and PSP, at any date. */
export function declines(reports: Report[]): Decline[] {
  const out: Decline[] = [];
  for (const r of reports) {
    for (const v of [...r.violations, ...r.inspectionViolations, ...r.suspensions, ...r.accidents]) {
      const hit = DECLINE.find(([re]) => re.test(v.what));
      if (hit) out.push({ label: hit[1], kind: r.kind, date: v.date, what: v.what });
    }
  }
  return out;
}

export type Assessment = { flags: string[]; ok: string[]; chance: number; why: string[]; names: string[]; experience: string[]; mvr: string[]; psp: string[]; carriers: string[] };

/** Everything the bot knows about one driver: card, photos, MVR, PSP. */
export function assess(card: CardFields, photos: PhotoDoc[], reports: Report[], now = new Date()): Assessment {
  const flags: string[] = [], ok: string[] = [], why: string[] = [], names: string[] = [], experience: string[] = [], mvrLines: string[] = [], pspLines: string[] = [];
  let chance = BASE, blocked = false;
  const minus = (n: number, reason: string) => { chance -= n; why.push(`-${n}% ${reason}`); };
  const block = (reason: string) => { blocked = true; why.push(`very low: ${reason}`); };
  const mvr = reports.find((r) => r.kind === "MVR");
  const psp = reports.find((r) => r.kind === "PSP");
  const cdl = photos.find((d) => d.type.includes("cdl")) ?? photos.find((d) => d.cls);
  const dl = photos.find((d) => d.type.includes("driver"));
  const med = photos.find((d) => d.type.includes("medical"));
  const team = /team/i.test(card.type ?? "");

  // Same driver on every paper.
  const sources: [string, string | null | undefined][] = [["Card", card.name], ["CDL", cdl?.name], ["Driver license", dl?.name], ["Medical card", med?.name], ["MVR", mvr?.name], ["PSP", psp?.name]];
  const known = sources.filter((s): s is [string, string] => !!s[1]);
  const ref = known.find(([k]) => k === "MVR") ?? known.find(([k]) => k === "CDL") ?? known[0];
  const differ = ref ? known.filter(([k, n]) => k !== ref[0] && !sameName(ref[1], n)) : [];
  for (const [k] of differ) flags.push(`${k} and ${ref![0]} not matching`);

  // Medical card vs the MVR.
  // Only the medical examiner's National Registry number on the card photo vs the MVR (Remzi: not the dates).
  if (med?.nrn && mvr?.nrn) {
    if (med.nrn !== mvr.nrn) flags.push("❌ MED CARD and MVR not matching");
    else ok.push("Med card matches with MVR");
  }
  if (mvr?.medStatus && /not|non|uncert|expired/i.test(mvr.medStatus)) { flags.push(`MVR: medical status ${mvr.medStatus}`); block("MVR medical not certified"); }

  // License.
  if (mvr?.status && !/^(valid|active|licensed|clear)/i.test(mvr.status)) { flags.push(`MVR: license status ${mvr.status}`); block(`license ${mvr.status}`); }
  else if (mvr?.status) ok.push(`MVR: license ${mvr.status}${mvr.cls ? `, class ${mvr.cls}` : ""}${mvr.state ? ` ${mvr.state}` : ""}`);
  const cls = mvr?.cls ?? cdl?.cls;
  if (cls && !/A/i.test(cls)) block(`class ${cls}, not A`);
  if (mvr?.otherLicenses.length) flags.push(`MVR: other licenses listed (${mvr.otherLicenses.join(", ")}): run an MVR for each, only one may be active`);
  const age = photos.map((d) => d.age).find((a) => a != null);
  if (age != null && age < 23) block(`age ${age}`);
  for (const r of reports) for (const s of r.suspensions.filter((s) => within3y(s.date, now))) { (r.kind === "PSP" ? pspLines : mvrLines).push(`${s.date ?? "date?"} · ${s.what} · suspension / disqualification`); block("suspension in 3 years"); }

  // Violations, with when and what.
  const mv = (mvr?.violations ?? []).filter((v) => within3y(v.date, now));
  for (const v of mv) mvrLines.push(`${v.date ?? "date?"} · ${v.what} · ${v.moving ? "moving" : "non-moving"}`);
  const pv = (psp?.inspectionViolations ?? []).filter((v) => within3y(v.date, now));
  for (const v of pv) pspLines.push(`${v.date ?? "date?"} · ${v.what} · ${v.moving ? "moving" : "non-moving"}${v.oos ? " · OUT OF SERVICE" : ""}`);
  if (mvr && !mvrLines.length && !mv.length) mvrLines.push("No violations in the last 3 years");
  if (psp && !pv.length) pspLines.push("No inspection violations in the last 3 years");
  const all = [...mv, ...pv];
  if (all.some((v) => BLOCKER.test(v.what))) block("DUI / drug or alcohol");
  const serious = all.filter((v) => SERIOUS.test(v.what) && !BLOCKER.test(v.what));
  for (const v of serious) { flags.push(`Serious violation ${v.date ?? ""} ${v.what}`.trim()); }
  if (serious.length) minus(15 * serious.length, `${serious.length} serious violation${serious.length > 1 ? "s" : ""}`);
  const moving = all.filter((v) => v.moving && !SERIOUS.test(v.what));
  if (moving.length) minus(5 * moving.length, `${moving.length} other moving violation${moving.length > 1 ? "s" : ""}`);
  const movingTotal = all.filter((v) => v.moving).length;
  if (movingTotal >= 5) { minus(20, "5+ moving violations in 3 years"); flags.push(`${movingTotal} moving violations in 3 years (Safety often declines at 5+)`); }
  const oos = pv.filter((v) => v.oos).length;
  if (oos) minus(5 * oos, `${oos} out-of-service violation${oos > 1 ? "s" : ""}`);
  const crashes = reports.flatMap((r) => r.accidents.filter((a) => within3y(a.date, now)).map((a) => ({ ...a, from: r.kind })));
  const seenCrash = new Set<string>();
  for (const a of crashes) {
    const key = a.date ?? a.what;
    if (seenCrash.has(key)) continue;
    seenCrash.add(key);
    flags.push(`Accident ${a.date ?? ""} (${a.from}) ${a.what}: if it could be at fault, get the accident report`.replace(/\s+/g, " "));
    minus(20, `accident ${a.date ?? ""}`.trim());
  }

  // Experience: the card's claim, and what the PSP proves.
  const claimed = experienceYears(card.experience);
  if (claimed !== null && claimed < 2 && !team) block(`card says ${card.experience}, solo needs 2 years`);
  const carriers = (psp?.carriers ?? []).map((c) => `${c.name}: ${c.inspections ?? "?"} inspection${c.inspections === 1 ? "" : "s"}, ${c.first && c.first === c.last ? c.first : `${c.first ?? "?"} to ${c.last ?? "?"}`}`);
  experience.push(...carriers);
  if (psp) {
    const yrs = pspExperience(psp.carriers);
    const need = Math.max(0, 2 - yrs);
    if (need > 0 && !team) { experience.push(`Need about ${need.toFixed(1)} more years of proof: PEVs or first and last paystub per company`); minus(10, "experience not fully proven by PSP"); }
  }
  const pev = (psp?.carriers ?? []).filter((c) => within3y(c.last, now)).map((c) => c.name);

  if (!mvr) why.push("MVR not checked yet");
  if (!psp) why.push("PSP not checked yet");
  chance = blocked ? 5 : Math.max(5, Math.min(95, Math.round(chance / 5) * 5));
  return { flags, ok, chance, why, names, experience, mvr: mvrLines, psp: pspLines, carriers: [...new Set(pev)] };
}

// ---------- Telegram ----------

async function tgFile(fileId: string): Promise<Buffer> {
  const res = await providerFetch(tgApi(`getFile?file_id=${encodeURIComponent(fileId)}`), { method: "GET", timeoutMs: 20_000 });
  const p = ((await res.json()) as { result?: { file_path?: string } }).result?.file_path;
  if (!p) throw new Error("Telegram getFile returned no path");
  const f = await providerFetch(`https://api.telegram.org/file/bot${config.telegram.botToken}/${p}`, { method: "GET", timeoutMs: 60_000 });
  return Buffer.from(await f.arrayBuffer());
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function replyTo(chatId: string, messageId: number, html: string): Promise<number[]> {
  const ids: number[] = [];
  const chunks: string[] = [];
  let cur = "";
  for (const line of html.split("\n")) {
    if (cur.length + line.length + 1 > 3900) { chunks.push(cur); cur = ""; }
    cur += (cur ? "\n" : "") + line;
  }
  if (cur) chunks.push(cur);
  for (const text of chunks) {
    const res = await providerFetch(tgApi("sendMessage"), {
      method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: 20_000,
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, reply_parameters: { message_id: messageId, allow_sending_without_reply: true } }),
    });
    const id = ((await res.json().catch(() => null)) as { result?: { message_id?: number } } | null)?.result?.message_id;
    if (id) ids.push(id);
  }
  return ids;
}

export async function pdfText(data: Buffer): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dc-"));
  try {
    const file = path.join(dir, "r.pdf");
    await writeFile(file, data);
    const { stdout } = await run("pdftotext", ["-layout", "-q", file, "-"], { maxBuffer: 20 * 1024 * 1024, timeout: 60_000 });
    return stdout.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const bullets = (title: string, lines: string[]) => (lines.length ? ["", `<b>${title}</b>`, ...lines.map((l) => `• ${esc(l)}`)] : []);

/** The same-driver and medical card lines ("CDL and MVR not matching", "Med card matches with MVR"). */
export const matchLines = (lines: string[]) => lines.filter((l) => / not matching$|^Med card matches with MVR$/.test(l));

/** Reads what is new for one card and answers it in the group. */
export async function runDriverCheck(checkId: string, now = new Date()) {
  const c = await db.driverCheck.findUnique({ where: { id: checkId } });
  if (!c || !config.telegram.botToken) return;
  const card = parseDriverCard(c.cardText);
  const done = new Set(c.pdfsChecked.split(",").filter(Boolean));
  const pdfs = (await db.telegramMedia.findMany({
    where: { chatId: c.chatId, kind: "pdf", createdAt: { gte: new Date(c.createdAt.getTime() - 3600e3), lte: new Date(c.createdAt.getTime() + 3 * 864e5) } },
    orderBy: { messageId: "asc" },
  })).filter((m) => !done.has(m.id) && pdfForCheck(c, m));
  if (c.photosChecked && !pdfs.length) return;

  const notes: string[] = [];
  let photos = (c.photoData as PhotoDoc[] | null) ?? [];
  let photoLines: Lines = { flags: [], ok: [] };
  if (!c.photosChecked) {
    const media = await db.telegramMedia.findMany({
      where: { chatId: c.chatId, kind: "photo", ...(c.mediaGroupId ? { mediaGroupId: c.mediaGroupId } : { messageId: c.cardMessageId }) },
      orderBy: { messageId: "asc" }, take: MAX_PHOTOS(),
    });
    if (media.length) {
      try {
        const images = await Promise.all(media.map(async (p) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${(await tgFile(p.fileId)).toString("base64")}` } })));
        photos = parsePhotoDocs(await llm([{ type: "text", text: PHOTO_PROMPT }, ...images], 1200), now);
        if (!photos.length) notes.push("Could not read the photos: check the CDL and medical card by hand");
      } catch (e) {
        log.error("driver check: photos", { error: (e as Error).message });
        notes.push("Could not read the photos: check the CDL and medical card by hand");
      }
    } else notes.push("No photos with the card: post the CDL and medical card photos");
    photoLines = checkPhotos(photos, card, now);
  }
  const reports = ((c.reportData as Report[] | null) ?? []).slice();
  for (const p of pdfs) {
    try {
      const text = await pdfText(await tgFile(p.fileId));
      if (text.length < 200) { notes.push(`${p.fileName ?? "PDF"}: no text inside (a scan?), read it by hand`); continue; }
      const r = parseReport(await llm([{ type: "text", text: REPORT_PROMPT + text.slice(0, 40_000) }], 4000));
      if (!r) { notes.push(`${p.fileName ?? "PDF"}: could not read it, check by hand`); continue; }
      const i = reports.findIndex((x) => x.kind === r.kind);
      if (i >= 0) reports[i] = r; else reports.push(r);
    } catch (e) {
      log.error("driver check: pdf", { error: (e as Error).message });
      notes.push(`${p.fileName ?? "PDF"}: could not read it, check by hand`);
    }
  }

  const a = assess(card, photos, reports, now);
  const cardLines = checkCard(card);
  const name = c.driverName || card.name || "driver";
  const hasReports = reports.some((r) => r.kind === "MVR" || r.kind === "PSP");
  const decl = declines(reports);
  if (decl.length) {
    // A DUI, careless or reckless driving: only that, nothing else.
    const lines = [`<b>❌❌ DECLINED ❌❌</b>`, `<b>${esc(name)}</b>`, ""];
    for (const d of decl) lines.push(`<b>${esc(d.label)} on ${d.kind}</b>`, `${d.kind === "PSP" ? "Inspection" : "Date"}: ${esc(d.date ?? "date not shown")}`, esc(d.what), "");
    const sentIds = await replyTo(c.chatId, c.cardMessageId, lines.join("\n").trim());
    await db.driverCheck.update({
      where: { id: c.id },
      data: { botMessageIds: [...c.botMessageIds.split(",").filter(Boolean), ...sentIds].join(","), photosChecked: true, pdfsChecked: [...done, ...pdfs.map((p) => p.id)].join(","), photoData: photos as unknown as Prisma.InputJsonValue, reportData: reports as unknown as Prisma.InputJsonValue, eContactAt: c.eContactAt ?? now, pspAppAt: c.pspAppAt ?? now },
    });
    return;
  }
  const missing = ["MVR", "PSP"].filter((k) => !reports.some((r) => r.kind === k));
  const msg = [
    `<b>🔎 Driver check: ${esc(name)}</b>${card.type ? ` (${esc(card.type)})` : ""}`,
    ...(hasReports ? ["", `<b>📊 Can get approval: ~${a.chance}%</b>`] : []),
    // Remzi wants only the matching lines from the checks, the rest of the flags stay out.
    ...matchLines([...a.flags, ...a.ok]).map((l) => `• ${esc(l)}`),
    ...bullets("🚛 Experience (PSP)", a.experience),
    ...bullets("📄 MVR violations (3 years)", a.mvr),
    ...bullets("📄 PSP inspection violations (3 years)", a.psp),
    ...bullets("📨 PEVs to (PSP carriers, last 3 years; each must be on the NE application)", a.carriers),
    ...bullets("ℹ️ Notes", notes),
    ...(missing.length ? ["", `<i>⏳ The bot checks the ${missing.join(" and ")} when posted (file name with the driver's last name).</i>`] : []),
  ];
  const miles = milesCheck(card.miles);
  const questions = [...openQuestions(c), ...(miles === "ask" && !c.milesAt ? [MILES_QUESTION] : [])];
  if (questions.length) msg.push("", `<b>${questions.join("\n")}</b>`);
  // Remzi: g2g only after the check, with the MVR and the PSP read and both questions answered.
  const g2g = !missing.length && !openQuestions(c).length && !c.g2gAt;
  if (g2g) msg.push("", G2G);
  const sentIds = await replyTo(c.chatId, c.cardMessageId, msg.join("\n").trim());
  await db.driverCheck.update({
    where: { id: c.id },
    data: { ...(g2g ? { g2gAt: now } : {}), botMessageIds: [...c.botMessageIds.split(",").filter(Boolean), ...sentIds].join(","), photosChecked: true, pdfsChecked: [...done, ...pdfs.map((p) => p.id)].join(","), photoData: photos as unknown as Prisma.InputJsonValue, reportData: reports as unknown as Prisma.InputJsonValue },
  });
}

// ---------- reading the groups ----------

type TgMessage = {
  message_id: number; chat: { id: number; type: string; title?: string }; from?: { first_name?: string; last_name?: string; is_bot?: boolean };
  text?: string; caption?: string; media_group_id?: string; photo?: { file_id: string; width: number; height: number }[];
  document?: { file_id: string; file_name?: string; mime_type?: string }; reply_to_message?: { message_id: number; from?: { is_bot?: boolean } };
};
type TgUpdate = { update_id: number; message?: TgMessage; my_chat_member?: { chat: TgMessage["chat"] } };

const SAFETY_WORDS = /\b(approv|declin|pass\b|g2g|good to go|bring (him|her)|need|missing|denied)/i;

export async function handleGroupMessage(m: TgMessage, now = new Date()) {
  const chatId = String(m.chat.id);
  const text = (m.text ?? m.caption ?? "").trim();
  if (m.photo?.length) {
    const best = [...m.photo].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    await db.telegramMedia.upsert({ where: { chatId_messageId: { chatId, messageId: m.message_id } }, update: {}, create: { chatId, messageId: m.message_id, mediaGroupId: m.media_group_id, kind: "photo", fileId: best.file_id, caption: text.slice(0, 2000) || null } });
  }
  const pdf = m.document && (m.document.mime_type === "application/pdf" || /\.pdf$/i.test(m.document.file_name ?? ""));
  if (pdf && m.document) {
    const media = await db.telegramMedia.upsert({ where: { chatId_messageId: { chatId, messageId: m.message_id } }, update: {}, create: { chatId, messageId: m.message_id, mediaGroupId: m.media_group_id, kind: "pdf", fileId: m.document.file_id, fileName: m.document.file_name?.slice(0, 200), caption: text.slice(0, 2000) || null, replyToId: m.reply_to_message?.message_id ?? null } });
    const recent = await db.driverCheck.findMany({ where: { chatId, createdAt: { gte: new Date(now.getTime() - 3 * 864e5) } }, orderBy: { createdAt: "desc" } });
    // A reply to a card wins over a name that fits several cards.
    const c = recent.find((r) => media.replyToId && pdfForCheck(r, { ...media, fileName: null, caption: null })) ?? recent.find((r) => pdfForCheck(r, media));
    if (c) await enqueue("driver-check.run", { checkId: c.id }, { runAt: new Date(now.getTime() + 120_000), idempotencyKey: `driver-check:${c.id}:${media.id}`, maxAttempts: 2 });
  }
  if (text && isDriverCard(text) && !m.from?.is_bot) {
    const f = parseDriverCard(text);
    const c = await db.driverCheck.upsert({
      where: { chatId_cardMessageId: { chatId, cardMessageId: m.message_id } }, update: {},
      create: { chatId, cardMessageId: m.message_id, mediaGroupId: m.media_group_id, driverName: f.name?.slice(0, 120) || null, cardText: text.slice(0, 4000) },
    });
    await enqueue("driver-check.run", { checkId: c.id }, { runAt: new Date(now.getTime() + 60_000), idempotencyKey: `driver-check:${c.id}:card`, maxAttempts: 2 });
    // A card is never an answer to the bot ("Legal Status: Green Card" is not "he is legal").
    return;
  }
  // The recruiter answers the bot's "E contact added to NE?".
  if (text && !m.from?.is_bot) {
    const miles = await milesAnswer(chatId, m, text, now);
    const asked = await eContactAnswer(chatId, m, text, now);
    if (miles || asked) return;
  }
  // Safety's answer to a card is kept, to compare it later with what the bot flagged.
  if (m.reply_to_message && text && SAFETY_WORDS.test(text) && !m.from?.is_bot) {
    const who = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ");
    await db.driverCheck.updateMany({ where: { chatId, cardMessageId: m.reply_to_message.message_id }, data: { safetyReply: `${who}: ${text}`.slice(0, 500) } });
  }
}

const E_CONTACT = /\b(e\.?\s*-?\s*contacts?|emergency\s+contacts?)\b/i;
const PSP_APP = /\bpsp\b/i;
const DONE = /\b(added|add|done|yes|ready|bor|qo'?sh)/i;
const NOT = /\b(not|no|yo'?q)\b/i;
const YES = /^\s*(yes|yeah|yep|yup|y|ha|xa|added|done|ok|okay|da|bor|both|ikkalasi)\b/i;
/** "Can drive": 3000-3500 a week or less -> ask whether he can drive more ("3500+", "4000+" are fine). */
export function milesCheck(v: string | undefined): "ask" | null {
  if (!v) return null;
  const nums = (v.replace(/(\d),(\d{3})/g, "$1$2").match(/\d{3,5}/g) ?? []).map(Number);
  if (!nums.length) return null;
  // "3500+", "4000+" and more are fine (Remzi).
  if (/\+|more|over|plus/i.test(v)) return null;
  return Math.max(...nums) <= 3500 ? "ask" : null;
}
const MILES_QUESTION = "❓ Can he drive more or he is legal driver?";

/** The recruiter's answer to the miles question: "more" -> ask for the exact number, "legal" -> we don't hire legal drivers. */
async function milesAnswer(chatId: string, m: TgMessage, text: string, now: Date): Promise<boolean> {
  const more = /\bmore\b|ko'?proq|\bdrive more\b/i.test(text), legal = /\blegal\b/i.test(text);
  if (!more && !legal) return false;
  const replyId = m.reply_to_message?.message_id;
  // Without a reply to the bot, only plain words about the miles count ("need more proof" is not an answer).
  if (!replyId && !/drive more|legal driver|\blegal\b/i.test(text)) return false;
  const recent = await db.driverCheck.findMany({ where: { chatId, milesAt: null, photosChecked: true, createdAt: { gte: new Date(now.getTime() - 3 * 864e5) } }, orderBy: { createdAt: "desc" } });
  const asked = recent.filter((c) => milesCheck(parseDriverCard(c.cardText).miles) === "ask");
  const check = replyId ? asked.find((c) => c.cardMessageId === replyId || c.botMessageIds.split(",").includes(String(replyId))) : asked[0];
  if (!check) return false;
  await db.driverCheck.update({ where: { id: check.id }, data: { milesAt: now } });
  await replyTo(chatId, m.message_id, legal ? "❌ We don't hire legal drivers" : "✏️ Please change it to exact numbers");
  return true;
}

const G2G = "✅ g2g to checking with Steve";

/** The bot has answered the card with both the MVR and the PSP read. */
export function checked(c: { photosChecked: boolean; reportData: Prisma.JsonValue | null }): boolean {
  const kinds = new Set(((c.reportData as { kind?: string }[] | null) ?? []).map((r) => r.kind));
  return c.photosChecked && kinds.has("MVR") && kinds.has("PSP");
}

const QUESTION = { e: "❓ E contact added to NE?", p: "❓ PSP to app done?" };

/** The bot's two questions still open for a card. */
export const openQuestions = (c: { eContactAt: Date | null; pspAppAt: Date | null }) => [...(c.eContactAt ? [] : [QUESTION.e]), ...(c.pspAppAt ? [] : [QUESTION.p])];

/** "E contact added" / "PSP to app done" (or a plain "yes" replying to the bot, = both) -> once both are done, "g2g to checking with Steve". */
async function eContactAnswer(chatId: string, m: TgMessage, text: string, now: Date): Promise<boolean> {
  const ok = !NOT.test(text) && DONE.test(text);
  let e = ok && E_CONTACT.test(text), p = ok && PSP_APP.test(text);
  const replyId = m.reply_to_message?.message_id;
  const open = { OR: [{ eContactAt: null }, { pspAppAt: null }] };
  let check = null;
  if (replyId) {
    const recent = await db.driverCheck.findMany({ where: { chatId, ...open, createdAt: { gte: new Date(now.getTime() - 7 * 864e5) } } });
    check = recent.find((c) => c.cardMessageId === replyId || c.botMessageIds.split(",").includes(String(replyId))) ?? null;
    if (check && !e && !p && YES.test(text) && check.botMessageIds.split(",").includes(String(replyId))) e = p = true;
  } else if (e || p) {
    check = await db.driverCheck.findFirst({ where: { chatId, ...open, photosChecked: true, createdAt: { gte: new Date(now.getTime() - 864e5) } }, orderBy: { createdAt: "desc" } });
  }
  if (!check || (!e && !p)) return false;
  const updated = await db.driverCheck.update({ where: { id: check.id }, data: { ...(e && !check.eContactAt ? { eContactAt: now } : {}), ...(p && !check.pspAppAt ? { pspAppAt: now } : {}) } });
  const left = openQuestions(updated);
  const ready = checked(updated) && !updated.g2gAt;
  const answer = left.length ? `✅ Noted\n<b>${left.join("\n")}</b>` : ready ? G2G : updated.g2gAt ? "✅ Noted" : "✅ Noted\n⏳ g2g after the bot checks the MVR and PSP";
  const ids = await replyTo(chatId, m.message_id, answer);
  await db.driverCheck.update({ where: { id: check.id }, data: { ...(!left.length && ready ? { g2gAt: now } : {}), botMessageIds: [...updated.botMessageIds.split(",").filter(Boolean), ...ids].join(",") } });
  return true;
}

let lastPrune = 0;

/** Reads the bot's new Telegram messages; driver cards in the Settings groups get checked. */
export async function pollTelegramUpdates() {
  if (!config.telegram.botToken) return;
  const s = await getSettings();
  const groups = new Set(s.driverCheckChatIds.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean));
  const res = await providerFetch(tgApi(`getUpdates?offset=${s.telegramUpdateOffset}&timeout=0&allowed_updates=${encodeURIComponent(JSON.stringify(["message", "my_chat_member"]))}`), { method: "GET", timeoutMs: 20_000 });
  const updates = ((await res.json()) as { result?: TgUpdate[] }).result ?? [];
  let offset = s.telegramUpdateOffset;
  const seen = new Map<string, string>();
  for (const line of s.telegramSeenChats.split("\n")) { const [id, ...t] = line.split(" = "); if (id.trim()) seen.set(id.trim(), t.join(" = ")); }
  let seenChanged = false;
  for (const u of updates) {
    offset = Math.max(offset, u.update_id + 1);
    const chat = u.message?.chat ?? u.my_chat_member?.chat;
    if (chat && chat.type !== "private") {
      const id = String(chat.id);
      if (seen.get(id) !== (chat.title ?? "")) { seen.delete(id); seen.set(id, chat.title ?? ""); seenChanged = true; }
    }
    if (u.message && groups.has(String(u.message.chat.id))) {
      try { await handleGroupMessage(u.message); } catch (e) { log.error("driver check: message", { error: (e as Error).message }); }
    }
  }
  if (offset !== s.telegramUpdateOffset || seenChanged) {
    const chats = [...seen].reverse().slice(0, 20).map(([id, t]) => `${id} = ${t}`).join("\n");
    await db.systemSetting.update({ where: { id: "global" }, data: { telegramUpdateOffset: offset, telegramSeenChats: chats } });
  }
  if (Date.now() - lastPrune > 3600e3) {
    lastPrune = Date.now();
    await db.telegramMedia.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 14 * 864e5) } } });
    await db.driverCheck.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 120 * 864e5) } } });
  }
}
