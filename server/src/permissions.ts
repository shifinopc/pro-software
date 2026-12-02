/**
 * THE PERMISSIONS MATRIX, ENFORCED.
 *
 * Settings → Permissions has always drawn a full role × module × action grid, saved it to
 * AppSetting "perms", and reloaded it on the next visit. Nothing read it. Authorisation came
 * entirely from hardcoded middleware, so ticking "Delete" off for Accountant looked like it
 * worked, survived a reload, and changed nothing. An admin screen that appears to grant and
 * revoke access and does neither is worse than no screen at all.
 *
 * This is the missing half. It is the AUTHORITY for every route it maps: the grid grants as well
 * as removes, so a box ticked on is a permission the server will honour, and a box ticked off is
 * one it will refuse.
 *
 * FOUR RULES THAT KEEP IT SAFE
 *
 * 1. SUPER ADMIN IS NEVER RESTRICTED. The screen locks that row on; so does this. A permission
 *    system whose own editor can be locked away is one nobody can repair.
 * 2. THE PRESETS LIVE HERE, not in the browser. They used to exist only in index.html, so the
 *    server had no idea what an untouched cell meant. Two copies of a default is how a screen and
 *    its enforcement drift until the screen is lying again — the client now renders from this.
 * 3. AN UNMAPPED ROUTE IS NOT AN OPEN ONE. Anything this file does not recognise keeps exactly the
 *    gate it had before (admin-only for writes). New routes are therefore closed by default rather
 *    than silently unguarded, and `unmappedRoutes()` lists them so the gap is visible.
 * 4. THE AUDIT TRAIL CANNOT BE EDITED by anybody, at any level. Same lock the screen draws.
 */
import { prisma } from "./db.js";

/**
 * ONE MODULE PER THING SOMEBODY OPENS, not one per department.
 *
 * "Finance" used to be a single permission covering invoices, receipts, the price list and the
 * subscription plans — so an accountant who had to raise invoices was also handed the catalogue
 * the prices come from, and there was no way to say otherwise. "Compliance" and "Settings" were
 * the same shape: one answer to several different questions.
 *
 * The three have been split along the lines the work actually divides on. Nothing about the
 * mechanism changed — a module is still a set of route prefixes, an action is still derived from
 * the verb — there are simply more of them, and each one now matches a screen somebody can name.
 */
export const MODULES = [
  "Dashboard", "Tasks", "Approvals", "SLA Monitor", "Activity Log",
  "Clients",
  // was "Compliance"
  "Documents", "Appointments", "Courier", "Gov Centers", "Document Types",
  // was "Finance", plus Quotations which used to sit inside Sales
  "Invoices", "Payments", "Quotations", "Plan & Billing", "Service Catalog",
  // was "Sales" — one module over nine screens, so the only way to give the front line a client's
  // phone number was to hand them the whole deal pipeline
  "Pipeline", "Leads", "Contacts", "Sales Targets", "Teams & Routing",
  "Reports", "Workflow",
  // was "Settings"
  "Users & Roles", "Organisation", "Email", "Integrations", "API Keys",
] as const;
export type PermModule = (typeof MODULES)[number];

/**
 * Six verbs — and one scope.
 *
 * "Everyone" is not a verb. The other six answer "may this person do X", and the firm needed to
 * answer a different question: WHOSE deals they may see. Until now that had exactly two answers and
 * neither was the one being asked for — a rep saw their own book (or their team's, if they led one),
 * and seeing the firm's pipeline meant being made an admin, which hands over the user list, the
 * settings and the money. A sales manager who should read every deal is not an administrator.
 *
 * So it is a cell on the same grid, read by the deal surfaces instead of by a route. It is offered
 * only on the modules where a whole-firm view is a real thing (`SCOPE_WIDE`) and is drawn dead
 * everywhere else, exactly as Approve is on the Dashboard. It grants nothing on its own: without
 * Pipeline View there is no board to widen.
 */
export const ACTIONS = ["View", "Create", "Edit", "Approve", "Delete", "Export", "Everyone"] as const;
export type PermAction = (typeof ACTIONS)[number];

/**
 * The modules where "Everyone" means something. One, for now: the pipeline board and the deal
 * surfaces behind it, which share a single scoping rule (`dealVisibility` in index.ts).
 *
 * Deliberately NOT every module with an owner column. Tasks are scoped by the team machinery and
 * widening them is a different decision; Clients are visible to every officer already. A scope
 * permission on a module nothing reads it for is the same lie as an Approve box with nothing to
 * approve.
 */
export const SCOPE_WIDE: readonly PermModule[] = ["Pipeline"];

/** Role id → the label the matrix is keyed by. The grid is stored under display names. */
export const ROLE_LABEL: Record<string, string> = {
  super_admin: "Super Admin",
  admin: "Admin",
  pro_officer: "PRO Officer",
  accountant: "Accountant",
  sales: "Sales",
  client_admin: "Client Admin",
};

/** [View, Create, Edit, Approve, Delete, Export] — the default for every module of that role. */
const PRESET: Record<string, number[]> = {
  "Super Admin": [1, 1, 1, 1, 1, 1],
  Admin: [1, 1, 1, 1, 1, 1],
  "PRO Officer": [1, 1, 1, 0, 0, 1],
  Accountant: [1, 1, 1, 0, 0, 1],
  Sales: [1, 0, 0, 0, 0, 1],
  "Client Admin": [1, 0, 0, 0, 0, 0],
};

