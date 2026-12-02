/**
 * THE SETUP'S OWN CERTIFICATES, FILED AS DOCUMENTS.
 *
 *   npx tsx scripts/file-setup-docs.ts            # dry run
 *   npx tsx scripts/file-setup-docs.ts --apply
 *
 * A step files ONE document — the one its `docType` names — and every other attachment rides
 * underneath it as an extra. Right for a second copy of the same certificate; wrong for a
 * different certificate entirely.
 *
 * Two of those: the Articles of Association, which on the shapes that file them with the CR were
 * reduced to an attachment under the CR, and the client's existing MISA licence on the
 * Entrepreneur shape, which was recorded on the trade name step and filed nowhere at all. Neither
 * appeared in Documents under its own type, neither counted for compliance, and neither carried a
 * renewal date — a licence expiring with nothing watching it.
 *
 * `filesAs` says which type an attachment IS, and the number and date fields that belong to it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");

/** step · the attachment · what it is · where its number and dates are recorded */
const RULES: { step: string; field: string; filesAs: string; numberVar?: string; issueVar?: string; expiryVar?: string }[] = [
  { step: "cr_issued", field: "aoaDoc", filesAs: "Articles of Association" },
  // The client's own national address, which the registrar asks for and which the firm then has
  // to produce again at every portal registration that follows. Filed under the client, with no
  // personVar: it is the client's address, not a third party's.
  { step: "cr_request", field: "crCompanyAddressDoc", filesAs: "National Address Certificate" },
  { step: "tradename", field: "misaLicenceDoc", filesAs: "MISA Investment Licence",
    numberVar: "misaLicenceNo", issueVar: "misaLicenceIssued", expiryVar: "misaLicenceExpiry" },
];

const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false }, orderBy: { name: "asc" } });
const stamp = new Date().toISOString().slice(0, 10).split("-").reverse().join("-");
const dir = join(import.meta.dirname, "..", "backups");
let changed = 0;

for (const tpl of tpls) {
  const g: any = JSON.parse(JSON.stringify(tpl.graph ?? {}));
  const notes: string[] = [];
  for (const r of RULES) {
    const node = (g.nodes ?? []).find((n: any) => n.id === r.step);
    if (!node) continue;
    const cap = (node.config?.captures ?? []).find((c: any) => c?.var === r.field);
    if (!cap) continue;
    // The step whose OWN docType is already this type files it through the ordinary path; saying
    // it twice would have one step writing the same document two different ways.
    if (String(node.config?.docType ?? "").trim() === r.filesAs) continue;
    if (String(cap.filesAs ?? "") === r.filesAs) continue;
    cap.filesAs = r.filesAs;
    if (r.numberVar) cap.numberVar = r.numberVar;
    if (r.issueVar) cap.issueVar = r.issueVar;
    if (r.expiryVar) cap.expiryVar = r.expiryVar;
    notes.push(`"${cap.label ?? cap.var}" on "${node.label}" is filed as ${r.filesAs}`);
  }
  if (!notes.length) continue;
  console.log(`  + ${tpl.name}`);
  for (const n of notes) console.log(`      ${n}`);
  changed++;
  if (!APPLY) continue;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${tpl.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-before-files-as-${stamp}.json`),
    JSON.stringify(tpl.graph, null, 1));
  await prisma.workflowTemplate.update({ where: { id: tpl.id }, data: { graph: g as any } });
  for (const r of RULES) {
    const node = (g.nodes ?? []).find((n: any) => n.id === r.step);
    if (!node) continue;
    await prisma.workflowTask.updateMany({
      where: { nodeId: r.step, status: "active", instance: { templateId: tpl.id, status: "running" } },
      data: { captures: node.config?.captures ?? [] },
    });
  }
}

if (!changed) { console.log("\nEvery setup certificate already says what it is.\n"); process.exit(0); }
console.log(`\n${changed} flow(s) ${APPLY ? "updated" : "would change"}`);
if (!APPLY) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();
