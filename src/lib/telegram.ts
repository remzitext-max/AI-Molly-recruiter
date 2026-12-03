// Posts a driver card to the owner's Telegram group after each AI call (a one-line note when nobody answered),
// and forwards each CDL / medical card file a driver uploads.
// Off unless TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
import { displayPhone } from "./phone";
import { config } from "./config";
import { referralsOf, referrerOf } from "./referral";
import { db } from "./db";
import { providerFetch } from "../adapters/live/http";
import { getAdapters } from "../adapters/registry";
import { recordingMime } from "./recordings";
import { getSettings } from "./settings";
import { answersOf, fitRulesFrom, fitScore, fitText } from "./fit-score";
import { endedByText, whoEnded } from "./call-end";
import { leadSheetTab } from "./recruiter-tab";
import { officeClock } from "./office-hours";
import { formatLocal } from "./timezone";
import { log } from "./redact";
import { cleanUnanswered, type CallNotes } from "./transcript-extract";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Up to two last things the driver said, for the short "nothing collected" note. */
function lastDriverLines(transcript: unknown): string[] {
  if (!Array.isArray(transcript)) return [];
  return (transcript as { speaker?: string; text?: string }[]).filter((t) => t.speaker === "driver" && t.text).slice(-2).map((t) => `🗣 Driver: "${esc(String(t.text).slice(0, 200))}"`);
}

/** "Molly = @molly_tbt" lines from Settings, by tab name in lower case ("" = not in the group). */
export function parseRecruiterTelegram(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [tab, user] = line.split("=").map((x) => x?.trim() ?? "");
    if (tab) m.set(tab.toLowerCase(), /^@?[A-Za-z0-9_]{3,64}$/.test(user) ? (user.startsWith("@") ? user : `@${user}`) : "");
  }
  return m;
}

/**
 * Who to tag on this lead's cards: the recruiter of the sheet tab the lead came from
 * (GOOGLE_SHEETS_EXTRA_TABS, a re-called "No answer" row, or the tab a recruiter moved
 * it to from the Pool). A recruiter no longer in the group is named instead.
 */
export async function recruiterTags(leadId: string): Promise<string[]> {
  if (await isAdLead(leadId)) {
    const tag = await adLeadsTag();
    if (tag) return [tag];
  }
  const extra = config.googleSheets.extraTabs.filter((t) => t.tag);
  const lead = await db.lead.findUnique({ where: { id: leadId }, select: { sourceRecords: { select: { sourceSystem: true } } } });
  if (!lead) return [];
  const tags = extra.filter((t) => lead.sourceRecords.some((r) => r.sourceSystem === `GOOGLE_SHEETS:${t.gid}`)).map((t) => t.tag);
  const tab = await leadSheetTab(leadId);
  if (tab) {
    const who = parseRecruiterTelegram((await getSettings()).recruiterTelegram).get(tab.toLowerCase());
    if (who) tags.push(who);
    else if (!tags.length) tags.push(`👤 Before processed by ${esc(tab)}`);
  }
  return [...new Set(tags)];
}

/** Sources of video-ad leads (YouTube via Google Ads, TikTok). */
export const AD_LEAD_SOURCES = ["GOOGLE_ADS", "TIKTOK", "AD_LEADS"];

/** A lead that first came from a YouTube / TikTok ad (a driver already on a board stays with that board's group). */
export async function isAdLead(leadId: string): Promise<boolean> {
  const first = await db.leadSourceRecord.findFirst({ where: { leadId }, orderBy: { createdAt: "asc" }, select: { sourceSystem: true } });
  return !!first && AD_LEAD_SOURCES.includes(first.sourceSystem);
}

/** Molly for now: she and Crystal work the YouTube / TikTok leads. */
async function adLeadsTag(): Promise<string | null> {
  const t = config.telegram.adLeadsTag?.trim();
  if (t) return t.startsWith("@") ? t : `@${t}`;
  return parseRecruiterTelegram((await getSettings()).recruiterTelegram).get("molly") || null;
}

