import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { checkCard, checkPhotos, checkReport, experienceYears, isDriverCard, lastName, parseDriverCard, parsePhotoDocs, parseReport, pdfText } from "../src/lib/driver-check";

const CARD = `👨‍💼Recruiter: Daniel
🤠Driver type: Solo
🗒Driver name: Mobley, Takhai A
🧬Nationality/Language:   American
🪪 Green card/ work-auth/Citizen: Citizen
🌍 State: NC
🪪 CDL state: NC
💳 CDL type non domiciled//domiciled : Domiciled
🏠Home time: 4 WEEKS 4 DAYS OFF
📈Experience: 3 YEARS
📦 Amazon experience:
💵Payment: asking :  0.95 with incab
🚛can drive: 4500
🌙 Night time driving: Late delivery ok, preferably not midnight PU
🗣 English:   good
✅ Ready date:
📝Note: NO ESCROW
☎️Phone number`;

const NOW = new Date("2026-12-09T12:00:00Z");

describe("driver card", () => {
  it("reads the recruiter's card", () => {
    const f = parseDriverCard(CARD);
    expect(isDriverCard(CARD)).toBe(true);
    expect(f).toMatchObject({ recruiter: "Daniel", type: "Solo", name: "Mobley, Takhai A", state: "NC", cdlState: "NC", cdlType: "Domiciled", experience: "3 YEARS", amazon: "", ready: "", note: "NO ESCROW", payment: "asking :  0.95 with incab" });
    expect(lastName(f.name)).toBe("mobley");
    expect(lastName("Takhai Mobley")).toBe("mobley");
    expect(isDriverCard("Steve approved")).toBe(false);
  });
  it("experience in years", () => {
    expect(experienceYears("3 YEARS")).toBe(3);
    expect(experienceYears("1 year 6 months")).toBe(1.5);
    expect(experienceYears("18 months")).toBe(1.5);
    expect(experienceYears("2.5 yrs")).toBe(2.5);
    expect(experienceYears("since 2019")).toBe(null);
  });
  it("flags missing fields and short experience", () => {
    const c = checkCard(parseDriverCard(CARD));
    expect(c.flags).toEqual(["Card is missing: Ready date"]);
    const short = checkCard(parseDriverCard(CARD.replace("3 YEARS", "1 year 6 months").replace("Domiciled", "Non domiciled").replace("🌍 State: NC", "🌍 State: TX")));
    expect(short.flags.join("\n")).toMatch(/solo needs 2 years/);
    expect(short.flags.join("\n")).toMatch(/EAD/);
    expect(short.flags.join("\n")).toMatch(/Lives in TX, CDL from NC/);
  });
});

describe("photos", () => {
  const reply = JSON.stringify({ documents: [
    { doc_type: "CDL", full_name: "TAKHAI A MOBLEY", state: "NC", license_class: "A", expiration_date: "2029-09-18", birth_date: "1997-09-18", restrictions: null },
    { doc_type: "medical card", full_name: "Takhai Mobley", state: null, license_class: null, expiration_date: "2026-12-20", birth_date: null },
  ] });
  it("checks CDL, age and medical card, never prints the birth date", () => {
    const docs = parsePhotoDocs("```json\n" + reply + "\n```");
    const r = checkPhotos(docs, parseDriverCard(CARD), NOW);
    expect(r.ok).toContain("CDL class A NC, valid to 2029-09-18");
    expect(r.ok).toContain("Age 23+");
    expect(r.flags).toEqual(["Medical card expires 2026-12-20 (in 10 days): renew at least 1 week before"]);
    expect([...r.flags, ...r.ok].join(" ")).not.toMatch(/1997/);
    expect(r.medExpires).toBe("2026-12-20");
  });
  it("young driver, class B, no medical card", () => {
    const docs = parsePhotoDocs(JSON.stringify({ documents: [{ doc_type: "CDL", full_name: "JOHN SMITH", state: "TX", license_class: "B", expiration_date: "2025-01-01", birth_date: "2005-01-01" }] }));
    const r = checkPhotos(docs, parseDriverCard(CARD), NOW);
    expect(r.flags).toEqual(expect.arrayContaining([
      "CDL is class B, Safety needs class A", "CDL expired on 2025-01-01", "Card says CDL state NC, the CDL photo is TX",
      "Name on the CDL (JOHN SMITH) does not match the card", "Driver is 21: Safety needs 23 or older", "No medical card photo found (Safety needs a clear photo)",
    ]));
  });
});

