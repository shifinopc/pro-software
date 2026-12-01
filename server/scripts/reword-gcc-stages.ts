/**
 * QUOTATIONS ALREADY SOLD ON A GCC SETUP, RE-WORDED TO THE MOMENT THEIR FLOW BILLS.
 *
 *   npx tsx scripts/reword-gcc-stages.ts            # dry run
 *   npx tsx scripts/reword-gcc-stages.ts --apply
 *
 * A stage invoice bills the stage whose wording it matches. These were written when the GCC shape
 * still carried the MISA steps, so their middle stage reads "Upon approval of the MISA Licence" —
 * a moment that flow no longer reaches. Left alone, the CR step raises nothing and the money
 * turns up at the very end swept into the balance, with nothing saying so.
 *
 * Only the WORDING changes: same percentages, same bases, same order, same count. Nothing about
 * what the client owes moves, which is why this is safe to run on a quotation already accepted.
 *
 * An invoice already raised against one of these stages is matched by INDEX, not by label, so a
 * stage that has been billed stays billed and is not billed again.
 */
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");
const FROM = /misa\s*licence|misa\s*license/i;
const TO = "Upon approval of the CR";

const qs = await prisma.quotation.findMany({ where: { setupShape: "gcc_holder" } });
if (!qs.length) { console.log("No quotations sold on the GCC shape.\n"); process.exit(0); }

let changed = 0;
for (const q of qs) {
  const stages: any[] = Array.isArray(q.milestones) ? JSON.parse(JSON.stringify(q.milestones)) : [];
  const hits = stages.filter(m => FROM.test(String(m?.label ?? "")));
  if (!hits.length) { console.log(`  · ${q.number} — already worded for the CR`); continue; }
  console.log(`  + ${q.number} — ${q.clientName}`);
  for (const m of stages) {
    if (!FROM.test(String(m.label ?? ""))) continue;
    console.log(`      ${String(m.pct).padStart(3)}% of ${String(m.basis).padEnd(8)} "${m.label}" → "${TO}"`);
    m.label = TO;
  }
  changed++;
  if (APPLY) await prisma.quotation.update({ where: { id: q.id }, data: { milestones: stages as any } });
}

if (!changed) { console.log("\nNothing to do.\n"); process.exit(0); }
console.log(`\n${changed} quotation(s) ${APPLY ? "re-worded" : "would be re-worded"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();