export function telegramConfigured() {
  return !!(config.telegram.botToken && config.telegram.chatId);
}

/**
 * Posts to the group. With a lead, every message after the first about that driver is a
 * reply to the first one, so the group can open one driver's whole history (calls,
 * texts, CDL photos) from a single message.
 */
async function postToGroup(method: string, body: Record<string, string | Blob>, leadId?: string, timeoutMs?: number, orgId?: string) {
  const token = config.telegram.botToken;
  if (!token || !config.telegram.chatId) throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not configured");
  const lead = leadId ? await db.lead.findUnique({ where: { id: leadId }, select: { telegramThread: true, org: { select: { isMain: true, telegramChatId: true } } } }) : null;
  const org = lead?.org ?? (orgId ? await db.organization.findUnique({ where: { id: orgId }, select: { isMain: true, telegramChatId: true } }) : null);
  // A team's drivers go to the team's own group, never to the company's; no group, no message.
  let configured = !org || org.isMain ? config.telegram.chatId : org.telegramChatId;
  // YouTube / TikTok drivers have their own group.
  if (leadId && config.telegram.adLeadsChatId && (await isAdLead(leadId))) configured = config.telegram.adLeadsChatId;
  if (!configured) return;
  const [threadChat, threadMsg] = (lead?.telegramThread ?? "").split(":");
  const post = async (chatId: string) => {
    const form = new FormData();
    for (const [k, v] of Object.entries({ chat_id: chatId, ...body })) form.set(k, v);
    if (threadMsg && threadChat === chatId) form.set("reply_parameters", JSON.stringify({ message_id: Number(threadMsg), allow_sending_without_reply: true }));
    return providerFetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", body: form, timeoutMs });
  };
  let chatId = movedChats.get(configured) ?? configured;
  let res;
  try {
    res = await post(chatId);
  } catch (e) {
    // The group became a supergroup (Telegram does this when some group settings change) and has a new id.
    const moved = (e as Error).message.match(/"migrate_to_chat_id":\s*(-?\d+)/)?.[1];
    if (!moved) throw e;
    movedChats.set(configured, moved);
    log.warn("Telegram group moved to a new chat id; set TELEGRAM_CHAT_ID to it", { from: configured, to: moved });
    chatId = moved;
    res = await post(chatId);
  }
  const sent = (await res.json().catch(() => null)) as { result?: { message_id?: number } } | null;
  // A lead's first message in this chat starts its thread (a thread from the old chat id cannot be replied to).
  if (leadId && !(threadMsg && threadChat === chatId) && sent?.result?.message_id) {
    await db.lead.updateMany({ where: { id: leadId, telegramThread: lead?.telegramThread ?? null }, data: { telegramThread: `${chatId}:${sent.result.message_id}` } });
  }
}

/** Old group chat id -> the supergroup id Telegram moved it to, until TELEGRAM_CHAT_ID is updated. */
const movedChats = new Map<string, string>();

export async function sendTelegram(text: string, leadId?: string) {
  await postToGroup("sendMessage", { text, parse_mode: "HTML", disable_web_page_preview: "true" }, leadId);
}

/** A private message to the owner only (Settings: your own chat id). False when no chat id is set. */
export async function sendOwnerTelegram(text: string): Promise<boolean> {
  const token = config.telegram.botToken;
  const chatId = (await getSettings()).ownerTelegramChatId.trim();
  if (!token || !chatId) return false;
  const res = await providerFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  const j = (await res.json()) as { ok: boolean; description?: string };
  if (!j.ok) throw new Error(`Telegram owner message failed: ${j.description ?? res.status}`);
  return true;
}

/** A message about a whole team (not one driver) to that team's group. */
export async function sendTeamTelegram(orgId: string, text: string) {
  await postToGroup("sendMessage", { text, parse_mode: "HTML", disable_web_page_preview: "true" }, undefined, undefined, orgId);
}

