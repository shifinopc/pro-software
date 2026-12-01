/**
 * RENAME A PAYMENT TERMS SET.
 *
 *   npx tsx scripts/rename-terms-set.ts --from "…" --to "…"
 *   …add --apply to write.
 *
 * The set that bills on the CR was named for the first shape that needed it — the GCC holder. A
 * second shape needs the same terms now (an Entrepreneur Licence where the client already holds
 * the MISA licence), and a set named after one of the two shapes it serves is a set the person
 * selling the other one scrolls straight past.
 *
 * Safe to rename: the composer finds the set by the MOMENT its rows name, never by its title.
 * Quotations already sold keep their own copy of the stages, so nothing already agreed moves.
 */
import { prisma } from "../src/db.js";

const arg = (k: string) => {
  const hit = process.argv.find(a => a.startsWith(`--${k}=`));
  if (hit) return hit.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const APPLY = process.argv.includes("--apply");
const FROM = arg("from"), TO = arg("to");
if (!FROM || !TO) { console.error("Needs --from and --to."); process.exit(1); }

const row: any = await prisma.appSetting.findFirst({ where: { key: "paymentTerms" } });
if (!row) { console.error("No paymentTerms setting."); process.exit(1); }
const value: any = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
const sets: any[] = Array.isArray(value?.sets) ? value.sets : [];
const set = sets.find(s => String(s?.name).trim() === FROM);
if (!set) {
  if (sets.some(s => String(s?.name).trim() === TO)) { console.log(`Nothing to do — it is already called "${TO}".\n`); process.exit(0); }
  console.error(`No set named "${FROM}". There is: ${sets.map(s => `"${s?.name}"`).join(", ")}`); process.exit(1);
}
console.log(`"${FROM}"\n  → "${TO}"`);
for (const r of (set.rows ?? [])) console.log(`      ${String(r.pct).padStart(3)}% of ${String(r.basis).padEnd(8)} ${r.label}`);
set.name = TO;
if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }
await prisma.appSetting.update({
  where: { key: "paymentTerms" },
  data: { value: (typeof row.value === "string" ? JSON.stringify({ ...value, sets }) : { ...value, sets }) as any },
});
console.log("\nwritten");
await prisma.$disconnect();
