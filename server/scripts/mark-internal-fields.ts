/**
 * THE FIELDS WE FILL IN OURSELVES DO NOT GO OUT ON THE CLIENT'S SHEET.
 *
 *   npx tsx scripts/mark-internal-fields.ts            # dry run
 *   npx tsx scripts/mark-internal-fields.ts --apply
 *
 * "MISA application details" is a step with two authors. The capital, the activities, the mobile
 * and the email are the client's answers — which is why the step can be exported as a sheet, sent
 * out and imported back filled in. The request number the Ministry gave us, the date we submitted
 * it and the portal credentials we created are ours. On the client's sheet they read as questions
 * nobody at their end can answer, and the portal password reads as a question they should never
 * be asked at all.
 *
 * `internal: true` keeps a field on the step and in the officer's drawer, and off the sheet in
 * both directions — see sheetFields in workflow.ts.
 *
 * Idempotent. The shape it replaces is written to server/backups as a file.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");
const TPL = process.argv.find(a => a.startsWith("--template="))?.slice(11) ?? "Business Setup";

/** Ours, on the step that asks for them. Everything else on that step is the client's to answer. */
const OURS: Record<string, string[]> = {
  misa_details: [
    "misaRequestedOn",    // the date WE submitted it
    "misaRequestNo",      // the number the Ministry gave US
    "misaPortalNafath",   // how WE sign in
    "misaPortalUser",
    "misaPortalNafathId",
    "misaPortalPass",     // a credential, and never a question for a client
  ],
  cr_request: [
    "crRequestedOn",      // the date WE lodged it
    "crRequestNo",        // the number the Ministry gave US
  ],
};

const tpl = await prisma.workflowTemplate.findFirst({ where: { name: TPL } });
if (!tpl) { console.error(`No template named "${TPL}".`); process.exit(1); }

const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
g.nodes = Array.isArray(g.nodes) ? g.nodes : [];
console.log(`"${tpl.name}" — ${tpl.active ? "ACTIVE" : "inactive"}\n`);

const changes: string[] = [];
for (const [nodeId, vars] of Object.entries(OURS)) {
  const n = g.nodes.find((x: any) => x.id === nodeId);
  if (!n) { console.log(`  !! no "${nodeId}" step on this template`); continue; }
  const caps: any[] = Array.isArray(n.config?.captures) ? n.config.captures : [];
  for (const v of vars) {
    const c = caps.find(x => x?.var === v);
    if (!c) { console.log(`  !! "${nodeId}" has no field "${v}"`); continue; }
    if (c.internal === true) continue;
    c.internal = true;
    changes.push(`${nodeId} · ${c.label}`);
  }
  const sheet = caps.filter(c => c && c.var && c.internal !== true
    && String(c.type) !== "files" && String(c.type) !== "rows");
  console.log(`  "${n.label}" would send the client: ${sheet.map((c: any) => c.label).join(" · ") || "(nothing)"}`);
}

if (!changes.length) { console.log("\nNothing to do — those fields are already ours.\n"); process.exit(0); }
console.log(`\n  + kept off the sheet: ${changes.length} field(s)`);
for (const c of changes) console.log(`      ${c}`);

if (!APPLY) { console.log("\ndry run — nothing written. Add --apply.\n"); process.exit(0); }

const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
mkdirSync(dir, { recursive: true });
const backup = join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-internal-fields-${stamp}.json`);
writeFileSync(backup, JSON.stringify(tpl.graph, null, 1));
console.log(`\nkept the previous shape in ${backup}`);

await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
console.log(`written to "${tpl.name}" (${tpl.id})`);
console.log("\nA task already open on that step keeps the fields it was created with — open the");
console.log("workflow in the Builder and save it to be offered the prompt that brings them forward.");
await prisma.$disconnect();