/**
 * Per-module departures from the preset above.
 *
 * WRITTEN OUT IN FULL FOR THE SPLIT MODULES, deliberately, rather than generated from the old
 * parent. A module nobody has configured falls back to the role preset, and for several roles that
 * preset says Create — so leaving the new children unlisted would have quietly handed an accountant
 * the power to edit document types the day this shipped. Every line below is what that role could
 * do before the split, re-stated against the finer module.
 */
const TUNE: Record<string, Partial<Record<PermModule, number[]>>> = {
  "PRO Officer": {
    Reports: [1, 0, 0, 0, 0, 1],
    Workflow: [1, 0, 0, 0, 0, 0],
    // Front-line ops read the pipeline to know what work is coming; they do not sell. Was one
    // "Sales: view only" — restated unchanged, so nobody gains or loses anything on the day of the
    // split. Untick Pipeline and Sales Targets here if the front line should not see deal values.
    Pipeline: [1, 0, 0, 0, 0, 0],
    Leads: [1, 0, 0, 0, 0, 0],
    Contacts: [1, 0, 0, 0, 0, 0],
    "Sales Targets": [1, 0, 0, 0, 0, 0],
    "Teams & Routing": [1, 0, 0, 0, 0, 0],
    // …and do not price. Quotations came out of Sales, where they were read-only for this role.
    Quotations: [1, 0, 0, 0, 0, 0],
    // Was one "Finance: view only".
    Invoices: [1, 0, 0, 0, 0, 0],
    Payments: [1, 0, 0, 0, 0, 0],
    "Plan & Billing": [1, 0, 0, 0, 0, 0],
    "Service Catalog": [1, 0, 0, 0, 0, 0],
    // Was one "Compliance", on the role preset: the front line's own work, unchanged.
    Documents: [1, 1, 1, 0, 0, 1],
    Appointments: [1, 1, 1, 0, 0, 1],
    Courier: [1, 1, 1, 0, 0, 1],
    "Gov Centers": [1, 1, 1, 0, 0, 1],
    "Document Types": [1, 1, 1, 0, 0, 1],
    // Was one "Settings: nothing".
    "Users & Roles": [0, 0, 0, 0, 0, 0],
    Organisation: [0, 0, 0, 0, 0, 0],
    Email: [0, 0, 0, 0, 0, 0],
    Integrations: [0, 0, 0, 0, 0, 0],
    "API Keys": [0, 0, 0, 0, 0, 0],
  },
  Accountant: {
    Tasks: [1, 0, 0, 0, 0, 0],
    Approvals: [1, 0, 0, 1, 0, 0],
    Clients: [1, 0, 0, 0, 0, 0],
    Workflow: [0, 0, 0, 0, 0, 0],
    // Was one "Sales: view and export", restated five ways, unchanged.
    Pipeline: [1, 0, 0, 0, 0, 1],
    Leads: [1, 0, 0, 0, 0, 1],
    Contacts: [1, 0, 0, 0, 0, 1],
    "Sales Targets": [1, 0, 0, 0, 0, 1],
    "Teams & Routing": [1, 0, 0, 0, 0, 1],
    // THE POINT OF THE SPLIT. Money in and out is theirs; the price list and the plans that
    // generate the money are not, and before this there was no way to say so.
    Invoices: [1, 1, 1, 0, 0, 1],
    Payments: [1, 1, 1, 0, 0, 1],
    Quotations: [1, 0, 0, 0, 0, 1],
    "Plan & Billing": [1, 0, 0, 0, 0, 1],
    "Service Catalog": [1, 0, 0, 0, 0, 1],
    // Was one "Compliance: view only".
    Documents: [1, 0, 0, 0, 0, 0],
    Appointments: [1, 0, 0, 0, 0, 0],
    Courier: [1, 0, 0, 0, 0, 0],
    "Gov Centers": [1, 0, 0, 0, 0, 0],
    "Document Types": [1, 0, 0, 0, 0, 0],
    "Users & Roles": [0, 0, 0, 0, 0, 0],
    Organisation: [0, 0, 0, 0, 0, 0],
    Email: [0, 0, 0, 0, 0, 0],
    Integrations: [0, 0, 0, 0, 0, 0],
    "API Keys": [0, 0, 0, 0, 0, 0],
  },
  Sales: {
    Approvals: [0, 0, 0, 0, 0, 0],
    Workflow: [0, 0, 0, 0, 0, 0],
    "Activity Log": [1, 0, 0, 0, 0, 0],
    Tasks: [1, 0, 0, 0, 0, 0],
    "SLA Monitor": [1, 0, 0, 0, 0, 0],
    // The one module a salesperson actually works in. Read-only everywhere else, but they must be
    // able to log a call, move a deal and add a contact or the role cannot do its job — which is
    // exactly what the hardcoded admin-only gate did to it.
    // Working the pipeline IS the job, so all four selling modules keep what Sales had. Routing is
    // the exception worth making by hand: letting a rep edit the rules that decide who gets which
    // lead is letting them assign themselves the good ones. Left as it was — untick it to close that.
    Pipeline: [1, 1, 1, 0, 0, 1],
    Leads: [1, 1, 1, 0, 0, 1],
    Contacts: [1, 1, 1, 0, 0, 1],
    "Sales Targets": [1, 1, 1, 0, 0, 1],
    "Teams & Routing": [1, 1, 1, 0, 0, 1],
    // Quotations came out of Sales and keeps what Sales had: writing the offer IS the job.
    Quotations: [1, 1, 1, 0, 0, 1],
    // Was one "Finance: view only".
    Invoices: [1, 0, 0, 0, 0, 0],
    Payments: [1, 0, 0, 0, 0, 0],
    "Plan & Billing": [1, 0, 0, 0, 0, 0],
    "Service Catalog": [1, 0, 0, 0, 0, 0],
    // Was the role preset on "Compliance": view and export.
    Documents: [1, 0, 0, 0, 0, 1],
    Appointments: [1, 0, 0, 0, 0, 1],
    Courier: [1, 0, 0, 0, 0, 1],
    "Gov Centers": [1, 0, 0, 0, 0, 1],
    "Document Types": [1, 0, 0, 0, 0, 1],
    "Users & Roles": [0, 0, 0, 0, 0, 0],
    Organisation: [0, 0, 0, 0, 0, 0],
    Email: [0, 0, 0, 0, 0, 0],
    Integrations: [0, 0, 0, 0, 0, 0],
    "API Keys": [0, 0, 0, 0, 0, 0],
  },
  "Client Admin": {
    Tasks: [0, 0, 0, 0, 0, 0],
    Approvals: [0, 0, 0, 0, 0, 0],
    "SLA Monitor": [0, 0, 0, 0, 0, 0],
    "Activity Log": [0, 0, 0, 0, 0, 0],
    Reports: [0, 0, 0, 0, 0, 0],
    Workflow: [0, 0, 0, 0, 0, 0],
    // A client sees none of the firm's selling, as before.
    Pipeline: [0, 0, 0, 0, 0, 0],
    Leads: [0, 0, 0, 0, 0, 0],
    Contacts: [0, 0, 0, 0, 0, 0],
    "Sales Targets": [0, 0, 0, 0, 0, 0],
    "Teams & Routing": [0, 0, 0, 0, 0, 0],
    Quotations: [0, 0, 0, 0, 0, 0],
    // Was one "Finance: see and export your own".
    Invoices: [1, 0, 0, 0, 0, 1],
    Payments: [1, 0, 0, 0, 0, 1],
    "Plan & Billing": [1, 0, 0, 0, 0, 1],
    "Service Catalog": [1, 0, 0, 0, 0, 1],
    Documents: [1, 0, 0, 0, 0, 0],
    Appointments: [1, 0, 0, 0, 0, 0],
    Courier: [1, 0, 0, 0, 0, 0],
    "Gov Centers": [1, 0, 0, 0, 0, 0],
    "Document Types": [1, 0, 0, 0, 0, 0],
    "Users & Roles": [0, 0, 0, 0, 0, 0],
    Organisation: [0, 0, 0, 0, 0, 0],
    Email: [0, 0, 0, 0, 0, 0],
    Integrations: [0, 0, 0, 0, 0, 0],
    "API Keys": [0, 0, 0, 0, 0, 0],
  },
};

