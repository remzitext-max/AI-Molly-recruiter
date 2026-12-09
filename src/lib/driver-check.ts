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
import { config } from "./config";
import { db } from "./db";
import { enqueue } from "./jobs/queue";
import { log } from "./redact";
import { getSettings } from "./settings";
import { providerFetch } from "../adapters/live/http";

const run = promisify(execFile);
const LLM_URL = "https://api.telnyx.com/v2/ai/openai/chat/completions";
const model = () => process.env.TELNYX_CHECK_MODEL || process.env.TELNYX_VISION_MODEL || "moonshotai/Kimi-K2.6";
const tgApi = (method: string) => `https://api.telegram.org/bot${config.telegram.botToken}/${method}`;

// ---------- card text ----------

export type CardFields = Partial<Record<
  "recruiter" | "type" | "name" | "nationality" | "auth" | "state" | "cdlState" | "cdlType" | "homeTime" | "experience" | "amazon" | "payment" | "miles" | "night" | "english" | "ready" | "note" | "phone",
  string
>>;

// Normalized label (letters only, lowercase) -> field. Order matters: the first match wins.
const LABELS: [RegExp, keyof CardFields][] = [
  [/recruiter/, "recruiter"],
  [/drivertype/, "type"],
  [/drivername/, "name"],
  [/nationality|language/, "nationality"],
  [/greencard|workauth|citizen/, "auth"],
  [/cdlstate/, "cdlState"],
  [/cdltype|domicil/, "cdlType"],
  [/^state$/, "state"],
  [/hometime/, "homeTime"],
  [/amazon/, "amazon"],
  [/experience/, "experience"],
  [/payment|pay$/, "payment"],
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
  return "name" in f && ("recruiter" in f || "cdlState" in f || "experience" in f);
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

const str = (v: unknown) => (typeof v === "string" && v.trim() && !/^(null|unknown|n\/a|none)$/i.test(v.trim()) ? v.trim().slice(0, 120) : null);
const date = (v: unknown) => { const s = str(v); return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") as Record<string, unknown>[] : []);

const PHOTO_PROMPT = `These are photos a truck-driver recruiter posted: a driver's license, a CDL, a DOT medical examiner's certificate (medical card) and maybe other papers. Return ONLY a JSON object {"documents":[...]} with one entry per document you can see, each with these keys (null when you cannot read it clearly):
- doc_type: "CDL", "driver license", "medical card" or "other"
- full_name
- state: issuing state, two letters
- license_class: the class letter on a CDL (A, B or C)
- expiration_date: YYYY-MM-DD (for a medical card, the certificate's expiration date)
- birth_date: YYYY-MM-DD
- restrictions: restriction codes or words
Never return a license number.`;

export type PhotoDoc = { type: string; name: string | null; state: string | null; cls: string | null; expires: string | null; birth: string | null; restrictions: string | null };

export function parsePhotoDocs(reply: string): PhotoDoc[] {
  return list(jsonIn(reply)?.documents).map((d) => ({
    type: (str(d.doc_type) ?? "other").toLowerCase(), name: str(d.full_name), state: str(d.state)?.toUpperCase() ?? null,
    cls: str(d.license_class)?.toUpperCase() ?? null, expires: date(d.expiration_date), birth: date(d.birth_date), restrictions: str(d.restrictions),
  }));
}

function ageOn(birth: string, now: Date): number {
  const b = new Date(`${birth}T00:00:00Z`);
  let a = now.getUTCFullYear() - b.getUTCFullYear();
  if (now.getUTCMonth() < b.getUTCMonth() || (now.getUTCMonth() === b.getUTCMonth() && now.getUTCDate() < b.getUTCDate())) a--;
  return a;
}
const daysUntil = (d: string, now: Date) => Math.floor((Date.parse(`${d}T00:00:00Z`) - now.getTime()) / 864e5);

/** Safety's rules on the license and medical card photos. The birth date is used for the age only and never printed. */
export function checkPhotos(docs: PhotoDoc[], card: CardFields, now = new Date()): Lines & { medExpires: string | null } {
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
    const ln = lastName(card.name);
    if (ln && cdl.name && !cdl.name.toLowerCase().includes(ln)) flags.push(`Name on the CDL (${cdl.name}) does not match the card`);
  }
  const birth = docs.map((d) => d.birth).find(Boolean);
  if (birth) {
    const age = ageOn(birth, now);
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
  return { flags, ok, medExpires: med?.expires ?? null };
}

const REPORT_PROMPT = `Below is the text of a truck driver's report: an MVR (motor vehicle record) or an FMCSA PSP (Pre-Employment Screening Program) report. Return ONLY a JSON object with these keys (null or [] when not in the report):
- report: "MVR", "PSP" or "other"
- name: the driver's name in the report
- license_status: e.g. VALID, SUSPENDED (MVR)
- license_class: e.g. A (MVR)
- license_state: two letters (MVR)
- other_licenses: [states of other licenses listed, e.g. on a CDLIS section]
- medical_status: medical certification status, e.g. CERTIFIED, NOT CERTIFIED, self-certification text (MVR)
- medical_expiration: YYYY-MM-DD of the medical certificate on the MVR
- violations: [{"date":"YYYY-MM-DD","description":"..."}] convictions and citations (MVR)
- accidents: [{"date":"YYYY-MM-DD","description":"..."}] accidents/crashes in either report, with any fault, injury, fatal or tow detail
- suspensions: [{"date":"YYYY-MM-DD","description":"..."}] suspensions, revocations, disqualifications, withdrawals
- carriers: [{"name":"...","first_date":"YYYY-MM-DD","last_date":"YYYY-MM-DD"}] every carrier in the PSP's inspections and crashes, with the first and last date seen for it
- inspections_count: number of inspections (PSP)
- first_inspection: YYYY-MM-DD (PSP)
- last_inspection: YYYY-MM-DD (PSP)
- driver_oos: number of driver out-of-service violations (PSP)
Copy dates and words from the report, do not guess.

REPORT TEXT:
`;

export type Report = {
  kind: string; name: string | null; status: string | null; cls: string | null; state: string | null; otherLicenses: string[];
  medStatus: string | null; medExpires: string | null; violations: { date: string | null; what: string }[]; accidents: { date: string | null; what: string }[];
  suspensions: { date: string | null; what: string }[]; carriers: { name: string; first: string | null; last: string | null }[];
  inspections: number | null; firstInspection: string | null; lastInspection: string | null; driverOos: number | null;
};

export function parseReport(reply: string): Report | null {
  const j = jsonIn(reply);
  if (!j) return null;
  const events = (v: unknown) => list(v).map((e) => ({ date: date(e.date), what: str(e.description) ?? "" })).filter((e) => e.what || e.date);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
  return {
    kind: (str(j.report) ?? "other").toUpperCase(), name: str(j.name), status: str(j.license_status), cls: str(j.license_class), state: str(j.license_state),
    otherLicenses: Array.isArray(j.other_licenses) ? j.other_licenses.map(str).filter((s): s is string => !!s) : [],
    medStatus: str(j.medical_status), medExpires: date(j.medical_expiration), violations: events(j.violations), accidents: events(j.accidents),
    suspensions: events(j.suspensions), carriers: list(j.carriers).map((c) => ({ name: str(c.name) ?? "", first: date(c.first_date), last: date(c.last_date) })).filter((c) => c.name),
    inspections: num(j.inspections_count), firstInspection: date(j.first_inspection), lastInspection: date(j.last_inspection), driverOos: num(j.driver_oos),
  };
}

const SERIOUS = /\b(dui|dwi|owi|alcohol|intoxicat|controlled substance|reckless|careless|hand[- ]?held|cell|phone|texting|racing|leaving the scene|hit and run|railroad|(1[5-9]|[2-9]\d)\s*\+?\s*(mph|over))/i;
const within3y = (d: string | null, now: Date) => !d || now.getTime() - Date.parse(`${d}T00:00:00Z`) <= 3 * 365.25 * 864e5;
const yearsBetween = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / (365.25 * 864e5);

/** Safety's rules on the MVR and PSP. */
export function checkReport(r: Report, medCardExpires: string | null, now = new Date()): Lines & { carriers: string[] } {
  const flags: string[] = [];
  const ok: string[] = [];
  const label = r.kind === "PSP" ? "PSP" : "MVR";
  if (r.status && !/^(valid|active|licensed|clear)/i.test(r.status)) flags.push(`${label}: license status ${r.status}`);
  else if (r.status) ok.push(`${label}: license ${r.status}${r.cls ? `, class ${r.cls}` : ""}${r.state ? ` ${r.state}` : ""}`);
  if (r.cls && r.kind === "MVR" && !/A/i.test(r.cls)) flags.push(`MVR: license class ${r.cls}, Safety needs class A`);
  if (r.otherLicenses.length) flags.push(`${label}: other licenses listed (${r.otherLicenses.join(", ")}): run an MVR for each, only one may be active`);
  if (r.medStatus && /not|non|uncert|expired/i.test(r.medStatus)) flags.push(`MVR: medical status ${r.medStatus}`);
  if (r.medExpires && medCardExpires && r.medExpires !== medCardExpires) flags.push(`MVR medical expiration ${r.medExpires} does not match the medical card photo (${medCardExpires})`);
  else if (r.medExpires && medCardExpires) ok.push("Medical card matches the MVR");
  for (const s of r.suspensions.filter((s) => within3y(s.date, now))) flags.push(`${label}: suspension/disqualification ${s.date ?? ""} ${s.what}`.trim());
  const viol = r.violations.filter((v) => within3y(v.date, now));
  for (const v of viol.filter((v) => SERIOUS.test(v.what))) flags.push(`${label}: serious violation ${v.date ?? ""} ${v.what}`.trim());
  if (viol.length >= 5) flags.push(`${label}: ${viol.length} violations in the last 3 years (Safety often declines at 5+)`);
  else if (viol.length) ok.push(`${label}: ${viol.length} violation${viol.length > 1 ? "s" : ""} in 3 years: ${viol.slice(0, 4).map((v) => `${v.date ?? "?"} ${v.what}`).join("; ")}`);
  else if (r.kind === "MVR") ok.push("MVR: no violations in the last 3 years");
  for (const a of r.accidents.filter((a) => within3y(a.date, now))) flags.push(`${label}: accident ${a.date ?? ""} ${a.what}: if it could be at fault, get the accident report`.trim());
  if (r.kind === "PSP") {
    if (r.driverOos) flags.push(`PSP: ${r.driverOos} driver out-of-service violation${r.driverOos > 1 ? "s" : ""}`);
    if (r.firstInspection && r.lastInspection) {
      const span = yearsBetween(r.firstInspection, r.lastInspection);
      const line = `PSP: ${r.inspections ?? "?"} inspections from ${r.firstInspection} to ${r.lastInspection} (${span.toFixed(1)} years)`;
      if (span < 2) flags.push(`${line}: not enough alone to prove 2 years, add PEVs or first/last paystubs`);
      else ok.push(line);
    } else if (r.inspections === 0) flags.push("PSP: no inspections, experience must be proven by PEVs or paystubs");
  }
  const carriers = r.carriers.filter((c) => within3y(c.last, now)).map((c) => `${c.name}${c.first || c.last ? ` (${c.first ?? "?"} to ${c.last ?? "?"})` : ""}`);
  return { flags, ok, carriers };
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

async function replyTo(chatId: string, messageId: number, html: string) {
  const chunks: string[] = [];
  let cur = "";
  for (const line of html.split("\n")) {
    if (cur.length + line.length + 1 > 3900) { chunks.push(cur); cur = ""; }
    cur += (cur ? "\n" : "") + line;
  }
  if (cur) chunks.push(cur);
  for (const text of chunks) {
    await providerFetch(tgApi("sendMessage"), {
      method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: 20_000,
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, reply_parameters: { message_id: messageId, allow_sending_without_reply: true } }),
    });
  }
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

const bullets = (title: string, lines: string[]) => (lines.length ? [`<b>${title}</b>`, ...lines.map((l) => `• ${esc(l)}`)] : []);

/** Reads what is new for one card and answers it in the group. */
export async function runDriverCheck(checkId: string, now = new Date()) {
  const c = await db.driverCheck.findUnique({ where: { id: checkId } });
  if (!c || !config.telegram.botToken) return;
  const card = parseDriverCard(c.cardText);
  const ln = lastName(c.driverName);
  const photos = c.photosChecked ? [] : await db.telegramMedia.findMany({
    where: { chatId: c.chatId, kind: "photo", ...(c.mediaGroupId ? { mediaGroupId: c.mediaGroupId } : { messageId: c.cardMessageId }) },
    orderBy: { messageId: "asc" }, take: 6,
  });
  const done = new Set(c.pdfsChecked.split(",").filter(Boolean));
  const pdfs = ln ? (await db.telegramMedia.findMany({
    where: { chatId: c.chatId, kind: "pdf", createdAt: { gte: new Date(c.createdAt.getTime() - 3600e3), lte: new Date(c.createdAt.getTime() + 3 * 864e5) } },
    orderBy: { messageId: "asc" },
  })).filter((m) => !done.has(m.id) && `${m.fileName ?? ""} ${m.caption ?? ""}`.toLowerCase().includes(ln)) : [];
  if (c.photosChecked && !pdfs.length) return;

  const flags: string[] = [];
  const ok: string[] = [];
  const notes: string[] = [];
  let medExpires: string | null = null;
  if (!c.photosChecked) {
    const cc = checkCard(card);
    flags.push(...cc.flags); ok.push(...cc.ok);
    if (photos.length) {
      try {
        const images = await Promise.all(photos.map(async (p) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${(await tgFile(p.fileId)).toString("base64")}` } })));
        const docs = parsePhotoDocs(await llm([{ type: "text", text: PHOTO_PROMPT }, ...images], 1200));
        if (!docs.length) notes.push("Could not read the photos: check the CDL and medical card by hand");
        const pc = checkPhotos(docs, card, now);
        flags.push(...pc.flags); ok.push(...pc.ok); medExpires = pc.medExpires;
      } catch (e) {
        log.error("driver check: photos", { error: (e as Error).message });
        notes.push("Could not read the photos: check the CDL and medical card by hand");
      }
    } else flags.push("No photos with the card: post the CDL and medical card photos");
  }
  const carriers: string[] = [];
  const kinds = new Set<string>();
  for (const p of pdfs) {
    try {
      const text = await pdfText(await tgFile(p.fileId));
      if (text.length < 200) { notes.push(`${p.fileName ?? "PDF"}: no text inside (a scan?), read it by hand`); continue; }
      const r = parseReport(await llm([{ type: "text", text: REPORT_PROMPT + text.slice(0, 40_000) }], 2500));
      if (!r) { notes.push(`${p.fileName ?? "PDF"}: could not read it, check by hand`); continue; }
      kinds.add(r.kind);
      const rc = checkReport(r, medExpires, now);
      flags.push(...rc.flags); ok.push(...rc.ok); carriers.push(...rc.carriers);
    } catch (e) {
      log.error("driver check: pdf", { error: (e as Error).message });
      notes.push(`${p.fileName ?? "PDF"}: could not read it, check by hand`);
    }
  }

  const name = c.driverName || card.name || "driver";
  const first = !c.photosChecked;
  const msg = [
    `<b>🔎 ${first ? "Pre-check" : "MVR / PSP check"}: ${esc(name)}</b>${card.type ? ` (${esc(card.type)})` : ""}`,
    "<i>Bot check, not a Safety decision. Safety approves or declines.</i>",
    "",
    ...bullets("⚠️ Check before tagging Safety", flags),
    ...bullets("✅ Looks fine", ok),
    ...bullets("ℹ️ Notes", notes),
    ...(carriers.length ? bullets("📨 PEVs to (PSP carriers, last 3 years; each must be on the NE application)", [...new Set(carriers)]) : []),
    ...(first ? bullets("📋 Before tagging Safety", [
      "Driver added to the approval list",
      "NE application with signed releases, before any MVR or PSP is pulled",
      "MVR and PSP for every license of the last 3 years, Clearinghouse query",
      "PEVs sent to every employer of the last 3 years",
    ]) : []),
  ];
  const seen = new Set([...done, ...pdfs.map((p) => p.id)]);
  const missing = ["MVR", "PSP"].filter((k) => !kinds.has(k));
  if (first && missing.length && !pdfs.length) msg.push("", `<i>⏳ The bot will also check the ${missing.join(" and ")} when the PDF is posted (file name with the driver's last name).</i>`);
  await replyTo(c.chatId, c.cardMessageId, msg.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").trim());
  await db.driverCheck.update({ where: { id: c.id }, data: { photosChecked: true, pdfsChecked: [...seen].join(",") } });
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
    const media = await db.telegramMedia.upsert({ where: { chatId_messageId: { chatId, messageId: m.message_id } }, update: {}, create: { chatId, messageId: m.message_id, mediaGroupId: m.media_group_id, kind: "pdf", fileId: m.document.file_id, fileName: m.document.file_name?.slice(0, 200), caption: text.slice(0, 2000) || null } });
    const hay = `${media.fileName ?? ""} ${media.caption ?? ""}`.toLowerCase();
    const recent = await db.driverCheck.findMany({ where: { chatId, createdAt: { gte: new Date(now.getTime() - 3 * 864e5) } }, orderBy: { createdAt: "desc" } });
    const c = recent.find((r) => { const ln = lastName(r.driverName); return ln && hay.includes(ln); });
    if (c) await enqueue("driver-check.run", { checkId: c.id }, { runAt: new Date(now.getTime() + 120_000), idempotencyKey: `driver-check:${c.id}:${media.id}`, maxAttempts: 2 });
  }
  if (text && isDriverCard(text) && !m.from?.is_bot) {
    const f = parseDriverCard(text);
    const c = await db.driverCheck.upsert({
      where: { chatId_cardMessageId: { chatId, cardMessageId: m.message_id } }, update: {},
      create: { chatId, cardMessageId: m.message_id, mediaGroupId: m.media_group_id, driverName: f.name?.slice(0, 120) || null, cardText: text.slice(0, 4000) },
    });
    await enqueue("driver-check.run", { checkId: c.id }, { runAt: new Date(now.getTime() + 60_000), idempotencyKey: `driver-check:${c.id}:card`, maxAttempts: 2 });
  }
  // Safety's answer to a card is kept, to compare it later with what the bot flagged.
  if (m.reply_to_message && text && SAFETY_WORDS.test(text) && !m.from?.is_bot) {
    const who = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ");
    await db.driverCheck.updateMany({ where: { chatId, cardMessageId: m.reply_to_message.message_id }, data: { safetyReply: `${who}: ${text}`.slice(0, 500) } });
  }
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
