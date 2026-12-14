import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { assess, checkCard, declines, milesCheck, checkPhotos, experienceYears, pspExperience, sameName, isDriverCard, lastName, namesDriver, pdfForCheck, parseDriverCard, parsePhotoDocs, parseReport, pdfText } from "../src/lib/driver-check";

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
  it("finds the MVR/PSP for a card", () => {
    expect(namesDriver("Abdulwahab Sheimo", "MVR ABDULWAHAB SHEIME 12.11.2026")).toBe(true);
    expect(namesDriver("Abdulwahab Sheimo", "PSP ABDULWAHAB SHEIME.pdf")).toBe(true);
    expect(namesDriver("Mobley, Takhai A", "MVR, Mobley, Takhai A.pdf")).toBe(true);
    expect(namesDriver("John Smith", "MVR, Smyth, Jon.pdf")).toBe(true);
    expect(namesDriver("John Smith", "MVR, Brown, John.pdf")).toBe(false);
    expect(namesDriver("Abdulwahab Sheimo", "MVR John Brown.pdf")).toBe(false);
    expect(namesDriver("Ali Khan", "MVR Ali Kan.pdf")).toBe(false);
    const c = { cardMessageId: 10, botMessageIds: "12,13", driverName: "Abdulwahab Sheimo" };
    expect(pdfForCheck(c, { replyToId: 10, fileName: "report.pdf", caption: null })).toBe(true);
    expect(pdfForCheck(c, { replyToId: 13, fileName: "report.pdf", caption: null })).toBe(true);
    expect(pdfForCheck(c, { replyToId: 99, fileName: "report.pdf", caption: null })).toBe(false);
  });
  it("reads Steve's minimum card", () => {
    const t = "Name: ALBERTO CARDENAS MACHADO\nPhone: +1 (502) 240-4457\nEmail: a@b.com\nPayment Type: Per Mile\nCPM: 0,85$\nIn Cab: yes\nMiles Per Day: 800-900\nLegal Status: Green Card\nResidence type: Home\nLaanguage: English\nHome Address: 89824 COLLIER LN LOUISVILLE, KY 40219\nCannot drive states:  NYC, Jersey city";
    const f = parseDriverCard(t);
    expect(isDriverCard(t)).toBe(true);
    expect(f).toMatchObject({ name: "ALBERTO CARDENAS MACHADO", auth: "Green Card", milesDay: "800-900", payment: "Per Mile", nationality: "English" });
    expect(f.miles).toBeUndefined();
    expect(milesCheck(f.miles)).toBe(null);
    expect(lastName(f.name)).toBe("machado");
    expect(isDriverCard("Name: John\nOK")).toBe(false);
  });
  it("can drive", () => {
    expect(milesCheck("4500")).toBe(null);
    expect(milesCheck("3000-3500")).toBe("ask");
    expect(milesCheck("3,500 miles")).toBe("ask");
    expect(milesCheck("3500+")).toBe(null);
    expect(milesCheck("4000+")).toBe(null);
    expect(milesCheck("4000-4500")).toBe(null);
    expect(milesCheck("")).toBe(null);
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
    { doc_type: "medical card", full_name: "Takhai Mobley", state: null, license_class: null, expiration_date: "2026-12-20", birth_date: null, national_registry_number: "1234-567-890" },
  ] });
  it("checks CDL, age and medical card, keeps the age not the birth date", () => {
    const docs = parsePhotoDocs("```json\n" + reply + "\n```", NOW);
    expect(docs[0].age).toBe(29);
    expect(JSON.stringify(docs)).not.toMatch(/1997/);
    expect(docs[1].nrn).toBe("1234567890");
    const r = checkPhotos(docs, parseDriverCard(CARD), NOW);
    expect(r.ok).toContain("CDL class A NC, valid to 2029-09-18");
    expect(r.ok).toContain("Age 23+");
    expect(r.flags).toEqual(["Medical card expires 2026-12-20 (in 10 days): renew at least 1 week before"]);
  });
  it("young driver, class B, no medical card", () => {
    const docs = parsePhotoDocs(JSON.stringify({ documents: [{ doc_type: "CDL", full_name: "JOHN SMITH", state: "TX", license_class: "B", expiration_date: "2025-01-01", birth_date: "2005-01-01" }] }), NOW);
    const r = checkPhotos(docs, parseDriverCard(CARD), NOW);
    expect(r.flags).toEqual(expect.arrayContaining([
      "CDL is class B, Safety needs class A", "CDL expired on 2025-01-01", "Card says CDL state NC, the CDL photo is TX",
      "Driver is 21: Safety needs 23 or older", "No medical card photo found (Safety needs a clear photo)",
    ]));
  });
});