/**
 * The call's result, the reason a driver said no, the questions left unanswered, and the
 * short notes of the conversation, read from the transcript after the call.
 */
function notesLines(a: { outcome: string | null; summary: string | null; metrics: unknown }, talked: boolean): string[] {
  const n = ((a.metrics as { callNotes?: CallNotes } | null)?.callNotes ?? {}) as CallNotes;
  // Voicemail, call screening, a quick hang-up: nothing the driver said is worth a line.
  if (!talked && !["interested", "not_interested", "call_later"].includes(n.result ?? "") && !["INTERESTED", "NOT_INTERESTED", "CALLBACK"].includes(a.outcome ?? "")) return [];
  const no = a.outcome === "NOT_INTERESTED" || n.result === "not_interested";
  const out: string[] = [];
  if (no) out.push(`🔴 Not interested${n.reason ? `: ${esc(n.reason)}` : ""}`);
  else if (a.outcome === "INTERESTED" || n.result === "interested") out.push("🟢 Interested");
  else if (a.outcome === "CALLBACK" || n.result === "call_later") out.push("🕒 Asked to call later");
  else if (n.result === "unclear") out.push("⚪ Result unclear");
  const left = n.unanswered && cleanUnanswered(n.unanswered);
  if (!no && left) out.push(`❓ Not answered: ${esc(left)}`);
  if (a.summary) out.push(NOTES_MARK, esc(a.summary));
  return out;
}

const NOTES_MARK = "📝 Notes:";

const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** Visible length as Telegram counts it (entities count as one character). */
const shown = (s: string) => unesc(s).length;
const cutLine = (line: string, max: number) => (shown(line) > max ? esc(unesc(line).slice(0, max - 1)) + "…" : line);

/**
 * A recording's caption holds 1024 characters (an over-long one is refused and the whole card is
 * lost). The card is cut at a line, before the notes when it is long, and never inside "&amp;";
 * the rest follows as a reply message.
 */
export function splitCaption(text: string, max = 1024): { caption: string; rest: string | null } {
  if (shown(text) <= max) return { caption: text, rest: null };
  const lines = text.split("\n");
  const notesAt = lines.indexOf(NOTES_MARK);
  const head: string[] = [];
  let n = 0;
  for (const [i, raw] of lines.entries()) {
    if (i === notesAt && head.length) break;
    const line = cutLine(raw, max);
    const add = shown(line) + (head.length ? 1 : 0);
    if (n + add > max) break;
    head.push(line);
    n += add;
  }
  const tail = lines.slice(head.length);
  let rest = "";
  for (const raw of tail) {
    const line = cutLine(raw, 4000);
    if (shown(rest) + shown(line) + 1 > 4000) break;
    rest += (rest ? "\n" : "") + line;
  }
  return { caption: head.join("\n"), rest: rest || null };
}

const MISSED: Record<string, string> = { NO_ANSWER: "no answer", BUSY: "line busy", VOICEMAIL: "voicemail, hung up", FAILED: "call did not go through", CANCELED: "call canceled" };

