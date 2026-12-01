/**
 * WHAT WE FILL IN OURSELVES NEVER REACHES THE CLIENT'S SHEET.
 *
 *   npx tsx scripts/sheet-internal-check.ts
 *
 * A step can be exported as a spreadsheet, sent to the client and imported back filled in. Some
 * of its fields are not theirs to answer: the MISA request number the Ministry gave US, the date
 * WE submitted, and the portal credentials WE created. On their sheet those read as questions
 * nobody at their end can answer — and one of them is a password.
 *
 * `internal: true` is the marker. This checks it in BOTH directions, because a control that only
 * works outbound is not a control: a sheet somebody edited by hand, with the password row typed
 * back in, must not be read.
 *
 * Built against a fixture rather than the firm's own template, so it keeps testing the rule after
 * somebody edits the MISA step — and then separately asserts the live template still marks the
 * six fields, which is the part a person actually changed.
 */
import assert from "node:assert/strict";
import { buildStepSheet, readStepSheet } from "../src/workflow.js";
import { prisma } from "../src/db.js";

const task = {
  id: "zz", title: "Fixture step",
  captures: [
    { var: "theirName", label: "Company name", type: "text" },
    { var: "ourRef", label: "Our reference", type: "text", internal: true },
    { var: "ourPassword", label: "Portal password", type: "text", internal: true },
    { var: "theirMobile", label: "Mobile", type: "text" },
    { var: "theirPapers", label: "Documents", type: "files" },
  ],
};

async function main() {
  // ── out ────────────────────────────────────────────────────────────────────────────────────
  const { buf } = await buildStepSheet(task as any, { theirName: "Acme", ourRef: "R-1", ourPassword: "hunter2" }, "fixture");
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const ws = wb.worksheets[0];
  const keys: string[] = [];
  ws.eachRow((row, i) => { if (i > 1) { const k = String(row.getCell(3).value ?? "").trim(); if (k) keys.push(k); } });

  assert.deepEqual(keys, ["theirName", "theirMobile"],
    `the sheet carries ${JSON.stringify(keys)} — it must carry the client's fields and nothing else`);
  const text = JSON.stringify(ws.getSheetValues());
  assert.ok(!text.includes("hunter2"), "THE PORTAL PASSWORD IS IN THE FILE SENT TO THE CLIENT");
  assert.ok(!text.includes("R-1"), "an internal answer travelled on the client's sheet");
  assert.ok(!text.includes("Portal password"), "the client is being asked for the portal password");

  // ── and back ───────────────────────────────────────────────────────────────────────────────
  //
  // A sheet somebody added the password row back into. The import must not read it: outbound-only
  // is not a control, it is a default.
  const edited = new ExcelJS.Workbook();
  const es = edited.addWorksheet("Fixture step");
  es.getRow(1).values = ["Field", "Your answer", "Do not edit"];
  es.getRow(2).values = ["Company name *", "Acme Arabia", "theirName"];
  es.getRow(3).values = ["Portal password *", "typed-back-in", "ourPassword"];
  const back = await readStepSheet(task as any, Buffer.from(await edited.xlsx.writeBuffer() as ArrayBuffer));
  const got = (back as any).answers ?? back;
  assert.equal(got.theirName, "Acme Arabia", "the client's own answer did not come back");
  assert.equal(got.ourPassword, undefined,
    "an edited sheet set an internal field — the import reads rows it never sent");

  console.log(`sheet carries: ${keys.join(", ")}`);
  console.log("import ignored the internal row that was typed back in");

  // ── and the firm's own template still marks its six ────────────────────────────────────────
  const tpl = await prisma.workflowTemplate.findFirst({ where: { name: "Business Setup" } });
  if (!tpl) console.log("(no Business Setup template in this database — fixture checks only)");
  else {
    const n: any = ((tpl.graph as any)?.nodes ?? []).find((x: any) => x.id === "misa_details");
    if (!n) console.log("(no MISA step on this template — fixture checks only)");
    else {
      const caps: any[] = n.config?.captures ?? [];
      for (const v of ["misaRequestedOn", "misaRequestNo", "misaPortalNafath", "misaPortalUser", "misaPortalNafathId", "misaPortalPass"]) {
        const c = caps.find(x => x?.var === v);
        if (!c) continue;   // the step is the firm's to edit; only what is there is checked
        assert.equal(c.internal, true, `"${c.label}" would go out on the client's sheet`);
      }
      const out = caps.filter(c => c?.var && c.internal !== true && c.type !== "files" && c.type !== "rows");
      console.log(`MISA step sends the client: ${out.map(c => c.label).join(" · ")}`);
    }
  }
  console.log("PASS: our own answers stay ours, out and back.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());