describe("MVR and PSP", () => {
  const photos = parsePhotoDocs(JSON.stringify({ documents: [
    { doc_type: "CDL", full_name: "TAKHAI A MOBLEY", state: "NC", license_class: "A", expiration_date: "2029-09-18", birth_date: "1997-09-18" },
    { doc_type: "medical card", full_name: "TAKHAI MOBLEY", expiration_date: "2027-06-01", national_registry_number: "1234567890" },
  ] }), NOW);
  const mvr = parseReport(JSON.stringify({
    report: "MVR", name: "MOBLEY, TAKHAI ASANTE", license_status: "VALID", license_class: "A", license_state: "NC", other_licenses: [],
    medical_status: "CERTIFIED", medical_expiration: "2027-06-01", medical_examiner_registry_number: "1234567890",
    violations: [{ date: "2025-04-02", description: "SPEEDING 9 MPH OVER", moving: true }, { date: "2024-01-05", description: "EXPIRED REGISTRATION", moving: false }, { date: "2020-01-01", description: "OLD SPEEDING", moving: true }],
    accidents: [], suspensions: [],
  }))!;
  const psp = parseReport(JSON.stringify({
    report: "PSP", name: "TAKHAI MOBLEY", inspections_count: 6, accidents: [],
    inspection_violations: [{ date: "2026-02-03", description: "395.8 Log violation", moving: false, out_of_service: false }],
    carriers: [{ name: "ABC TRANSPORT LLC", first_date: "2025-02-01", last_date: "2026-10-01", inspections: 5 }, { name: "XYZ LLC", first_date: "2025-06-01", last_date: "2025-08-01", inspections: 1 }],
  }))!;
  it("names match, NR number matches, violations listed, experience from PSP, chance", () => {
    expect(sameName("MOBLEY, TAKHAI ASANTE", "Takhai A Mobley")).toBe(true);
    expect(sameName("MOBLEY, TAKHAI", "JOHN MOBLEY")).toBe(false);
    expect(pspExperience(psp.carriers)).toBeCloseTo(1.66, 1);
    const a = assess(parseDriverCard(CARD), photos, [mvr, psp], NOW);
    expect(a.ok).toContain("Med card matches with MVR");
    expect(a.mvr).toEqual(["2025-04-02 · SPEEDING 9 MPH OVER · moving", "2024-01-05 · EXPIRED REGISTRATION · non-moving"]);
    expect(a.psp).toEqual(["2026-02-03 · 395.8 Log violation · non-moving"]);
    expect(a.experience[0]).toBe("ABC TRANSPORT LLC: 5 inspections, 2025-02-01 to 2026-10-01");
    expect(a.experience.join(" ")).not.toMatch(/Approximately/);
    expect(a.experience).toContain("Need about 0.3 more years of proof: PEVs or first and last paystub per company");
    expect(a.carriers).toEqual(["ABC TRANSPORT LLC", "XYZ LLC"]);
    expect(a.chance).toBe(55); // 71 - 5 moving - 10 experience = 56 -> 55
    expect(a.flags).toEqual([]);
  });
  it("DUI, careless or reckless driving: a decline at any date", () => {
    const p2 = { ...psp, inspectionViolations: [{ date: "2025-03-02", what: "392.2C CARELESS DRIVING", moving: true }] };
    const m2 = { ...mvr, violations: [{ date: "2019-05-01", what: "DWI", moving: true }, { date: "2025-01-01", what: "SPEEDING 9 MPH OVER", moving: true }] };
    expect(declines([m2, p2])).toEqual([
      { label: "DUI", kind: "MVR", date: "2019-05-01", what: "DWI" },
      { label: "Careless driving", kind: "PSP", date: "2025-03-02", what: "392.2C CARELESS DRIVING" },
    ]);
    expect(declines([mvr, psp])).toEqual([]);
    // Mobley: Steve declined "drugs and/or alcohol" for this MVR line.
    const m3 = { ...mvr, suspensions: [{ date: "2024-10-24", what: "CDL DISQ GS20-17.4(L) MINIMUM 30 DA" }, { date: "2024-10-24", what: "CDL DISQUALIFICATION GS20-17.4(L)" }] };
    expect(declines([m3]).map((d) => d.label)).toEqual(["Drugs and/or alcohol", "Drugs and/or alcohol"]);
    expect(declines([{ ...mvr, suspensions: [{ date: "2025-01-01", what: "CDL DISQUALIFICATION MAJOR OFFENSE" }] }])).toEqual([]); // any other disqualification: not an automatic decline (Remzi)
  });
  it("mismatches and blockers", () => {
    const other = { ...mvr, name: "JOHN SMITH", nrn: "999999", violations: [{ date: "2025-01-01", what: "DUI", moving: true }] };
    const a = assess(parseDriverCard(CARD), photos, [other, psp], NOW);
    expect(a.flags).toEqual(expect.arrayContaining([
      "CDL and MVR not matching",
      expect.stringMatching(/^Med card and MVR not matching \(card \/ MVR: NR number \d+ \/ 999999/),
    ]));
    expect(a.chance).toBe(5);
    expect(a.why).toContain("very low: DUI / drug or alcohol");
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
    const mdoc = await PDFDocument.create();
    const mfont = await mdoc.embedFont(StandardFonts.Helvetica);
    const mpage = mdoc.addPage();
    for (let i = 0; i < 12; i++) mpage.drawText(`MOTOR VEHICLE RECORD line ${i} MOBLEY TAKHAI license status valid class A no violations`, { x: 20, y: 760 - i * 20, size: 10, font: mfont });
    const mvrPdf = Buffer.from(await mdoc.save());
    const sent: { chat_id: string; text: string; reply_parameters: { message_id: number } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/getFile")) return new Response(JSON.stringify({ result: { file_path: u.includes("mvr") ? "d/mvr.pdf" : u.includes("pdf") ? "d/x.pdf" : "p/x.jpg" } }));
      if (u.includes("/file/bot")) return new Response(u.endsWith("mvr.pdf") ? mvrPdf : u.endsWith(".pdf") ? pdf : Buffer.from("jpg"));
      if (u.includes("sendMessage")) { sent.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 900 + sent.length } })); }
      if (u.includes("telnyx")) {
        const body = String(init?.body);
        const content = body.includes("image_url")
          ? JSON.stringify({ documents: [{ doc_type: "CDL", full_name: "TAKHAI MOBLEY", state: "NC", license_class: "A", expiration_date: "2029-09-18", birth_date: "1997-09-18" }, { doc_type: "medical card", expiration_date: "2027-06-01" }] })
          : body.includes("MOTOR VEHICLE") ? JSON.stringify({ report: "MVR", full_name: "TAKHAI MOBLEY", license_status: "VALID", license_class: "A", violations: [] })
          : JSON.stringify({ report: "PSP", inspections_count: 9, first_inspection: "2023-05-01", last_inspection: "2026-11-01", driver_oos: 0, carriers: [{ name: "ABC TRANSPORT LLC", first_date: "2023-05-01", last_date: "2026-11-01", inspections: 9 }] });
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
    expect(sent[0].text).toMatch(/Driver check: Mobley, Takhai A/);
    expect(sent[0].text).not.toMatch(/not a Safety decision|Card is missing|Looks fine|Before tagging Safety/);
    expect(sent[0].text).toMatch(/PSP/);
    await runDriverCheck(check.id, NOW); // nothing new: no message
    expect(sent).toHaveLength(1);
    await handleGroupMessage({ message_id: 13, chat, document: { file_id: "pdf1", file_name: "PSP, Mobley, Takhai A.pdf", mime_type: "application/pdf" } }, NOW);
    expect(await db.job.count({ where: { type: "driver-check.run" } })).toBe(2);
    await runDriverCheck(check.id, NOW);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toMatch(/Can get approval: ~\d+%<\/b>\n/);
    expect(sent[1].text).not.toMatch(/Steve's past|Same driver/);
    expect(sent[1].text).toMatch(/E contact added to NE\?/);
    expect(sent[1].text).toMatch(/ABC TRANSPORT LLC: 9 inspections, 2023-05-01 to 2026-11-01/);
    expect(sent[1].text).toMatch(/ABC TRANSPORT LLC/);
    // A "yes" that answers nothing of the bot's is ignored; a "yes" replying to the bot's question is the answer.
    await handleGroupMessage({ message_id: 15, chat, from: { first_name: "Dan" }, text: "yes" }, NOW);
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toMatch(/PSP to app done\?/);
    // One answered: the bot asks the other; both answered: g2g.
    await handleGroupMessage({ message_id: 16, chat, from: { first_name: "Dan" }, text: "E contact added" }, NOW);
    expect(sent).toHaveLength(3);
    expect(sent[2].text).toBe("✅ Noted\n<b>❓ PSP to app done?</b>");
    await handleGroupMessage({ message_id: 17, chat, from: { first_name: "Dan" }, text: "yes", reply_to_message: { message_id: 903, from: { is_bot: true } } }, NOW);
    expect(sent).toHaveLength(4);
    // Both answered, but no MVR yet: no g2g before the check (Remzi).
    expect(sent[3].text).toBe("✅ Noted\n⏳ g2g after the bot checks the MVR and PSP");
    expect(sent[3].reply_parameters.message_id).toBe(17);
    await handleGroupMessage({ message_id: 18, chat, from: { first_name: "Dan" }, text: "PSP to app done" }, NOW);
    expect(sent).toHaveLength(4); // already answered
    // The MVR comes as a reply to the card, with a misspelled name: the check runs and ends with g2g.
    await handleGroupMessage({ message_id: 19, chat, document: { file_id: "mvr1", file_name: "MVR MOBLY TAKHAI.pdf", mime_type: "application/pdf" }, reply_to_message: { message_id: 12 } }, NOW);
    await runDriverCheck(check.id, NOW);
    expect(sent).toHaveLength(5);
    expect(sent[4].text).toMatch(/✅ g2g to checking with Steve$/);
    expect(sent[4].text).not.toMatch(/E contact added to NE\?/);
    expect((await db.driverCheck.findFirstOrThrow()).g2gAt).not.toBeNull();
    await handleGroupMessage({ message_id: 14, chat, from: { first_name: "Steve" }, text: "Approved, bring him", reply_to_message: { message_id: 12 } }, NOW);
    expect((await db.driverCheck.findFirstOrThrow()).safetyReply).toBe("Steve: Approved, bring him");
    vi.unstubAllGlobals();
  });
});