/**
 * Which module each split one came out of.
 *
 * Kept because the saved grid is keyed by module NAME: every tick an admin has made reads
 * "Accountant|Finance|Create", and "Finance" no longer exists. `migrateSplitModules()` reads this
 * to expand each saved parent tick onto its children, once, so nothing anybody configured is lost
 * in the rename. It is also the honest record of what this split did, for whoever reads it next.
 */
export const SPLIT_PARENTS: Record<string, PermModule[]> = {
  Finance: ["Invoices", "Payments", "Plan & Billing", "Service Catalog"],
  Compliance: ["Documents", "Appointments", "Courier", "Gov Centers", "Document Types"],
  Settings: ["Users & Roles", "Organisation", "Email", "Integrations", "API Keys"],
  // Quotations left Sales first; now Sales itself is gone. A saved Sales tick has to reach all six
  // or a sales rep loses the pipeline on the day this ships. Listing Quotations again is harmless:
  // the carry-across never overwrites a child that already has its own tick.
  Sales: ["Quotations", "Pipeline", "Leads", "Contacts", "Sales Targets", "Teams & Routing"],
};

/** No role may mutate the audit trail — it is append-only, and the screen locks these too. */
const APPEND_ONLY: Partial<Record<PermModule, PermAction[]>> = {
  "Activity Log": ["Create", "Edit", "Approve", "Delete"],
};

/**
 * PADDED, not re-typed in sixty places. Every preset above is six numbers because six is what the
 * actions were; anything added after them defaults OFF, which for a scope permission is the only
 * safe direction — a tick nobody made must not hand a rep the firm's pipeline on deploy day.
 */
export const presetFor = (label: string, mod: PermModule): number[] => {
  const row = TUNE[label]?.[mod] ?? PRESET[label] ?? [1, 0, 0, 0, 0, 0];
  return row.length >= ACTIONS.length ? row
    : [...row, ...Array(ACTIONS.length - row.length).fill(0)];
};

/** How long either cache is trusted. One number, so the grid and the exceptions never age apart. */
const CACHE_MS = 30000;
let _cache: { at: number; grid: Record<string, boolean>; labels: Record<string, string>; bases: Record<string, string> } | null = null;

