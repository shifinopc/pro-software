/**
 * THE PAYMENT TERMS A GCC-HOLDER SETUP IS SOLD ON.
 *
 *   npx tsx scripts/add-gcc-terms-set.ts            # dry run
 *   npx tsx scripts/add-gcc-terms-set.ts --apply
 *
 * The two sets the firm already has both bill their middle stage "Upon approval of the MISA
 * Licence". Shape 12 never applies for one — a GCC national is treated as a Saudi owner — so a
 * quotation sold on those terms names a moment that flow never reaches, its CR invoice step
 * raises nothing, and the money turns up at the very end swept into the balance.
 *
 * The WORDING is the join. A stage invoice bills the stage whose label it matches, so this set
 * exists so that nobody has to remember to type it: "Upon approval of the CR", exactly as the
 * step asks for it.
 *
 * Same shape as the 50/30/20 set otherwise, because it is the same deal with one fewer licence:
 * half on signing, the rest of the professional fee and all of the government fee when the
 * registration comes through, the balance when the work is done.
 */
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");
// Named for what it DOES, not for the first shape that needed it: two shapes bill on the CR
// now (the GCC holder, and an Entrepreneur Licence where the client already holds the MISA
// licence), and a set named after one of them is a set the person selling the other scrolls past.
const NAME = "Business setup — no MISA (paid on the CR)";
const MOMENT = "Upon approval of the CR";   // must read exactly as the stage invoice step asks
const ROWS = [
  { pct: 50, basis: "prof", label: "Upon signing of the agreement" },
  { pct: 30, basis: "prof", label: MOMENT },
  { pct: 100, basis: "gov", label: MOMENT },
  { pct: 20, basis: "prof", label: "Upon completion of all services and deliverables" },
];

const row: any = await prisma.appSetting.findFirst({ where: { key: "paymentTerms" } });
if (!row) { console.error("No paymentTerms setting — save the Proposal Templates screen once first."); process.exit(1); }
const value: any = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
const sets: any[] = Array.isArray(value?.sets) ? value.sets : [];
if (sets.some(s => String(s?.name).trim() === NAME)) { console.log(`Nothing to do — "${NAME}" is already there.\n`); process.exit(0); }

const set = { id: "pts_gcc" + Date.now().toString(36), name: NAME, rows: ROWS };
console.log(`+ ${NAME}`);
for (const r of ROWS) console.log(`    ${String(r.pct).padStart(3)}% of ${r.basis.padEnd(8)} ${r.label}`);
console.log(`\n  the middle stage reads exactly what shape 12's invoice step bills: "${MOMENT}"`);

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }
await prisma.appSetting.update({
  where: { key: "paymentTerms" },   // the table is keyed by `key`, and has no `id` to update by
  data: { value: (typeof row.value === "string" ? JSON.stringify({ ...value, sets: [...sets, set] }) : { ...value, sets: [...sets, set] }) as any },
});
console.log(`\nwritten — ${sets.length + 1} sets`);
await prisma.$disconnect();
