/**
 * A TABLE TRAVELS ON THE SHEET TOO.
 *
 *   npx tsx scripts/sheet-tables-check.ts
 *
 * The CR application asks for every manager named on it — an ID, a mobile, an email, a national
 * address, a date of birth, one row each. That is most of what the client has to supply, and none
 * of it was on the exported sheet: a table cannot be a line in a two-column list, so tables were
 * left out of both directions and the sheet quietly asked for four things out of eleven.
 *
 * What is worth checking is the round trip and its edges — a tab per table, the file column left
 * out, the firm's own fields absent, a part-filled row kept, and the tab's own footnote not read
 * back as a person.
 */
import assert from "node:assert/strict";
import { buildStepSheet, readStepSheet } from "../src/workflow.js";
import { prisma } from "../src/db.js";

const task = {
  id: "zz", title: "Fixture step",
  captures: [
    { var: "address", label: "Company national address", type: "text" },
    { var: "ourRef", label: "Our reference", type: "text", internal: true },
    { var: "people", label: "Managers", type: "rows", columns: [
      { var: "idNumber", label: "Manager ID" },
      { var: "mobile", label: "Mobile" },
      { var: "papers", label: "Iqama", type: "file" },
    ] },
    { var: "ourTable", label: "Our own workings", type: "rows", internal: true, columns: [{ var: "x", label: "X" }] },
  ],
};

async function main() {
  const { buf } = await buildStepSheet(task as any, { people: [{ idNumber: "already-here", mobile: "0500" }] }, "fixture");
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);

  // ── a tab per table the client answers, and no others ──────────────────────────────────────
  const tabs = wb.worksheets.map(w => w.name);
  assert.deepEqual(tabs, ["Fixture step", "Managers"],
    `the workbook has ${JSON.stringify(tabs)} — one sheet of fields, one tab per table the client answers`);

  const mg = wb.worksheets[1];
  assert.equal(String(mg.getCell(1, 2).value ?? ""), "people",
    "the tab does not carry the key it is read back by — a renamed tab would be dropped silently");
  const headings = mg.getRow(2).values as any[];
  assert.deepEqual(headings.slice(1), ["Manager ID", "Mobile"],
    `the tab asks ${JSON.stringify(headings.slice(1))} — the Iqama is a file and cannot travel in a spreadsheet`);
  assert.equal(String(mg.getCell(4, 1).value ?? ""), "already-here", "what was already recorded is not on the tab");

  // ── filled in the way a client would, and read back ────────────────────────────────────────
  wb.worksheets[0].eachRow((r, i) => { if (i > 1 && String(r.getCell(3).value || "")) r.getCell(2).value = "An answer"; });
  mg.getRow(5).values = ["1234567890", "0500000000"];
  mg.getRow(6).values = ["2234567890", ""];            // a manager whose mobile nobody has yet
  const back: any = await readStepSheet(task as any, Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer));

  assert.deepEqual(back.answers.people, [
    { idNumber: "already-here", mobile: "0500" },
    { idNumber: "1234567890", mobile: "0500000000" },
    { idNumber: "2234567890", mobile: "" },
  ], `the managers came back as ${JSON.stringify(back.answers.people)}`);

  // THE FOOTNOTE IS NOT A PERSON. It came back as a manager whose ID was a sentence about
  // spreadsheets, which is the sort of row that reaches a ministry.
  const sentence = (back.answers.people as any[]).find(r => String(r.idNumber).length > 40);
  assert.ok(!sentence, `the tab's own footnote was read back as a row: ${JSON.stringify(sentence)}`);

  assert.ok((back.tables ?? []).some((t: string) => t.startsWith("Managers: 3")),
    `the import does not say what it brought back: ${JSON.stringify(back.tables)}`);
  assert.equal(back.answers.ourRef, undefined, "a field the firm fills in itself came back from the client's sheet");
  assert.equal(back.answers.ourTable, undefined, "a table the firm fills in itself came back from the client's sheet");

  console.log(`tabs: ${tabs.join(" | ")}`);
  console.log(`managers back: ${(back.answers.people as any[]).map(r => r.idNumber).join(", ")}`);
  console.log("PASS: the tables go out, come back, and bring nobody who is not a person.");
}

main().catch(e => { console.error("FAIL:", e?.message ?? e); process.exit(1); }).finally(() => prisma.$disconnect());