/** Stored overrides + the custom-role id→label map, cached briefly (same 30s as role resolution). */
async function load() {
  if (_cache && Date.now() - _cache.at < CACHE_MS) return _cache;
  const labels: Record<string, string> = { ...ROLE_LABEL };
  // A custom role inherits its BASE role's defaults for any cell nobody has set. Without this a
  // role built on Admin would fall to the bare [View] default and lock its holders out of work
  // they were explicitly given — the opposite of what creating it was for.
  const bases: Record<string, string> = {};
  let grid: Record<string, boolean> = {};
  try {
    const [p, r] = await Promise.all([
      prisma.appSetting.findUnique({ where: { key: "perms" } }),
      prisma.appSetting.findUnique({ where: { key: "roles" } }),
    ]);
    const v = p?.value as any;
    if (v && typeof v === "object" && !Array.isArray(v)) grid = v;
    for (const row of (Array.isArray(r?.value) ? (r!.value as any[]) : [])) {
      // `label` is what the console has always written; `name` was what this read. So a role created
      // in Settings never reached the engine: labels[id] stayed undefined, can() found no grid and no
      // preset, and every holder of that role was refused everything the matrix governs — while the
      // role itself showed up perfectly in the picker and on the user. Both spellings accepted, the
      // console's first, because that is the one on disk.
      const rowLabel = row?.label ?? row?.name;
      if (row?.id && rowLabel) {
        labels[row.id] = String(rowLabel);
        if (row.base && PRESET[String(row.base)]) bases[row.id] = String(row.base);
      }
    }
  } catch {
    // A database blip must not lock the building. Fall through on presets rather than refusing
    // everybody — the hardcoded gates underneath are still in force.
    if (_cache) return _cache;
  }
  _cache = { at: Date.now(), grid, labels, bases };
  return _cache;
}

/**
 * THE OTHER ROLES A PERSON HOLDS, cached beside the grid and for the same reason: this is read on
 * every request the matrix governs, and a database round trip to answer "just the one, like
 * everybody else" is a tax on the whole app.
 *
 * An empty list is a real answer and is cached as such; a missing key means "not looked up yet".
 */
let _extraCache: { at: number; byUser: Record<string, string[]> } | null = null;

/**
 * ONE PERSON'S EXCEPTIONS, cached the same way and for the same reason: read on every request the
 * matrix governs, and a round trip to answer "nothing special about you" — the answer for almost
 * everybody — is a tax on the whole app.
 *
 * Only the deltas their row carries. An empty object is a real answer and is cached as such; a
 * missing key means "not looked up yet".
 */
let _ovCache: { at: number; byUser: Record<string, Record<string, boolean>> } | null = null;

async function overridesFor(userId: string | undefined): Promise<Record<string, boolean>> {
  if (!userId) return {};
  if (_ovCache && Date.now() - _ovCache.at < CACHE_MS && _ovCache.byUser[userId]) return _ovCache.byUser[userId];
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { permOverrides: true } });
    const v = u?.permOverrides as any;
    const out: Record<string, boolean> = {};
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k, b] of Object.entries(v)) if (typeof b === "boolean") out[k] = b;
    }
    if (!_ovCache || Date.now() - _ovCache.at >= CACHE_MS) _ovCache = { at: Date.now(), byUser: {} };
    _ovCache.byUser[userId] = out;
    return out;
  } catch {
    // A blip must not widen access: no exceptions is the roles' own answer, which is the safe side
    // of the only direction this can be wrong in.
    return {};
  }
}

async function extraRolesFor(userId: string | undefined): Promise<string[]> {
  if (!userId) return [];
  if (_extraCache && Date.now() - _extraCache.at < CACHE_MS && _extraCache.byUser[userId]) return _extraCache.byUser[userId];
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { extraRoles: true } });
    const v = u?.extraRoles as any;
    // ROOT IS NEVER AN EXTRA ROLE. Granting it here would be a way around the root-account guard on
    // /api/users, which is the one door this has to stay shut.
    const out = Array.isArray(v) ? v.map(String).filter(r => r && r !== "super_admin") : [];
    if (!_extraCache || Date.now() - _extraCache.at >= CACHE_MS) _extraCache = { at: Date.now(), byUser: {} };
    _extraCache.byUser[userId] = out;
    return out;
  } catch {
    // A blip must not widen anybody's access: their primary role alone is the safe answer.
    return [];
  }
}

/** What one role says, with no notion of the person — the body of the old can(). */
async function roleCan(roleId: string, mod: PermModule, act: PermAction): Promise<boolean> {
  if (roleId === "super_admin") return true;
  const { grid, labels, bases } = await load();
  const label = labels[roleId];
  if (!label) return false;
  const key = `${label}|${mod}|${act}`;
  if (typeof grid[key] === "boolean") return grid[key];
  const fallback = PRESET[label] ? label : (bases[roleId] ?? label);
  return !!presetFor(fallback, mod)[ACTIONS.indexOf(act)];
}

/** Drop the cache so an admin's change takes effect on the next request, not in half a minute. */
export const invalidatePermissions = () => { _cache = null; _extraCache = null; _ovCache = null; };

export async function labelForRole(roleId: string | undefined): Promise<string | null> {
  if (!roleId) return null;
  const { labels } = await load();
  return labels[roleId] ?? null;
}

/**
 * May this role do this? Unknown roles are refused rather than defaulted — a role nobody has
 * described is not one to hand permissions to.
 */
export async function can(roleId: string | undefined, mod: PermModule, act: PermAction, userId?: string): Promise<boolean> {
  if (!roleId) return false;
  // APPEND-ONLY FIRST, AND THAT ORDER IS THE POINT. These two were the other way round, so the root
  // account was handed every action before the lock was consulted — a super admin could delete
  // activity-log entries. `gridFor` below already draws that cell as locked for Super Admin, so the
  // screen said one thing and the server did another, and the whole value of an append-only audit
  // trail is that the most powerful account cannot edit it either.
  if ((APPEND_ONLY[mod] ?? []).includes(act)) return false;        // rule 4
  if (roleId === "super_admin") return true;                       // rule 1
  /**
   * THE PERSON'S OWN EXCEPTIONS, above every role they hold and below the two rules above.
   *
   * Above the roles because that is what an exception IS: "this accountant, not the receipts" has
   * to beat what Accountant says, or it is not an exception at all — and a `false` has to beat a
   * second role's `true` as well, or granting somebody a second hat would silently undo a
   * withdrawal nobody revisited.
   *
   * Below append-only and the root rule, where no exception can reach them.
   */
  const ov = await overridesFor(userId);
  const ovKey = `${mod}|${act}`;
  if (typeof ov[ovKey] === "boolean") return ov[ovKey];
  if (await roleCan(roleId, mod, act)) return true;
  /**
   * AND THE OTHER HATS THEY WEAR.
   *
   * Only ever widens: a second role can allow what the first does not, and nothing a second role
   * lacks can take away what the first grants. That is what makes "which role wins" a question
   * nobody has to answer — and it is why append-only and the root rule sit ABOVE this, where no
   * combination of roles can reach them.
   *
   * Asked only after the primary role has refused, so the usual case — one role, like almost
   * everybody — costs one lookup of a cached list and no extra work at all.
   */
  for (const r of await extraRolesFor(userId)) {
    if (await roleCan(r, mod, act)) return true;
  }
  return false;
}

