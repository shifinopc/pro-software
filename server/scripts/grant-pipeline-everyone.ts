/**
 * WHO MAY SEE THE WHOLE FIRM'S PIPELINE.
 *
 *   npx tsx scripts/grant-pipeline-everyone.ts                    # dry run, PRO Officer
 *   npx tsx scripts/grant-pipeline-everyone.ts --apply
 *   npx tsx scripts/grant-pipeline-everyone.ts --role "Sales" --apply
 *   npx tsx scripts/grant-pipeline-everyone.ts --off --apply
 *
 * Ticks one cell — <role> | Pipeline | Everyone — in the stored matrix, which is the same thing
 * the Permissions screen does. It is here because this is a decision somebody will want to read
 * back later: "every officer sees every deal" is a firm policy, and a policy that exists only as
 * a tick nobody recorded is one the next person has to guess at.
 *
 * It grants a SCOPE, not an action: the officer still needs Pipeline View (they have it), and
 * nothing here lets them edit a deal they could not edit before.
 */
import { prisma } from "../src/db.js";
import { ACTIONS, MODULES, SCOPE_WIDE, invalidatePermissions, type PermModule } from "../src/permissions.js";

const APPLY = process.argv.includes("--apply");
const OFF = process.argv.includes("--off");
const arg = (n: string) => { const i = process.argv.indexOf("--" + n); return i < 0 ? null : process.argv[i + 1] ?? null; };
const ROLE = arg("role") ?? "PRO Officer";
const MOD = (arg("module") ?? "Pipeline") as PermModule;

if (!MODULES.includes(MOD)) { console.error(`"${MOD}" is not a module this system has.`); process.exit(1); }
if (!SCOPE_WIDE.includes(MOD)) {
  console.error(`"${MOD}" has no whole-firm view — nothing reads Everyone there, so the tick would govern nothing.`);
  process.exit(1);
}
if (!(ACTIONS as readonly string[]).includes("Everyone")) { console.error('This build has no "Everyone" action.'); process.exit(1); }

const key = `${ROLE}|${MOD}|Everyone`;
const row = await prisma.appSetting.findUnique({ where: { key: "perms" } });
const grid: Record<string, boolean> = (row?.value && typeof row.value === "object" && !Array.isArray(row.value))
  ? { ...(row.value as any) } : {};

const was = grid[key];
const want = !OFF;
console.log(`${key}\n  stored now: ${was === undefined ? "nothing (falls back to the role preset, which is off)" : was}\n  wanted:     ${want}\n`);
if (was === want) { console.log("Nothing to do.\n"); await prisma.$disconnect(); process.exit(0); }
if (!APPLY) {
  console.log(want
    ? `Dry run. --apply would let every ${ROLE} read every deal in the firm, not only their own or their team's.`
    : `Dry run. --apply would put every ${ROLE} back to their own deals, or their team's if they lead one.`);
  await prisma.$disconnect();
  process.exit(0);
}

grid[key] = want;
await prisma.appSetting.upsert({
  where: { key: "perms" },
  update: { value: grid as any },
  create: { key: "perms", value: grid as any },
});
invalidatePermissions();
console.log(want
  ? `Done — every ${ROLE} now sees the firm's whole pipeline. Their own board's scope pill is back, and the wide side of it reads "Everyone".`
  : `Done — every ${ROLE} is back to their own deals.`);
console.log("A console already open picks this up within 30 seconds (the server's permission cache).");
await prisma.$disconnect();