/** The owner's driver card for one finished call: a full card when the driver talked, a one-line note otherwise, or null for demo records. */
export async function buildCallReport(attemptId: string): Promise<string | null> {
  const a = await db.callAttempt.findUnique({ where: { id: attemptId }, include: { lead: { include: { screening: true, campaign: true } } } });
  if (!a || a.lead.isDemo) return null;
  const l = a.lead;
  const slot = (k: string) => l.screening.find((f) => f.key === k && f.reportedValue)?.reportedValue ?? "";
  const v = (s: string | null | undefined) => esc((s ?? "").trim());
  const team = /team/i.test(slot("driving_type"));
  const name = v([l.firstName, l.lastName].filter(Boolean).join(" "));
  const tags = await recruiterTags(l.id);
  const retryLine = l.attemptCount >= l.campaign.maxAttempts ? `⛔ No more AI attempts; call manually`
    : l.nextContactAt ? `🔁 ${v(config.agentPersona.name)} will try again (attempt ${l.attemptCount} of ${l.campaign.maxAttempts})`
    : `⏹ No more AI calls${l.queueReason ? `: ${v(l.queueReason)}` : ""}`;
  if (!a.startedAt || a.status === "VOICEMAIL") {
    // Nobody picked up: still tell the group the call was made, so a missing card is never a mystery.
    const why = MISSED[a.status] ?? a.status.toLowerCase().replace(/_/g, " ");
    return [...tags, `📞 ${v(config.agentPersona.name)} AI called ${name || "a driver"}: ${why}`, `☎️ ${v(displayPhone(l.phoneE164))}`, retryLine].join("\n");
  }
  const secs = a.startedAt && a.endedAt ? Math.round((a.endedAt.getTime() - a.startedAt.getTime()) / 1000) : null;
  const ended = endedByText(whoEnded(a), config.agentPersona.name);
  const transferNote = Array.isArray(a.transcript) ? (a.transcript as { text?: string }[]).map((t) => /\[transfer(?::\s*([^\],]+))?/.exec(String(t.text ?? ""))).find(Boolean) : null;
  const transferred = !!transferNote;
  const transferTo = transferNote?.[1]?.trim();
  const endLine = transferred ? `🔀 ${v(config.agentPersona.name)} transferred the driver to ${transferTo && !/^(manager|office)$/i.test(transferTo) ? v(transferTo) : "the main line"}${secs !== null ? ` (${secs} sec call)` : ""}` : ended ? `📴 ${v(ended)}${secs !== null ? ` (${secs} sec call)` : ""}` : null;
  // The full card is for a call where the driver talked: answers saved in this call (an English
  // rating or a name check alone does not count) or a decision. A later voicemail or call
  // screening on a driver who talked before gets the short note, not their old card again.
  const talked = l.screening.some((f) => f.callAttemptId === a.id && f.reportedValue && !["english_level", "first_name"].includes(f.key))
    || ["INTERESTED", "NOT_INTERESTED", "CALLBACK", "HUMAN_REQUESTED"].includes(a.outcome ?? "");
  if (!talked) {
    return [
      ...tags,
      a.direction === "INBOUND"
        ? `📲 ${name || "A driver"} called ${v(config.agentPersona.name)} AI himself${secs !== null ? ` (${secs} sec)` : ""}: ${transferred ? "asked for a person" : "no answers collected"}`
        : `📞 ${v(config.agentPersona.name)} AI called ${name || "a driver"}${secs !== null ? ` (${secs} sec)` : ""}: ${transferred ? "driver asked for a person" : "no answers collected"}`,
      `☎️ ${v(displayPhone(l.phoneE164))}`,
      ...reviveLine(l),
      ...(await referralLines(l.id)),
      ...(endLine ? [endLine] : []),
      ...lastDriverLines(a.transcript),
      ...recruiterCallLine(l),
      ...notesLines(a, false),
      retryLine,
    ].join("\n");
  }
  const fit = fitScore(answersOf(l.screening), fitRulesFrom((await getSettings()).fitRules));
  return [
    ...tags,
    // A driver who called our number himself (Remzi wants it marked on the card).
    `👔Recruiter: ${v(config.agentPersona.name)} AI${a.direction === "INBOUND" ? " (called himself)" : ""}`,
    ...reviveLine(l),
    `🥸Driver type: ${team ? "Team" : "Solo"}`,
    `🗒Driver name: ${name}`,
    `🌍State: ${v(l.state || slot("home_location"))}`,
    `🏠Home time: ${v(slot("home_time"))}`,
    `📈Experience: ${v(slot("experience_years"))}`,
    `🏢Companies (3 yrs): ${v(slot("recent_companies"))}`,
    `🛣OTR/local: ${v(slot("work_type"))}`,
    `💥Accidents: ${v(slot("accident_details") || slot("accidents_at_fault"))}`,
    `💵Payment: asking: ${v(slot("rate_expectation"))}`,
    `🚛can drive: ${v(slot("weekly_miles"))}`,
    `🗣 English: ${v(slot("english_level"))}`,
    `✅ Ready date: ${v(slot("start_date"))}`,
    `☎️Phone number : ${v(displayPhone(l.phoneE164))}`,
    `⭐ Fit: ${v(fitText(fit))}`,
    ...(await referralLines(l.id)),
    ...recruiterCallLine(l),
    ...(endLine ? [endLine] : []),
    ...notesLines(a, true),
  ].join("\n");
}