/** Every role ID the system knows — the built-ins are keys of ROLE_LABEL, these are the rest. */
export async function customRoleIds(): Promise<string[]> {
  const { labels } = await load();
  return Object.keys(labels).filter(id => !(id in ROLE_LABEL));
}

/** Every custom role's label, so the screen lists the roles the server actually knows about. */
export async function customRoleLabels(): Promise<string[]> {
  const { labels } = await load();
  const builtin = new Set(Object.values(ROLE_LABEL));
  return Object.values(labels).filter(l => !builtin.has(l));
}

/** The whole resolved grid for one role — what the screen must draw, so the two cannot disagree. */
export async function gridFor(label: string): Promise<Record<string, boolean>> {
  const { grid } = await load();
  const out: Record<string, boolean> = {};
  for (const mod of MODULES) {
    for (const act of ACTIONS) {
      const key = `${label}|${mod}|${act}`;
      const locked = (APPEND_ONLY[mod] ?? []).includes(act);
      out[`${mod}|${act}`] = label === "Super Admin" ? !locked
        : locked ? false
        : typeof grid[key] === "boolean" ? grid[key]
        : !!presetFor(label, mod)[ACTIONS.indexOf(act)];
    }
  }
  return out;
}

/**
 * The grid one PERSON actually has: every role they hold, merged.
 *
 * What the console reads for `mine`, so the sidebar shows exactly what the server will allow. The
 * primary role's grid on its own was right for everybody until somebody wore a second hat.
 */
export async function gridForUser(label: string, userId: string | undefined): Promise<Record<string, boolean>> {
  const base = await gridFor(label);
  const extra = await extraRolesFor(userId);
  const ov = await overridesFor(userId);
  if (!extra.length && !Object.keys(ov).length) return base;
  const { labels } = await load();
  const out = { ...base };
  for (const r of extra) {
    const l = labels[r];
    if (!l) continue;
    const g = await gridFor(l);
    // Union, cell by cell, in the same direction can() resolves them: a yes anywhere is a yes.
    for (const k of Object.keys(out)) if (g[k]) out[k] = true;
  }
  // And the exceptions over the top, in the same order can() resolves them.
  for (const [k, v] of Object.entries(ov)) {
    const [mod, act] = k.split("|");
    if (!MODULES.includes(mod as PermModule) || !ACTIONS.includes(act as PermAction)) continue;
    if ((APPEND_ONLY[mod as PermModule] ?? []).includes(act as PermAction)) continue;
    if (label === "Super Admin") continue;
    out[k] = v;
  }
  return out;
}

