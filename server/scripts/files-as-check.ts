/**
 * AN ATTACHMENT THAT NAMES ITS OWN TYPE IS FILED UNDER IT.
 *
 *   npx tsx scripts/files-as-check.ts
 *
 * Three ways this quietly stops working, all of which leave a certificate on a workflow run where
 * nobody outside this office looks:
 *   · the engine stops reading `filesAs`;
 *   · a rule names a document type the system does not have, so the file is written against a
 *     type nothing counts, renews or lists;
 *   · a step claims a type its OWN docType already files, so one step writes one document two
 *     different ways and the last writer wins.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "../src/db.js";

const src = readFileSync(join(import.meta.dirname, "..", "src", "workflow.ts"), "utf8");
assert.ok(/String\(c\.filesAs \?\? ""\)\.trim\(\)/.test(src),
  "the engine no longer reads filesAs — named attachments would stay on the run");
assert.ok(/employeeId: null, establishmentId: estab2/.test(src),
  "a filesAs document is no longer company-scoped; a setup certificate would land on a person");
assert.ok(/cap\.personVar \? String\(vars2\[String\(cap\.personVar\)\]/.test(src),
  "a filesAs document no longer follows personVar — a parent company's papers would be filed as the client's");
assert.ok(/docType: type2, companyId: inst\.companyId, person: person2/.test(src),
  "a filesAs document is no longer matched on its subject — the parent's CR would overwrite the client's");

const types = new Set((await prisma.documentType.findMany({ select: { name: true } })).map(t => t.name));
const tpls = await prisma.workflowTemplate.findMany({ where: { retired: false } });
let found = 0;
for (const t of tpls) {
  for (const n of (((t.graph as any)?.nodes ?? []) as any[])) {
    for (const c of (n.config?.captures ?? [])) {
      const as = String(c?.filesAs ?? "").trim();
      if (!as) continue;
      found++;
      assert.ok(types.has(as), `${t.name}: "${c.label ?? c.var}" is filed as "${as}", which is not a document type this system has`);
      assert.notEqual(String(n.config?.docType ?? "").trim(), as,
        `${t.name}: "${n.label}" files ${as} twice — once by its own docType and once by "${c.label ?? c.var}"`);
      assert.equal(String(c.type), "files", `${t.name}: "${c.label ?? c.var}" carries filesAs but is not an attachment`);
    }
  }
}
assert.ok(found > 0, "no attachment names its own type — this check is testing nothing");
console.log(`PASS: ${found} attachment(s) are filed under a document type the system knows.`);
await prisma.$disconnect();