/** Calls shorter than this are not posted (voicemail, a quick hang-up, a "call me later"). */
export const TELEGRAM_MIN_CALL_SECS = 60;

/**
 * Whether a finished call goes to the Telegram group at all (Remzi, 2026-11-03: recruiters only
 * want real conversations). Posted: a transfer to a recruiter, or an answered call of a minute
 * or more where the driver talked (answers saved or a decision). Not posted: no answer, busy,
 * voicemail, short calls, long voicemails. The site still shows every attempt.
 */
export async function callWorthPosting(attemptId: string): Promise<boolean> {
  const a = await db.callAttempt.findUnique({ where: { id: attemptId }, include: { lead: { include: { screening: true } } } });
  if (!a || !a.startedAt || !a.endedAt || a.status === "VOICEMAIL") return false;
  const transferred = Array.isArray(a.transcript) && (a.transcript as { text?: string }[]).some((t) => /\[transfer\b/.test(String(t.text ?? "")));
  if (transferred) return true;
  const secs = (a.endedAt.getTime() - a.startedAt.getTime()) / 1000;
  if (secs < TELEGRAM_MIN_CALL_SECS) return false;
  const n = ((a.metrics as { callNotes?: CallNotes } | null)?.callNotes ?? {}) as CallNotes;
  return a.lead.screening.some((f) => f.callAttemptId === a.id && f.reportedValue && !["english_level", "first_name"].includes(f.key))
    || ["INTERESTED", "NOT_INTERESTED", "CALLBACK", "HUMAN_REQUESTED"].includes(a.outcome ?? "")
    || ["interested", "not_interested", "call_later"].includes(n.result ?? "");
}

/** "New YouTube lead" message in the ad leads group; the call card later replies under it. */
export async function sendNewAdLeadToTelegram(leadId: string) {
  if (!telegramConfigured()) return { sent: false, reason: "not configured" };
  const l = await db.lead.findUnique({ where: { id: leadId }, include: { sourceRecords: { orderBy: { createdAt: "asc" }, take: 1 } } });
  if (!l || l.isDemo) return { sent: false, reason: "nothing to send" };
  const rec = l.sourceRecords[0];
  const src = rec?.sourceSystem === "TIKTOK" ? "TikTok" : rec?.sourceSystem === "GOOGLE_ADS" ? "YouTube" : "Video ad";
  const a = ((rec?.raw as { answers?: Record<string, string> } | null)?.answers ?? {}) as Record<string, string>;
  const ans = (re: RegExp) => Object.entries(a).find(([k, v]) => re.test(k) && v.trim())?.[1]?.trim();
  const sap = ans(/sap|drug|alcohol/);
  const sapYes = !!sap && /^(y|yes|true)/i.test(sap);
  await sendTelegram([
    ...(await recruiterTags(l.id)),
    `🆕 New ${src} lead`,
    `🗒 ${esc([l.firstName, l.lastName].filter(Boolean).join(" ") || "Driver")}`,
    `☎️ ${esc(displayPhone(l.phoneE164))}`,
    ...(l.state ? [`📍 ${esc(l.state)}`] : []),
    ...(ans(/^position$|solo|team/) ? [`🚛 ${esc(ans(/^position$|solo|team/)!)}`] : []),
    ...(ans(/experience|years/) ? [`🪪 CDL-A: ${esc(ans(/experience|years/)!)}`] : []),
    ...(sap ? [`⚠️ SAP: ${esc(sap)}`] : []),
    sapYes ? `🤖 ${config.agentPersona.name} will not call (SAP yes)` : `🤖 ${config.agentPersona.name} will call`,
  ].join("\n"), l.id);
  return { sent: true };
}

export async function sendCallReport(attemptId: string) {
  if (!telegramConfigured()) return { sent: false, reason: "not configured" };
  if (!(await callWorthPosting(attemptId))) return { sent: false, reason: "not a conversation" };
  const text = await buildCallReport(attemptId);
  if (!text) return { sent: false, reason: "nothing to report" };
  const a = await db.callAttempt.findUnique({ where: { id: attemptId }, include: { lead: true } });
  if (a?.recordingKey) {
    // The card goes as the caption of the call recording.
    const data = await getAdapters().storage.get(a.recordingKey);
    const who = [a.lead.firstName, a.lead.lastName].filter(Boolean).join(" ") || "driver";
    const audio = new File([new Uint8Array(data)], `${who.replace(/[^A-Za-z0-9]+/g, "_")}_call.${a.recordingKey.split(".").pop()}`, { type: recordingMime(a.recordingKey) });
    // A caption holds 1024 characters: a long card's notes follow as a reply.
    const { caption, rest } = splitCaption(text);
    await postToGroup("sendAudio", { caption, parse_mode: "HTML", audio }, a.leadId, 120_000);
    if (rest) await sendTelegram(rest, a.leadId);
    return { sent: true, withRecording: true };
  }
  await sendTelegram(text, a?.leadId);
  return { sent: true };
}

/** Tells the group a driver answered one of our texts (the missed-call text, usually). */
export async function sendSmsReplyToTelegram(leadId: string, text: string) {
  const l = await db.lead.findUnique({ where: { id: leadId } });
  if (!l || l.isDemo) return { sent: false };
  const name = esc([l.firstName, l.lastName].filter(Boolean).join(" ") || "A driver");
  await sendTelegram([...(await recruiterTags(l.id)), `💬 ${name} replied by text:`, `"${esc(text)}"`, `☎️ ${esc(displayPhone(l.phoneE164))}`].join("\n"), l.id);
  return { sent: true };
}

/** "⏰ Recruiter call: …" for a call Crystal booked after hours, while it is still ahead. */
function recruiterCallLine(l: { recruiterCallAt: Date | null; timezone: string | null }): string[] {
  if (!l.recruiterCallAt || l.recruiterCallAt.getTime() < Date.now()) return [];
  return [`⏰ Recruiter call booked: ${esc(formatLocal(l.recruiterCallAt, l.timezone))} driver time (${officeClock(l.recruiterCallAt)} Tashkent)`];
}

/**
 * 5 minutes before a recruiter call Crystal booked after hours: a reply in the driver's thread
 * tagging the recruiter of the sheet tab the driver is in now.
 */
export async function sendRecruiterCallReminder(leadId: string, at: Date) {
  if (!telegramConfigured()) return { sent: false, reason: "not configured" };
  const l = await db.lead.findUnique({ where: { id: leadId }, include: { assignedTo: { select: { name: true } } } });
  // The call was moved or cancelled since it was booked.
  if (!l || l.isDemo || l.optedOutAt || l.recruiterCallAt?.getTime() !== at.getTime()) return { sent: false, reason: "no longer booked" };
  const tags = (await recruiterTags(l.id)).filter((t) => t.startsWith("@"));
  const name = esc([l.firstName, l.lastName].filter(Boolean).join(" ") || "this driver");
  await sendTelegram([
    ...(tags.length ? tags : [l.assignedTo ? `👤 ${esc(l.assignedTo.name)}` : "👤 No recruiter tab yet"]),
    `⏰ You have a scheduled call to this driver at ${esc(formatLocal(at, l.timezone))} driver time (${officeClock(at)} Tashkent)`,
    `🗒 ${name}`,
    `☎️ ${esc(displayPhone(l.phoneE164))}`,
  ].join("\n"), l.id);
  return { sent: true };
}

/** Celebrates a hire Crystal's lead turned into (set by a recruiter on the lead page). */
export async function sendHiredToTelegram(leadId: string, by: string) {
  const l = await db.lead.findUnique({ where: { id: leadId } });
  if (!l || l.isDemo) return { sent: false };
  const name = esc([l.firstName, l.lastName].filter(Boolean).join(" ") || "A driver");
  await sendTelegram([...(await recruiterTags(l.id)), `🎉 ${name} was HIRED (marked by ${esc(by)})`, `Lead from ${config.agentPersona.name} AI, came in ${l.createdAt.toISOString().slice(0, 10)}`].join("\n"), l.id);
  return { sent: true };
}

/** Tells the group a driver signed the record check authorization. */
export async function sendConsentToTelegram(consentId: string) {
  if (!telegramConfigured()) return { sent: false, reason: "not configured" };
  const c = await db.recordCheckConsent.findUnique({ where: { id: consentId }, include: { lead: true } });
  if (!c || c.lead.isDemo) return { sent: false, reason: "nothing to send" };
  const name = [c.lead.firstName, c.lead.lastName].filter(Boolean).join(" ");
  await sendTelegram([
    ...(await recruiterTags(c.leadId)),
    `✅ Record check consent: AGREED`,
    `🗒 ${esc(name)}`,
    `☎️ ${esc(displayPhone(c.lead.phoneE164))}`,
    `✍️ Signed as: ${esc(c.fullName)}`,
    `🕒 ${c.createdAt.toISOString().replace("T", " ").slice(0, 16)} UTC`,
  ].join("\n"), c.leadId);
  return { sent: true };
}

/** Sends one uploaded driver file (CDL / medical card) to the group with the driver's name and phone. */
export async function sendDocumentToTelegram(documentId: string) {
  const token = config.telegram.botToken;
  const chatId = config.telegram.chatId;
  if (!token || !chatId) return { sent: false, reason: "not configured" };
  const d = await db.document.findUnique({ where: { id: documentId }, include: { lead: true } });
  if (!d || d.deletedAt || d.lead.isDemo) return { sent: false, reason: "nothing to send" };
  const data = await getAdapters().storage.get(d.storageKey);
  const name = [d.lead.firstName, d.lead.lastName].filter(Boolean).join(" ");
  const caption = [...(await recruiterTags(d.leadId)), `📎 CDL / medical card`, `🗒 ${name}`, `☎️ ${displayPhone(d.lead.phoneE164)}`].join("\n");
  const document = new File([new Uint8Array(data)], `${(name || "driver").replace(/[^A-Za-z0-9]+/g, "_")}.${d.storageKey.split(".").pop()}`, { type: d.mimeType });
  await postToGroup("sendDocument", { caption, document }, d.leadId, 60_000);
  return { sent: true };
}

/** An old lead Crystal called on purpose: what the sheet said about the driver back then. */
function reviveLine(l: { reviveFrom?: string | null; reviveTab?: string | null }) {
  return l.reviveFrom ? [`♻️ Old lead: was "${esc(l.reviveFrom)}"${l.reviveTab ? ` in the ${esc(l.reviveTab)} tab` : ""}`] : [];
}

/** Driver friends referred on the call, and who referred this driver. Recruiters call the friends. */
async function referralLines(leadId: string) {
  const [friends, by] = await Promise.all([referralsOf(leadId), referrerOf(leadId)]);
  return [
    ...friends.map((f) => `🤝 Referral: ${esc([f.firstName, f.lastName].filter(Boolean).join(" ") || "no name")} ${esc(displayPhone(f.phoneE164))} (recruiter calls)`),
    ...(by ? [`🤝 Referred by ${esc(by.name)} ${esc(by.phone)}`] : []),
  ];
}