// ── Which module does a route belong to? ──────────────────────────────────────────────────────
//
// Longest prefix wins, so "/api/service-requests" is not swallowed by "/api/service-items". Order
// in this list is irrelevant; length decides.
const MODULE_OF: Array<[string, PermModule]> = [
  ["/api/workflow/tasks", "Tasks"],
  ["/api/workflow/my-work", "Tasks"],
  ["/api/workflow/instances", "Tasks"],
  ["/api/proposal-templates", "Quotations"],
  ["/api/workflow/templates", "Workflow"],
  ["/api/workflow/checklist-rules", "Workflow"],
  ["/api/workflow/field-sets", "Workflow"],
  ["/api/assignment-rules", "Workflow"],
  ["/api/prereq-check", "Workflow"],
  ["/api/team-performance", "Tasks"],
  ["/api/sla", "SLA Monitor"],
  ["/api/upgrade-requests", "Approvals"],
  ["/api/activities", "Activity Log"],
  ["/api/audit", "Activity Log"],
  ["/api/companies", "Clients"],
  ["/api/employees", "Clients"],
  ["/api/service-requests", "Clients"],
  ["/api/workforce", "Clients"],
  ["/api/workforce-history", "Clients"],
  // NOT "/api/credentials". The vault holds every client's government portal passwords, and mapping
  // it here handed it to the Clients module — which PRO Officer, Accountant and Sales all hold View
  // on by default. Because requireReadRole defers to this grid whenever it governs a route, the
  // admin-only rule written on those routes became dead code, and any of those roles could list the
  // vault and reveal any client's password in plaintext. Verified against a running server before
  // this line was removed.
  //
  // Ungoverned here means it keeps its own gate — requireReadRole("super_admin", "admin") on the
  // list and the reveal, requireWriteRole on the writes — which is what those routes always claimed
  // to do. The coverage report lists it as ungoverned, which is the honest answer: this grid is not
  // the whole story for the vault, deliberately.
  ["/api/documents", "Documents"],
  ["/api/courier-shipments", "Courier"],
  ["/api/setup-check", "Organisation"],
  ["/api/invoices", "Invoices"],
  ["/api/payments", "Payments"],
  ["/api/packages", "Plan & Billing"],
  ["/api/service-items", "Service Catalog"],
  ["/api/zatca-qr.svg", "Invoices"],
  // Money paid out on a client's behalf, waiting to be billed. It is read on the way to raising an
  // invoice and it is only ever billed, so it belongs to Invoices rather than to a module of its own.
  ["/api/disbursements", "Invoices"],
  // ── Sales, split five ways ──
  // One "Sales" could not say any of the things a PRO firm actually needs to say: that the front
  // line may look up a client's number but not the deal pipeline, that a junior may triage web
  // enquiries without seeing deal values, that a salesperson works the pipeline but must not edit
  // the routing rules that decide who gets which lead.
  ["/api/pipeline", "Pipeline"],
  // Configuration AND the board's columns come from here, so it travels with Pipeline rather than
  // with the setup screen — gating it elsewhere would leave a salesperson a board that cannot draw.
  ["/api/pipeline-stages", "Pipeline"],
  ["/api/opportunities", "Pipeline"],
  ["/api/crm-dashboard", "Pipeline"],
  ["/api/leads", "Leads"],
  ["/api/lead-scores", "Leads"],      // scores OF open leads, not the scoring rules
  ["/api/inbox", "Leads"],
  ["/api/mailbox", "Leads"],
  ["/api/contacts", "Contacts"],
  ["/api/interactions", "Contacts"],
  ["/api/follow-ups", "Contacts"],
  ["/api/booking-links", "Contacts"],
  ["/api/targets-forecast", "Sales Targets"],
  ["/api/sales-targets", "Sales Targets"],
  // Sales Teams and PRO Teams are one route and therefore one module. Saying otherwise in the
  // matrix would be a promise the server cannot keep.
  ["/api/teams", "Teams & Routing"],
  ["/api/assignable-owners", "Teams & Routing"],
  ["/api/owner-rotation", "Teams & Routing"],
  ["/api/quotations", "Quotations"],
  ["/api/sales-report", "Reports"],
  ["/api/ops-report", "Reports"],
  ["/api/stage-analytics", "Reports"],
  ["/api/email-log", "Reports"],
  ["/api/settings", "Organisation"],
  // An admin diagnostic about the grid itself. /api/permissions stays UNMAPPED on purpose, a few
  // lines down: it is how a role discovers its own grid, and gating that behind a permission would
  // mean needing the permission to find out you lack it.
  ["/api/permissions/coverage", "Users & Roles"],
  ["/api/users", "Users & Roles"],
  ["/api/api-keys", "API Keys"],
  ["/api/email-config", "Email"],
  ["/api/integrations", "Integrations"],
  ["/api/record-sequences", "Organisation"],
  ["/api/packs", "Organisation"],
  ["/api/countries", "Organisation"],
  ["/api/notifications", "Dashboard"],
  ["/api/appointments", "Appointments"],
  ["/api/gov-centers", "Gov Centers"],
  ["/api/document-types", "Document Types"],
  ["/api/workforce-bands", "Clients"],
  ["/api/groups", "Clients"],
  ["/api/subscriptions", "Plan & Billing"],
  ["/api/custom-objects", "Organisation"],
];

/**
 * Routes this file must NEVER gate.
 *
 * Signing in, reading who you are, reporting a crash and the health check cannot depend on a
 * permission — you would need the permission to discover you lack it. `/api/settings/perms` is
 * exempt on READ for the same reason the screen must load before it can be edited; its write is
 * still gated as Settings.Edit below.
 */
const EXEMPT = [
  "/api/auth", "/api/health", "/api/error-reports", "/api/cron", "/api/public",
  "/api/portal", "/api/upload", "/api/files", "/api/stream", "/api/stream-ticket", "/book/",
];

/**
 * ACTING ON A STEP THAT IS ASSIGNED TO YOU IS NOT EDITING THE TASK BOARD.
 *
 * These three already carry the authority on who may act: `mayActOnTask` requires the step to be
 * queued to your role, assigned to you by name, unclaimed, or you to be an admin — plus a scoped
 * rule letting a lead cover their own discipline. The matrix was a second, blunter gate on top of
 * it, and it mapped these to Tasks.Edit because the path ends in `/complete`.
 *
 * Which meant the Accountant preset — Tasks: View only, deliberately, because accountants do not
 * run the task board — refused an accountant the one thing a workflow had explicitly routed to
 * them. "Pay the Fee" on a live Work Permit renewal sat with the accountant it was assigned to,
 * and pressing Complete step answered "Your role does not have Edit access to Tasks". No
 * permission could be ticked to fix it without also handing that role the whole board.
 *
 * So the step's own gate is the authority here, and the matrix stands aside. Deliberately NOT the
 * whole `/tasks/` subtree: `/credential` reads a client's vault entry and keeps its Tasks.View
 * requirement.
 */
const STEP_ACTIONS = ["/complete", "/checklist", "/reassign"];
const isStepAction = (path: string) =>
  path.startsWith("/api/workflow/tasks/") && STEP_ACTIONS.some(a => path.endsWith(a));

const isExempt = (path: string) =>
  isStepAction(path) || EXEMPT.some(p => path === p || path.startsWith(p + "/") || path.startsWith(p));

/**
 * WHAT THIS GRID ACTUALLY GOVERNS.
 *
 * The modules are not a list somebody may add to, and that is worth saying plainly rather than
 * leaving people to discover it. A module means something only because MODULE_OF binds route
 * prefixes to it; a module an admin invented would bind to no routes, so every box ticked under it
 * would enforce precisely nothing — which is the exact lie this file was written to end. Adding one
 * is a code change because the thing being named has to exist in code.
 *
 * What CAN be fixed without code is the gap this reports: a route that no module governs keeps its
 * old hardcoded gate, which is safe but invisible. It means the grid is not the whole story for
 * that route, and until now nothing said which ones. Answering it from the router itself rather
 * than a maintained list is the point — a list of what we think we registered drifts from what we
 * registered, and drifts silently.
 */