describe("MVR and PSP", () => {
  it("MVR: violations, accident, medical mismatch", () => {
    const r = parseReport(JSON.stringify({
      report: "MVR", name: "MOBLEY TAKHAI", license_status: "VALID", license_class: "A", license_state: "NC", other_licenses: ["SC"],
      medical_status: "CERTIFIED", medical_expiration: "2027-01-05",
      violations: [{ date: "2025-04-02", description: "SPEEDING 16 MPH OVER" }, { date: "2020-01-01", description: "OLD SPEEDING" }],
      accidents: [{ date: "2026-03-10", description: "PROPERTY DAMAGE" }], suspensions: [],
    }))!;
    const c = checkReport(r, "2026-12-20", NOW);
    expect(c.ok).toContain("MVR: license VALID, class A NC");
    expect(c.flags).toEqual(expect.arrayContaining([
      "MVR: other licenses listed (SC): run an MVR for each, only one may be active",
      "MVR medical expiration 2027-01-05 does not match the medical card photo (2026-12-20)",
      "MVR: serious violation 2025-04-02 SPEEDING 16 MPH OVER",
      "MVR: accident 2026-03-10 PROPERTY DAMAGE: if it could be at fault, get the accident report",
    ]));
    expect(c.flags.join(" ")).not.toMatch(/OLD SPEEDING/);
  });
  it("PSP: experience span and PEV carriers", () => {
    const r = parseReport(JSON.stringify({
      report: "PSP", inspections_count: 6, first_inspection: "2025-02-01", last_inspection: "2026-10-01", driver_oos: 0, accidents: [],
      carriers: [{ name: "ABC TRANSPORT LLC", first_date: "2025-02-01", last_date: "2026-10-01" }, { name: "OLD CARRIER", first_date: "2019-01-01", last_date: "2020-01-01" }],
    }))!;
    const c = checkReport(r, null, NOW);
    expect(c.flags).toEqual(["PSP: 6 inspections from 2025-02-01 to 2026-10-01 (1.7 years): not enough alone to prove 2 years, add PEVs or first/last paystubs"]);
    expect(c.carriers).toEqual(["ABC TRANSPORT LLC (2025-02-01 to 2026-10-01)"]);
  });
  it("reads a PDF's text", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText("MOTOR VEHICLE RECORD  LICENSE STATUS VALID  CLASS A", { x: 40, y: 700, size: 12, font });
    const text = await pdfText(Buffer.from(await doc.save()));
    expect(text).toMatch(/LICENSE STATUS VALID/);
  });
});

describe("group flow", () => {
  it("card + photos, then PDFs: answers the card twice, keeps Safety's reply", async () => {
    const { vi } = await import("vitest");
    const { db } = await import("../src/lib/db");
    const { handleGroupMessage, runDriverCheck } = await import("../src/lib/driver-check");
    process.env.TELEGRAM_BOT_TOKEN = "t"; process.env.TELNYX_API_KEY = "k";
    await db.driverCheck.deleteMany(); await db.telegramMedia.deleteMany(); await db.job.deleteMany();
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage();
    for (let i = 0; i < 12; i++) page.drawText(`FMCSA PSP report line ${i} MOBLEY TAKHAI inspection data and crash history text`, { x: 20, y: 760 - i * 20, size: 10, font });
    const pdf = Buffer.from(await doc.save());
    const sent: { chat_id: string; text: string; reply_parameters: { message_id: number } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/getFile")) return new Response(JSON.stringify({ result: { file_path: u.includes("pdf") ? "d/x.pdf" : "p/x.jpg" } }));
      if (u.includes("/file/bot")) return new Response(u.endsWith(".pdf") ? pdf : Buffer.from("jpg"));
      if (u.includes("sendMessage")) { sent.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true })); }
      if (u.includes("telnyx")) {
        const body = String(init?.body);
        const content = body.includes("image_url")
          ? JSON.stringify({ documents: [{ doc_type: "CDL", full_name: "TAKHAI MOBLEY", state: "NC", license_class: "A", expiration_date: "2029-09-18", birth_date: "1997-09-18" }, { doc_type: "medical card", expiration_date: "2027-06-01" }] })
          : JSON.stringify({ report: "PSP", inspections_count: 9, first_inspection: "2023-05-01", last_inspection: "2026-11-01", driver_oos: 0, carriers: [{ name: "ABC TRANSPORT LLC", first_date: "2023-05-01", last_date: "2026-11-01" }] });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
      }
      throw new Error(`unexpected ${u}`);
    });
    const chat = { id: -1001, type: "supergroup", title: "2-team internal" };
    const photo = (id: number, caption?: string) => ({ message_id: id, chat, media_group_id: "g1", caption, photo: [{ file_id: `small${id}`, width: 10, height: 10 }, { file_id: `big${id}`, width: 900, height: 600 }] });
    await handleGroupMessage(photo(10), NOW);
    await handleGroupMessage(photo(11), NOW);
    await handleGroupMessage(photo(12, CARD), NOW);
    const check = await db.driverCheck.findFirstOrThrow();
    expect(check.driverName).toBe("Mobley, Takhai A");
    await runDriverCheck(check.id, NOW);
    expect(sent).toHaveLength(1);
    expect(sent[0].reply_parameters.message_id).toBe(12);
    expect(sent[0].text).toMatch(/Pre-check: Mobley, Takhai A/);
    expect(sent[0].text).toMatch(/not a Safety decision/);
    expect(sent[0].text).toMatch(/Card is missing: Ready date/);
    expect(sent[0].text).toMatch(/CDL class A NC, valid to 2029-09-18/);
    expect(sent[0].text).toMatch(/PSP/);
    await runDriverCheck(check.id, NOW); // nothing new: no message
    expect(sent).toHaveLength(1);
    await handleGroupMessage({ message_id: 13, chat, document: { file_id: "pdf1", file_name: "PSP, Mobley, Takhai A.pdf", mime_type: "application/pdf" } }, NOW);
    expect(await db.job.count({ where: { type: "driver-check.run" } })).toBe(2);
    await runDriverCheck(check.id, NOW);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toMatch(/MVR \/ PSP check/);
    expect(sent[1].text).toMatch(/9 inspections from 2023-05-01 to 2026-11-01 \(3\.5 years\)/);
    expect(sent[1].text).toMatch(/ABC TRANSPORT LLC/);
    await handleGroupMessage({ message_id: 14, chat, from: { first_name: "Steve" }, text: "Approved, bring him", reply_to_message: { message_id: 12 } }, NOW);
    expect((await db.driverCheck.findFirstOrThrow()).safetyReply).toBe("Steve: Approved, bring him");
    vi.unstubAllGlobals();
  });
});
