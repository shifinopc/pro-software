/**
 * ADD A PAYMENT STAGE TO AN EXISTING QUOTATION.
 *
 *   npx tsx scripts/add-quotation-stage.ts --number QT-013 \
 *     --basis foreign --pct 100 --label "Upon signing of the agreement" --at 1
 *   …add --apply to write.
 *
 * For the quotation that was already sent, accepted and invoiced before anyone noticed a fee had
 * no stage to be billed from. The guard in the dialog stops the next one; it cannot reach back.
 *
 * It refuses to take a basis past 100%: stages are percentages OF a fee, and two stages claiming
 * 60% of the same fee bill 120% of it.
 */
import { prisma } from "../src/db.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const NO = arg("number"), BASIS = arg("basis"), PCT = Number(arg("pct")), LABEL = arg("label");
const AT = arg("at") === undefined ? undefined : Number(arg("at"));
if (!NO || !BASIS || !PCT || !LABEL) { console.error("Needs --number, --basis, --pct and --label."); process.exit(1); }

const q: any = await prisma.quotation.findFirst({ where: { number: NO } });
if (!q) { console.error(`No quotation ${NO}.`); process.exit(1); }
const stages: any[] = Array.isArray(q.milestones) ? JSON.parse(JSON.stringify(q.milestones)) : [];
const had = stages.filter(m => String(m.basis) === BASIS).reduce((a, m) => a + (Number(m.pct) || 0), 0);
if (had + PCT > 100) { console.error(`"${BASIS}" is already billed at ${had}% — adding ${PCT}% would bill ${had + PCT}% of it.`); process.exit(1); }

const row = { label: LABEL, pct: PCT, basis: BASIS };
stages.splice(AT === undefined ? stages.length : AT, 0, row);
console.log(`${q.number} — ${q.clientName}\n`);
for (const m of stages) console.log(`  ${m === row ? "+" : " "} ${String(m.pct).padStart(3)}% of ${String(m.basis).padEnd(8)} ${m.label}`);

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }
await prisma.quotation.update({ where: { id: q.id }, data: { milestones: stages as any } });
console.log(`\nwritten — ${NO} now has ${stages.length} stages`);
await prisma.$disconnect();