export type Coverage = {
  /** Which of the six actions each module actually has routes for — see coverageOf. */
  actions: Record<PermModule, PermAction[]>;
  modules: Array<{ module: PermModule; routes: number }>;
  ungoverned: string[];
  exempt: number;
  /**
   * ROUTES THAT ANSWER WITHOUT A TOKEN — the app's actual public surface.
   *
   * Not the same thing as `exemptPaths` below, and the difference has already misled one reader.
   * `exemptPaths` means "the staff permission grid does not judge this", which is true of every
   * `/api/portal` route because a client is not staff — they still have to sign in. THIS list is
   * the one where nobody has to: no `requireAuth` anywhere on the way in.
   *
   * Derived from the router, so it cannot be out of date. Pinned by scripts/route-review-check.ts.
   */
  openPaths: string[];
  /**
   * WHICH routes need no sign-in, not just how many.
   *
   * The count alone was enough for the panel, which only says "N exempt". It is not enough to
   * review: this is the list of everything on the public internet that answers without a token,
   * and the one list where a mistake is immediately somebody else's problem. Named so a check can
   * pin it — see scripts/route-review-check.ts.
   */
  exemptPaths: string[];
  total: number;
};

/**
 * The mount path of a router, which Express keeps only as a compiled regexp.
 *
 * `app.use("/api/appointments", crud(...))` leaves no readable path anywhere on the layer — just
 * `/^\/api\/appointments\/?(?=\/|$)/`. Unpicking it is the only way to know what was mounted
 * where.
 */
function mountPathOf(layer: any): string {
  if (layer?.regexp?.fast_slash) return "";
  const src = String(layer?.regexp?.source ?? "");
  if (!src) return "";
  // Built with RegExp rather than literals: the pattern is itself full of escaped slashes, and a
  // literal would need every one of them escaped again, which is unreadable and was wrong twice.
  const TAIL = new RegExp("\\\\/\\?\\(\\?=\\\\/\\|\\$\\)\\$?$");
  return src
    .replace(/^\^/, "")
    .replace(TAIL, "")
    .replace(/\$$/, "")
    .replace(new RegExp("\\\\/", "g"), "/");
}

export function coverageOf(stack: any[]): Coverage {
  const seen = new Set<string>();
  const paths: string[] = [];
  const verbs = new Map<PermModule, Set<PermAction>>();
  /**
   * Where `requireAuth` is mounted. `app.use("/api/x", requireAuth, …)` registers it as its own
   * layer against that path rather than as a parent of the handler, so the only way to tell whether
   * a route is behind it is to collect the mount points and compare prefixes afterwards.
   */
  const authMounts: string[] = [];
  const openPaths: string[] = [];
  // DESCENDS INTO MOUNTED ROUTERS, which it did not before.
  //
  // Every generic collection — appointments, document types, government centers, payments — is an
  // `app.use("/api/<thing>", crud(...))`, and a mounted router has no `.route` of its own. So this
  // walked straight past all of them and reported zero routes for each, while the matrix was in
  // fact governing them perfectly well. Harmless-looking undercounting until the modules were
  // split, at which point the panel started printing "Appointments 0" beside a permission that
  // visibly works — a screen calling its own enforcement imaginary.
  const walk = (layers: any[], prefix: string) => {
    for (const layer of layers ?? []) {
      const p = layer?.route?.path;
      if (typeof p === "string") {
        const full = (prefix + (p === "/" ? "" : p)) || p;
        if (!full.startsWith("/api")) continue;
        /**
         * WHICH ACTIONS THIS MODULE ACTUALLY HAS.
         *
         * Collected BEFORE the dedup below, because the dedup is by path and the verbs are the
         * whole point: /api/companies/:id is one path and two actions. The matrix was drawing six
         * checkboxes for every module whether or not the module had anything of that kind to
         * govern, so Dashboard offered Approve and Delete — a tick that could be set, saved and
         * enforced against nothing at all.
         */
        if (!isExempt(full)) {
          const mod0 = moduleOf(full);
          if (mod0) {
            for (const verb of Object.keys(layer.route?.methods ?? {})) {
              if (verb === "_all") continue;
              const act = actionOf(verb, full);
              const set = verbs.get(mod0) ?? new Set<PermAction>();
              set.add(act);
              verbs.set(mod0, set);
            }
          }
        }
        // One entry per path: the same path registered for GET and PUT is one thing to govern, and
        // counting it twice would overstate how much of the app each module covers.
        if (seen.has(full)) continue;
        seen.add(full);
        paths.push(full);
        const ownGuards: any[] = layer.route?.stack ?? [];
        if (ownGuards.some(g => g?.name === "requireAuth" || g?.handle?.name === "requireAuth")) {
          authMounts.push(full);
        }
        continue;
      }
      if (layer?.name === "requireAuth" || layer?.handle?.name === "requireAuth") {
        authMounts.push(prefix + mountPathOf(layer));
      }
      const child = layer?.handle?.stack;
      if (Array.isArray(child)) walk(child, prefix + mountPathOf(layer));
    }
  };
  walk(stack ?? [], "");
  const counts = new Map<PermModule, number>();
  const ungoverned: string[] = [];
  const exemptPaths: string[] = [];
  let exempt = 0;
  for (const p of paths) {
    if (isExempt(p)) { exempt++; exemptPaths.push(p); continue; }
    const m = moduleOf(p);
    if (m) counts.set(m, (counts.get(m) ?? 0) + 1);
    else ungoverned.push(p);
  }
  // Compared after the walk, because a mount can be registered before or after the routes under it.
  for (const p of paths) {
    if (!authMounts.some(m => m === "" || p === m || p.startsWith(m.endsWith("/") ? m : m + "/"))) {
      openPaths.push(p);
    }
  }
  return {
    /**
     * The action vocabulary, per module — what the permission matrix is allowed to offer.
     *
     * View is always in it, whatever the routes say: View is what makes the screen appear in the
     * sidebar at all, and a module with no GET route still has a menu item to grant or withhold.
     * Export likewise, because several exports are built in the browser from data already fetched
     * and have no route of their own to be counted — greying those would take away something that
     * works. Create / Edit / Approve / Delete are offered only where a route exists to enforce them.
     */
    actions: Object.fromEntries(MODULES.map(m => {
      const got = verbs.get(m) ?? new Set<PermAction>();
      return [m, ACTIONS.filter(a => a === "View" || a === "Export"
        // Not a route's action — see ACTIONS. Offered where a whole-firm view exists, dead elsewhere.
        || (a === "Everyone" && SCOPE_WIDE.includes(m))
        || got.has(a))];
    })) as Record<PermModule, PermAction[]>,
    modules: MODULES.map(m => ({ module: m, routes: counts.get(m) ?? 0 })),
    openPaths: openPaths.sort(),
    ungoverned: ungoverned.sort(),
    exempt,
    exemptPaths: exemptPaths.sort(),
    total: paths.length,
  };
}

