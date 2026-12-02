/**
 * THE CERTIFICATES ALREADY COLLECTED, FILED WHERE THEY BELONG.
 *
 *   npx tsx scripts/backfill-setup-docs.ts            # dry run — says what it would file
 *   npx tsx scripts/backfill-setup-docs.ts --apply
 *
 * The filing rules apply from the next completion of a step. Every setup already run — the cards,
 * the licences, the articles — has its documents sitting on the run, which is the one place
 * nobody outside this office looks and nothing watches for expiry.
 *
 * So this reads what those runs hold and files it, by the same two rules the engine now follows:
 * an attachment that names its own type, and a table whose rows each hold one. It reads the
 * TEMPLATE's captures rather than the task's, because a run that finished before the rule existed
 * has tasks that never carried it.
 *
 * Idempotent, and deliberately timid about it: a document of that type already on file for that
 * holder is LEFT ALONE, even where this run holds a different file. The run is older than the
 * record in every case that matters, and overwriting a current card with an older scan would be
 * this script quietly undoing somebody's work.
 */
import { prisma } from "../src/db.js";

const APPLY = process.argv.includes("--apply");

type Plan = { company: string; client: string; type: string; person: string; file: string; name: string | null;
  number: string | null; issue: string | null; expiry: string | null; estab: string | null; from: string };

const plans: Plan[] = [];
const skipped: string[] = [];

const insts = await prisma.workflowInstance.findMany({
  where: { companyId: { not: null } },
  include: { template: { select: { name: true, graph: true } } },
});

for (const inst of insts) {
  const g: any = inst.template?.graph ?? {};
  const vars: any = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
  for (const node of ((g.nodes ?? []) as any[])) {
    for (const cap of (node.config?.captures ?? [])) {
      if (!cap?.var) continue;

      // ── one attachment, one document ────────────────────────────────────────────────────────
      const as1 = String(cap.filesAs ?? "").trim();
      if (as1 && String(cap.type) === "files") {
        const raw = vars[cap.var];
        const file = Array.isArray(raw) ? raw.find((f: any) => f && typeof f.path === "string" && f.path.startsWith("/")) : null;
        if (!file) continue;
        const pick = (k: string) => { const v = vars[String(cap[k] ?? "")]; return v == null || String(v).trim() === "" ? null : String(v).trim(); };
        const subject = (cap.personVar ? String(vars[String(cap.personVar)] ?? "").trim() : "") || inst.clientName || "Company";
        plans.push({ company: inst.companyId!, client: inst.clientName ?? "", type: as1, person: subject,
          file: file.path, name: file.name ?? null, number: pick("numberVar"), issue: pick("issueVar"), expiry: pick("expiryVar"),
          estab: vars.establishmentId ? String(vars.establishmentId) : null, from: `${inst.title} · ${node.label}` });
        continue;
      }

      // ── a table whose rows each hold a document, or two ─────────────────────────────────────
      if (String(cap.type) !== "rows") continue;
      const specs = (Array.isArray(cap.rowsFileAs) ? cap.rowsFileAs : [cap.rowsFileAs])
        .filter((x: any) => x && String(x.filesAs ?? "").trim());
      if (!specs.length) continue;
      const rows = Array.isArray(vars[cap.var]) ? vars[cap.var] : [];
      for (const spec of specs) for (const row of rows as any[]) {
        if (!row || typeof row !== "object") continue;
        const cell = (k: string) => { const v = row[String(spec[k] ?? "")]; return v == null || String(v).trim() === "" ? null : String(v).trim(); };
        const holder = cell("nameCol");
        const raw = row[String(spec.fileCol ?? "")];
        const file = Array.isArray(raw) ? raw.find((f: any) => f && typeof f.path === "string" && f.path.startsWith("/"))
          : (raw && typeof raw === "object" && typeof raw.path === "string" ? raw : null);
        if (!holder) { skipped.push(`${inst.title}: a ${spec.filesAs} row with no holder name`); continue; }
        if (!file) { skipped.push(`${inst.title}: ${holder} has no ${spec.filesAs} attached`); continue; }
        plans.push({ company: inst.companyId!, client: inst.clientName ?? "", type: String(spec.filesAs), person: holder,
          file: file.path, name: file.name ?? null, number: cell("numberCol"), issue: cell("issueCol"), expiry: cell("expiryCol"),
          estab: vars.establishmentId ? String(vars.establishmentId) : null, from: `${inst.title} · ${node.label}` });
      }
    }
  }
}

/**
 * A DRY RUN THAT COUNTS THE SAME DOCUMENT TWICE IS A DRY RUN NOBODY CAN CHECK AGAINST.
 *
 * Two rows naming one shell company — and a structure agreed twice over does produce them — plan
 * one document each. With --apply the second finds the first already on file and stops, so the
 * write is right; the dry run, having written nothing, kept counting. Reported as eight to file
 * and filing four, which is the sort of difference that makes somebody stop trusting the output.
 */
const planned = new Set<string>();
let filed = 0, already = 0;
for (const p of plans) {
  const key = `${p.company}|${p.type}|${p.person}`;
  if (planned.has(key)) { already++; continue; }
  planned.add(key);
  const dt = await prisma.documentType.findFirst({ where: { name: p.type } });
  if (!dt) { skipped.push(`${p.from}: "${p.type}" is not a document type`); continue; }
  const have = await prisma.document.findFirst({
    where: { docType: p.type, companyId: p.company, person: p.person, supersededAt: null },
  });
  if (have) { already++; continue; }
  console.log(`  + ${p.type.padEnd(24)} ${p.person.padEnd(28)} ${p.expiry ?? "no expiry"}   ${p.from}`);
  filed++;
  if (!APPLY) continue;
  const lead = dt.leadDays ?? 30;
  const ms = p.expiry ? new Date(p.expiry).getTime() : NaN;
  const days = isNaN(ms) ? 0 : Math.round((ms - Date.now()) / 86400000);
  await prisma.document.create({
    data: { companyId: p.company, person: p.person, employeeId: null, establishmentId: p.estab, docType: p.type,
      docNumber: p.number, issueDate: p.issue, expiryDate: p.expiry, issuingAuthority: dt.authority ?? null,
      customData: { filePath: p.file, filePathName: p.name, backfilledFrom: p.from },
      status: isNaN(ms) ? "valid" : days < 0 ? "overdue" : days <= lead ? "expiring" : "valid", daysLeft: days },
  });
}

if (skipped.length) {
  console.log(`\n${skipped.length} left where they are:`);
  for (const sline of [...new Set(skipped)].slice(0, 12)) console.log(`  · ${sline}`);
}
console.log(`\n${filed} ${APPLY ? "filed" : "to file"} · ${already} already on file`);
if (!APPLY && filed) console.log("dry run — nothing written. Add --apply.\n");
await prisma.$disconnect();