export function moduleOf(path: string): PermModule | null {
  let best: [string, PermModule] | null = null;
  for (const row of MODULE_OF) {
    if ((path === row[0] || path.startsWith(row[0] + "/")) && (!best || row[0].length > best[0].length)) best = row;
  }
  return best ? best[1] : null;
}

/**
 * Which action is this? The verb decides by default, but a POST is not always a creation: moving a
 * deal, completing a step or suspending a client are EDITS, and treating them as Create would hand
 * "may add things" to somebody who should only be allowed to change what exists.
 */
const EDIT_SUFFIX = [
  "/move", "/done", "/cancel", "/reschedule", "/complete", "/checklist", "/waive", "/revise",
  "/suspend", "/restore", "/extend", "/void", "/lead", "/members", "/make-primary", "/reassign",
  "/read", "/sync", "/disconnect", "/connect", "/open-deal", "/convert", "/status", "/edit",
  "/exit-request", "/commission-rate", "/target", "/score-preview", "/test", "/preview",
];

export function actionOf(method: string, path: string): PermAction {
  const p = path.toLowerCase();
  if (p.includes("/approve") || p.includes("/reject")) return "Approve";
  if (p.includes("/export")) return "Export";
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return "View";
  if (m === "DELETE") return "Delete";
  if (m === "PUT" || m === "PATCH") return "Edit";
  return EDIT_SUFFIX.some(s => p.endsWith(s) || p.includes(s + "/")) ? "Edit" : "Create";
}

/**
 * SETTINGS ANY STAFF USER MAY READ — AND ONLY READ.
 *
 * `/api/settings` maps to Organisation, which is right for every one of these as a WRITE and wrong
 * for four of them as a read. They are not settings in the sense the grid means; they are the
 * reference data the console renders with, and a user who may open a quotation at all needs them
 * to see the same quotation an admin sees.
 *
 * What it cost while they were gated, measured on a sales role: every settings key answered 403,
 * so the quotation composer showed no saved payment-term sets — a salesperson got a blank stage
 * row to fill in by hand while an admin got the firm's own schedules in a picker, on the same
 * quotation. `printLayout` and `printBranding` were the same bug one step along: the documents
 * that role sends would have been rendered without the firm's letterhead, colours and footer.
 *
 * NONE of these says anything a reader is not already looking at. `org` is the firm's own name and
 * tax number, printed on every document; the two print keys are a logo and a footer; `paymentTerms`
 * is the schedule being offered to the client, and `acquisitionCountries` is the eight or so
 * countries the firm sells formations in — a dropdown on the same composer, found by sweeping
 * every one of the 86 paths the console fetches at boot against all five roles rather than by
 * waiting for somebody to report the second half of the same bug.
 *
 * Nothing here is personal data and nothing is a security posture — `security`, `perms`, `roles`, `notifRules` and the rest stay exactly as gated
 * as they were.
 *
 * READ ONLY. A PUT to the same path still resolves to Organisation.Edit, so this widens what can be
 * seen and nothing at all about what can be changed. scripts/settings-read-gate-check.ts holds
 * both halves of that to its face.
 */
const SETTINGS_READ_OPEN = new Set(["org", "printLayout", "printBranding", "paymentTerms", "acquisitionCountries"]);
const SETTINGS_KEY = /^\/api\/settings\/([A-Za-z0-9_-]+)$/;

/** null → this route is not governed by the matrix and keeps whatever gate it already had. */
export function permFor(method: string, path: string): { module: PermModule; action: PermAction } | null {
  if (isExempt(path)) return null;
  // Read-only reference data, above. `requireStaff` still stands; only the matrix stands aside.
  const m0 = (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD") && SETTINGS_KEY.exec(path);
  if (m0 && SETTINGS_READ_OPEN.has(m0[1])) return null;
  const mod = moduleOf(path);
  if (!mod) return null;
  return { module: mod, action: actionOf(method, path) };
}
