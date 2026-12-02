// ── BPM Workflow engine ───────────────────────────────────────────────
// A token/frontier executor over a DAG stored on WorkflowTemplate.graph.
// Auto nodes (start/notify/webhook/delay/decision/parallel_*/end) execute and advance
// immediately; wait nodes (task/approval) create a WorkflowTask and pause until it is
// completed via completeTask(), which resumes the frontier from that node.
import { Router } from "express";
import { prisma } from "./db.js";
// `Prisma.DbNull` is the only way to write SQL NULL into a Json column — a plain `null` stores the
// JSON value null, which reads back as a draft that exists and is empty.
import { Prisma } from "@prisma/client";
import { evaluateFieldSet, normalizeFields } from "./fieldsets.js";
import { homeCurrency, homeCountry } from "./orgsettings.js";
import { nextNumber } from "./sequence.js";
import { notifyDocumentRenewed, notifyRequestCompleted, notifyRequestRejected } from "./notify.js";
import { validateGraph, stepsMissingRole, type GraphIssue } from "./workflow-validate.js";
import { evaluateRule } from "./dealchecklist.js";
import { figuresForFee } from "./money.js";
import { unmetPrereqs } from "./jobs.js";
import { adoptMainCr } from "./establishments.js";
import { requireAuth, requireStaff, requireWriteRole, logActivity, logNotification, logAudit } from "./auth.js";

import { MONEY, parseMoney, minorFromTyped, moneyAmountText, recordDisbursements } from "./disbursements.js";

const nowISO = () => new Date().toISOString();

// ── Structured document checklists (items + per-item state + dynamic resolution) ──
type ChecklistItem = { key: string; label: string; required: boolean };
const slug = (s: string) => (String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "item");
// Normalize a checklist config (string[] | {key?,label,required?}[] | legacy {label,done}[]) → item defs.
function normalizeItems(raw: any): ChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(Boolean).map((x: any) => typeof x === "string"
    ? { key: slug(x), label: x, required: true }
    : { key: x.key || slug(x.label || ""), label: x.label ?? x.key ?? "Item", required: x.required !== false });
}
// Overall run progress for a workflow instance.
// Denominator = the human (task|approval) nodes in the TEMPLATE graph — a stable total. Using
// "tasks created so far" would inflate progress, because steps are only materialised as the token
// reaches them (a 5-step run with 1 created step would read 0/1 = 0%, then 1/1 = 100%).
// Falls back to the created-task count when the graph is unavailable.
/**
 * Is this address one the training brake should withhold?
 *
 * True when client email is on hold AND the address is not an active staff mailbox. The test is
 * on the RECIPIENT rather than the step, because a Notify step is whatever somebody configured
 * it to be: the same node emails a client on one template and an officer on another.
 *
 * A lookup failure answers false — a database hiccup must not silently swallow a notification
 * that was meant to go out.
 */
async function heldFromClient(to: string): Promise<boolean> {
  try {
    const { clientEmailHeld } = await import("./notify.js");
    if (!(await clientEmailHeld())) return false;
    const staff = await prisma.user.findFirst({
      where: { email: to.trim().toLowerCase(), type: "staff", status: "active" },
      select: { id: true },
    });
    return !staff;
  } catch { return false; }
}

export function runProgress(graph: any, tasks: { status: string }[]): { done: number; total: number; pct: number } {
  const total = (graph?.nodes || []).filter((n: any) => n.type === "task" || n.type === "approval").length || tasks.length;
  const done = tasks.filter(t => t.status !== "active").length;
  return { done, total, pct: total ? Math.min(100, Math.round((done / total) * 100)) : 0 };
}

// matchCond used to live here with a SHORTER operator list — no gte/lte — so a rule that
// filtered on a pipeline stage matched every time on a workflow step. It lives in
// dealchecklist.ts now, with the evaluator, so a rule means one thing wherever it is used.
// Union of document sets from a ChecklistRule's rows whose conditions all match the instance variables.
async function resolveDynamic(ruleId: string, vars: Record<string, any>): Promise<ChecklistItem[]> {
  const rule = await prisma.checklistRule.findUnique({ where: { id: ruleId } });
  return evaluateRule(Array.isArray((rule as any)?.rows) ? (rule as any).rows : [], vars).items as ChecklistItem[];
}
/**
 * Choose who a new step belongs to: the ACTIVE staff member holding that role with the fewest open
 * tasks. Least-loaded rather than plain round-robin, because a round robin keeps handing work to
 * someone already buried. Ties break on name so the result is deterministic (and testable).
 * Returns the PERSON, not just their name. It used to return a string, which meant the caller wrote
 * a display name and nothing else — so a task could never be turned into a mailbox and the officer
 * doing the work could not be told about it. The name is still returned for the display mirror.
 * Null when nobody holds the role, which leaves the old unassigned behaviour intact.
 */
/**
 * Turn a display name back into a person — but only when there is exactly one candidate.
 *
 * Names reach this code from places that only ever held a name: a template that hard-codes "Layla
 * Ahmed", a run variable, the reassign form. Somebody has to bridge that to an id, and this is the
 * only place that does it.
 *
 * TWO MATCHES MEANS NO MATCH. Guessing between two people called Ahmed would send one of them
 * somebody else's work; returning null leaves the task showing the name it always showed, and the
 * notification falls back to the admins, who can see the ambiguity and fix it.
 */
export async function resolveStaffByName(name: string | null | undefined): Promise<{ id: string; name: string } | null> {
  const n = String(name ?? "").trim();
  if (!n || n === "Unassigned") return null;
  const hits = await prisma.user.findMany({
    where: { name: n, type: "staff", status: "active" },
    select: { id: true, name: true },
    take: 2,
  });
  return hits.length === 1 ? hits[0] : null;
}

/** Who at this client does this role's work, if anybody, and if they still can. */
export async function clientRoleOwner(companyId: string | null | undefined, role: string):
  Promise<{ id: string; name: string; email: string } | null> {
  if (!companyId || !role) return null;
  const co = await prisma.company.findUnique({ where: { id: String(companyId) }, select: { roleOwners: true, queueWork: true } }).catch(() => null);
  // SHARED WORK IS A CHOICE, not a missing officer. With this set the client still has an owner on
  // record — the relationship, the person the client asks for — but the steps go to the role's
  // queue for whoever picks them up. Business Setup is thirty-eight steps and no firm runs them all
  // through one officer; the only way to get that before was to name nobody at all.
  if (co?.queueWork) return null;
  const map: any = (co?.roleOwners && typeof co.roleOwners === "object") ? co.roleOwners : {};
  const userId = String(map[role] ?? "").trim();
  if (!userId) return null;
  // ACTIVE, STAFF, AND STILL HOLDING THE ROLE. A named officer who left, was deactivated or moved
  // teams is ignored rather than assigned to — the alternative is work handed to somebody who cannot
  // do it or is not there. The step then waits in the role's queue, which somebody will see.
  return prisma.user.findFirst({
    where: { id: userId, status: "active", type: "staff", roleId: role },
    select: { id: true, name: true, email: true },
  }).catch(() => null);
}

/**
 * Is this step's work shared — the client's, this workflow's, or neither?
 *
 * TWO FLAGS, because they answer different questions. A client can be run entirely by a shared
 * desk (Company.queueWork), and a KIND OF CASE can be shared for everybody
 * (WorkflowTemplate.queueWork) — Business Setup is thirty-eight steps nobody runs alone, while the
 * same client's iqama renewals still belong to the officer named on them. Either one is enough.
 */
export async function workIsShared(companyId?: string | null, templateId?: string | null): Promise<boolean> {
  if (templateId) {
    const tpl = await prisma.workflowTemplate.findUnique({ where: { id: String(templateId) }, select: { queueWork: true } }).catch(() => null);
    if (tpl?.queueWork) return true;
  }
  if (companyId) {
    const co = await prisma.company.findUnique({ where: { id: String(companyId) }, select: { queueWork: true } }).catch(() => null);
    if (co?.queueWork) return true;
  }
  return false;
}

export async function pickAssignee(
  role: string,
  /** What the step is about, so a routing rule can say who is right for it rather than who is free. */
  facts?: import("./routing.js").RoutingFacts & { companyId?: string | null; templateId?: string | null },
): Promise<{ id: string; name: string; email: string; why?: string } | null> {
  // A routing rule refines this decision; it never invents one. Nothing matching falls through to
  // the client's own officer below, which is where the answer normally comes from.
  if (facts) {
    const { routeFor } = await import("./routing.js");
    const routed = await routeFor("task", facts);
    if (routed.userId) {
      // A rule naming a PERSON is honoured even when they do not hold the step's role: somebody
      // wrote "GOSI deregistration goes to Noura" on purpose, and silently overruling that with the
      // role would make the rule look broken rather than overridden.
      const u = await prisma.user.findUnique({ where: { id: routed.userId }, select: { id: true, name: true, email: true } });
      if (u) return { ...u, why: routed.why };
    }
    // A rule naming a ROLE redirects WHICH role is looked up on the client, then falls through.
    if (routed.role) role = routed.role;
  }

  // THE CLIENT'S OWN OFFICER, AND NOBODY ELSE.
  //
  // A person-naming rule is about a KIND of work — "GOSI deregistration goes to Noura" — and is
  // narrower than "Omar handles this client", so it wins. Below that, the officer named on the
  // client is the answer, and when there is no such officer the answer is NOBODY.
  //
  // There used to be a load balancer here, handing the step to whoever had fewest open steps. It
  // kept work moving and it did not know whose client it was, so on an installation where nobody
  // had named a client's officer it spread every client's work evenly across the team: fifty-nine
  // steps sat with one officer for clients he had no relationship to, and the client screen said
  // "Whoever is free" the whole time, truthfully. Being free is not a reason to be given somebody
  // else's client.
  //
  // Returning null leaves the step in the ROLE's queue, which is not the same as losing it: every
  // holder of that role sees it and can claim it, and mayActOnTask lets any of them act on it. The
  // caller logs and alerts on an unowned step, so it is waiting in the open rather than quietly.
  //
  // OUTSIDE the routing block on purpose. It reads a fact about the client, not a rule, so a caller
  // that passes no routing facts — the job that re-tries orphaned steps — must still honour it.
  // SHARED WORK SKIPS THE OWNER, AND ONLY THE OWNER. A routing rule above still wins: "MISA
  // filings go to Fahad" is a deliberate statement about a kind of work, and sharing the rest of
  // the case is no reason to overrule it.
  if (await workIsShared(facts?.companyId, facts?.templateId)) return null;

  const owner = await clientRoleOwner(facts?.companyId, role);
  return owner ? { ...owner, why: `this client's ${role.replace(/_/g, " ")}` } : null;
}

// The effective checklist for a task node at runtime: dynamic rule (if configured) else the node's own list.
async function resolveChecklist(config: any, vars: Record<string, any>): Promise<ChecklistItem[]> {
  const c = config ?? {};
  if (c.checklistSource === "dynamic" && c.checklistRuleId) {
    try { const dyn = await resolveDynamic(c.checklistRuleId, vars); if (dyn.length) return dyn; } catch { /* fall back to static */ }
  }
  // Inherit the documents the SERVICE asks for — the same list the client's request form used. One
  // definition, so a collect step cannot drift from what the client was actually asked to upload,
  // and the ticks below can line up with the files that already arrived.
  if (c.checklistSource === "service") {
    try {
      const svc = vars.serviceId
        ? await prisma.serviceItem.findUnique({ where: { id: String(vars.serviceId) } })
        : (vars.serviceName ? await prisma.serviceItem.findFirst({ where: { name: String(vars.serviceName) } }) : null);
      const req: any[] = Array.isArray(svc?.requiredDocs) ? (svc!.requiredDocs as any[]) : [];
      const items = req.filter(d => d && d.key && d.label).map(d => ({ key: String(d.key), label: String(d.label), required: d.required !== false }));
      if (items.length) return items;
    } catch { /* fall through to the node's own list rather than creating a step with nothing on it */ }
  }
  return normalizeItems(c.checklist);
}

/**
 * Tick off what the client already sent.
 *
 * The whole point of asking for documents at request time is that nobody asks twice. Without this
 * the collect step opens with every box empty, so the officer either re-requests papers that are
 * sitting in the request or ticks them by hand from memory — and a required-item gate would block
 * completion over a document that arrived days ago.
 *
 * Only keys that MATCH are ticked; an "other" upload has no box to tick and stays an attachment.
 */
async function preTickFromRequest(requestId: string | undefined, items: ChecklistItem[]): Promise<Record<string, any>> {
  const state: Record<string, any> = {};
  if (!requestId || !items.length) return state;
  try {
    const files = await prisma.requestAttachment.findMany({ where: { requestId: String(requestId) } });
    for (const it of items) {
      const f = files.find(x => x.docKey === it.key);
      // Not verified — a human still has to look at it. Received is a fact; verified is a judgement.
      if (f) state[it.key] = { received: true, verified: false, fileRef: f.path, note: `Sent by the client: ${f.name ?? "file"}` };
    }
  } catch { /* an unreadable attachment table must not stop the step being created */ }
  return state;
}

/**
 * The values a select will accept, whatever shape they were written in.
 *
 * This used to be `String(cap.options).split(",")`, which is exactly right for a step's own captures
 * — they store "saudi_national,expat_new_hire" — and silently catastrophic for anything storing a
 * LIST. `String([{value:"a"},{value:"b"}])` is "[object Object],[object Object]", so the allowed set
 * becomes two impossible strings and every correct answer is refused as invalid. Nothing hit it only
 * because no document type has yet been given a dropdown; with field sets there are now three
 * producers, and the shape they agree on should not be the thing standing between an officer and
 * completing a step.
 */
function allowedOptions(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((o: any) => (o && typeof o === "object" ? String(o.value ?? o.label ?? "") : String(o ?? "")))
      .map(x => x.trim())
      .filter(Boolean);
  }
  return String(raw ?? "").split(",").map(x => x.trim()).filter(Boolean);
}

/**
 * Which run variable a Document Type field feeds. `issue_document` reads these names when it writes
 * the renewed document back to Compliance, so a field marked "Expiry date" on the type lands in the
 * variable the issue step actually looks at — and the renewal updates the expiry instead of silently
 * keeping last year's.
 */
const FIELD_PURPOSE_VAR: Record<string, string> = {
  expiry: "newExpiry",
  number: "docNumber",
  issue: "issueDate",
  fee: "fee",
  receipt: "receipt",
};

/**
 * Capture fields for a step.
 *
 * Static by default. With `captureSource: "rule"` the step takes them from a FIELD SET, which is
 * managed on its own screen and travels in the country pack — so adding a question to the intake
 * form is an afternoon's configuration rather than a workflow edit. With `captureSource:
 * "document_type"` the step instead inherits the fields
 * configured on the DOCUMENT TYPE the run is about (vars.docType) — so one generic step asks for
 * Iqama Number / New Expiry Date on an Iqama run and for the work-visa fields on a work-visa run,
 * without a template per document type.
 *
 * Resolved once, at step creation, and stored on the task: a later edit to the type must not change
 * what an in-flight step is asking for, the same rule the checklist snapshot follows.
 */
/**
 * Which document a STEP is about.
 *
 * A workflow routinely touches several documents — onboarding collects a passport, a medical and an
 * insurance card, each with its own fields — so the document cannot be a property of the run. It is a
 * property of the step. Defaults to the run's own document, which is what a single-document flow like
 * a renewal wants and means those templates need no configuration at all.
 */
function stepDocType(config: any, vars: Record<string, any>): string {
  const c = config ?? {};
  if (c.docTypeSource === "specific" && String(c.docType ?? "").trim()) return String(c.docType).trim();
  return String(vars.docType ?? "").trim();
}

async function resolveCaptures(config: any, vars: Record<string, any>): Promise<any[] | undefined> {
  const c = config ?? {};
  // A FIELD SET, managed on its own screen and carried by the country pack. Same contract as a
  // checklist rule: consulted first, and only used when it actually yields fields, so a step whose
  // set did not come across in a half-installed pack still asks its own questions rather than
  // presenting a person with an empty form and accepting it.
  if (c.captureSource === "rule" && c.captureRuleId) {
    try {
      const set = await prisma.fieldSet.findUnique({ where: { id: String(c.captureRuleId) } });
      const out = evaluateFieldSet((set as any)?.rows, vars).fields;
      if (out.length) return out;
    } catch { /* fall through to the step's own fields */ }
  }
  if (c.captureSource === "document_type") {
    const docType = stepDocType(c, vars);
    if (docType) {
      const dt = await prisma.documentType.findFirst({ where: { name: docType } }).catch(() => null);
      const fields: any[] = Array.isArray(dt?.fields) ? (dt!.fields as any[]) : [];
      const out = fields
        // A file upload is not a variable — it has nowhere to go in the run's data.
        .filter(f => f && f.label && String(f.type) !== "file")
        .map(f => ({
          // slug(label), not f.id: the Document Type editor regenerates field ids on every save, so
          // an id would rename the variable each time the type was edited and quietly orphan whatever
          // had already been captured under the old name.
          var: FIELD_PURPOSE_VAR[String(f.purpose ?? "")] || slug(String(f.label)),
          label: f.label,
          type: String(f.type) === "dropdown" ? "select" : (f.type || "text"),
          // Carried so completion can write the value into the right column of the document itself
          // rather than guessing from the variable name. Blank purpose → a custom field.
          purpose: String(f.purpose ?? ""),
          fieldId: f.id || slug(String(f.label)),
          ...(Array.isArray(f.options) && f.options.length ? { options: f.options } : {}),
          required: !!f.required,
        }));
      if (out.length) return out;
    }
  }
  return Array.isArray(c.captures) ? c.captures : undefined;
}
// Runtime state for a task, deriving from legacy {label,done} checklist if no checklistState exists yet.
function effectiveState(task: any): Record<string, any> {
  if (task.checklistState && typeof task.checklistState === "object" && Object.keys(task.checklistState).length) return { ...task.checklistState };
  const state: Record<string, any> = {};
  for (const x of (Array.isArray(task.checklist) ? task.checklist : [])) {
    if (x && typeof x === "object" && "done" in x) { const k = x.key || slug(x.label || ""); state[k] = { received: !!x.done, verified: !!x.done }; }
  }
  return state;
}
/**
 * THE DOCUMENT GATE, APPLIED AND RECORDED — one copy, because there are now two ways in.
 *
 * It lived inline in the single-step complete route. The chain route, which completes the steps
 * after it, had no copy at all: a run of four steps went through with none of their required
 * documents received, because `completeTask` does not check this — the route does. A control that
 * holds on one path and not the other is not a control.
 *
 * Returns the refusal, or writes the merged state and lets the caller carry on. Incoming ticks are
 * merged over what is already on the row rather than replacing it, so a document the client
 * uploaded through the portal and the engine pre-ticked is not discarded by a form that never knew
 * about it.
 */
export async function applyChecklistGate(task: any, incoming: any): Promise<string | null> {
  if (task.nodeType !== "task") return null;            // approvals branch on approve/reject
  const items = normalizeItems(task.checklist);
  if (!items.length) return null;
  const given = (incoming && typeof incoming === "object" && !Array.isArray(incoming)) ? incoming : null;
  const base = effectiveState(task);
  const state: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(given ?? {})) {
    if (v && typeof v === "object") state[k] = { ...(base[k] ?? {}), ...(v as any) };
  }
  const { ok, missing } = checklistSatisfied(items, state, !!task.requireVerification);
  if (!ok) return `Cannot complete "${task.title}" — required document${missing.length > 1 ? "s" : ""} not ${task.requireVerification ? "verified" : "received"}: ${missing.join(", ")}`;
  if (given) await prisma.workflowTask.update({ where: { id: task.id }, data: { checklistState: state } });
  return null;
}
// Are all REQUIRED items satisfied? (received, or received && verified when requireVerification.)
function checklistSatisfied(items: ChecklistItem[], state: Record<string, any>, requireVerification: boolean): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  for (const it of items) {
    if (!it.required) continue;
    const s = state[it.key] || {};
    const done = requireVerification ? (s.received && s.verified) : s.received;
    if (!done) missing.push(it.label || it.key);
  }
  return { ok: missing.length === 0, missing };
}

type Node = { id: string; type: string; label?: string; config?: any };
type Edge = { id?: string; from: string; to: string; label?: string; condition?: string };
type Graph = { nodes: Node[]; edges: Edge[] };

function asGraph(g: any): Graph {
  const graph = (g && typeof g === "object") ? g : {};
  return { nodes: Array.isArray(graph.nodes) ? graph.nodes : [], edges: Array.isArray(graph.edges) ? graph.edges : [] };
}
const getNode = (g: Graph, id: string) => g.nodes.find(n => n.id === id);
const outEdges = (g: Graph, id: string) => g.edges.filter(e => e.from === id);
const inDegree = (g: Graph, id: string) => g.edges.filter(e => e.to === id).length;

// Which successor nodes to activate from `nodeId`, optionally filtered by an outcome/branch `key`.
// `blankFallback` (default true): when the exact branch has no wire, is a bare unconditional edge
// (condition "") an acceptable fallback? For an approval REJECT it must be FALSE — a blank edge is
// the approve/continuation path, and a rejection must never silently flow down it.
function nextTargets(g: Graph, nodeId: string, key?: string | null, blankFallback: boolean = true): string[] {
  const edges = outEdges(g, nodeId);
  if (key != null && key !== "") {
    const matched = edges.filter(e => (e.condition ?? "") === key);
    if (matched.length) return matched.map(e => e.to);
    // fall back to an else/default edge if the exact branch has no wire; a bare "" edge only counts
    // when blankFallback is allowed (never for reject).
    const conds: any[] = blankFallback ? ["else", "default", "", undefined, null] : ["else", "default"];
    const fallback = edges.filter(e => conds.includes(e.condition as any));
    return fallback.map(e => e.to);
  }
  // no key → the unconditional edges, which MAY be several: parallel branches are a real thing and
  // fanning out across them is correct.
  const uncond = edges.filter(e => !e.condition);
  if (uncond.length) return uncond.map(e => e.to);
  // …but when every edge is conditional and nobody said which branch, this used to return ALL of
  // them, and a step wired `ok` / `fix` opened BOTH: the client asked to correct the documents while
  // the same documents were being signed. Mutually exclusive branches taken simultaneously is not a
  // fallback, it is two runs wearing one run's clothes, and it is silent.
  const fallback = edges.filter(e => e.condition === "else" || e.condition === "default");
  if (fallback.length) return fallback.map(e => e.to);
  // One conditional edge and no key is unambiguous — there is only one way out.
  if (edges.length <= 1) return edges.map(e => e.to);
  const node = getNode(g, nodeId);
  throw new Error(
    `"${node?.label ?? nodeId}" branches ${edges.map(e => `"${e.condition}"`).join(" / ")} and no outcome was given. ` +
    `Complete it with one of those outcomes, or wire a default edge.`);
}

/**
 * THE WORK A GATE IS CERTIFYING — every task node upstream of an approval, back to the previous one.
 *
 * Walks against the edges and stops at any other approval node, because those steps were already
 * certified by THEIR gate and are not this one's responsibility. Taking only the immediate
 * predecessor would be easier and wrong: a stage is usually several task nodes chained, so someone
 * who did the first four of five steps could still approve the gate that covers them.
 *
 * The frontier is deduplicated, so a graph that loops back on itself (every rework path in the
 * business-setup flow does) terminates instead of walking forever.
 */
function workCertifiedBy(g: Graph, approvalNodeId: string): string[] {
  const seen = new Set<string>([approvalNodeId]);
  const work: string[] = [];
  let frontier = g.edges.filter(e => e.to === approvalNodeId).map(e => e.from);
  while (frontier.length) {
    const next: string[] = [];
    for (const id of frontier) {
      if (seen.has(id)) continue;
      seen.add(id);
      const n = getNode(g, id);
      if (!n || n.type === "approval") continue;
      if (n.type === "task") work.push(id);
      for (const e of g.edges) if (e.to === id) next.push(e.from);
    }
    frontier = next;
  }
  return work;
}

// Evaluate a decision node's branches against the instance variables → returns a branch key ("else" if none match).
/**
 * CAPTURE TYPES WHOSE ANSWER IS NOT A STRING.
 *
 * `rows` is a repeating table — shareholders with a name, a number, an email and a percentage each,
 * where the count is the client's business and not the template's. `files` is any number of
 * attachments, each with the officer's own note saying what it is, for the pile of papers a deal
 * brings that no checklist could have been written for in advance.
 */
/**
 * ONE VARIABLE, OR ONE CELL OF A TABLE: `gccHolders.0.idNumber`.
 *
 * A carried field reads the answer an earlier step gave. That was always a whole variable, which
 * is right while the thing carried is a single value — the approved trade name, the reservation
 * ID. It stops being right the moment the earlier step records a TABLE: the GCC holders are rows,
 * and the CR application asks for one of them by name and ID.
 *
 * Retyping them is the alternative, and a name retyped is a name that can differ from the one on
 * the card attached three steps earlier — which is exactly the kind of difference a registrar
 * finds and the firm does not.
 */
export function readVarPath(vars: Record<string, any> | null | undefined, path: string): any {
  if (!vars) return undefined;
  if (!path.includes(".")) return vars[path];
  let at: any = vars;
  for (const part of path.split(".")) {
    if (at == null) return undefined;
    at = Array.isArray(at) ? at[Number(part)] : at[part];
  }
  return at;
}
export const ROWS = "rows";
export const FILES = "files";

/**
 * IS THIS ANSWER ACTUALLY GIVEN?
 *
 * The test used to be `String(v).trim() !== ""`, which is right for every scalar and silently wrong
 * for anything else. `String([])` is "" so an empty table reads as missing by luck; `String([{}])`
 * is "[object Object]" so a table of EMPTY rows reads as answered, and a required field is
 * satisfied by pressing "+ Add partner" and typing nothing. Money has had its own check for the
 * same reason — an object is always truthy — and this is that check generalised rather than a
 * third special case bolted on beside it.
 */
export function captureFilled(cap: any, v: any): boolean {
  const t = String(cap?.type ?? "");
  if (t === ROWS) {
    // A cell is a string, or — for a `file` column — { path, name }. The passport attached against
    // a partner is as much an answer as their name typed beside it.
    const cell = (x: any) => (x && typeof x === "object")
      ? String((x as any).path ?? "").trim() !== ""
      : String(x ?? "").trim() !== "";
    return Array.isArray(v) && v.some(r => r && typeof r === "object" && Object.values(r).some(cell));
  }
  if (t === FILES) {
    // A note on its own is not a document: the file is the answer, the note only says what it is.
    return Array.isArray(v) && v.some(f => f && String(f.path ?? "").trim() !== "");
  }
  if (t === MONEY) return !!String((v && (v as any).amount) ?? "").trim();
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function evalDecision(node: Node, vars: Record<string, any>): string {
  const branches: any[] = Array.isArray(node.config?.branches) ? node.config.branches : [];
  for (const b of branches) {
    const left = vars[b.var];
    const right = b.value;
    let ok = false;
    switch (b.op) {
      case "eq":  ok = String(left) === String(right); break;
      case "ne":  ok = String(left) !== String(right); break;
      case "gt":  ok = Number(left) > Number(right); break;
      case "lt":  ok = Number(left) < Number(right); break;
      case "gte": ok = Number(left) >= Number(right); break;
      case "lte": ok = Number(left) <= Number(right); break;
      case "contains": ok = String(left ?? "").toLowerCase().includes(String(right ?? "").toLowerCase()); break;
      case "truthy": ok = !!left && left !== "no" && left !== "false"; break;
      default: ok = false;
    }
    if (ok) return b.key;
  }
  return "else";
}

// Terminate an instance with an outcome and write the result back to the linked subject. Shared by
// the `end` node and by any terminal path (e.g. a rejected approval with no reject branch drawn), so
// a run can never be left "running" with no open task. Idempotent: no-op if already completed.
async function finalizeInstance(inst: any, result: string, nodeId?: string | null, label?: string | null) {
  if (inst.status === "completed") return;
  const vars: Record<string, any> = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
  vars._result = result;
  inst.status = "completed";
  inst.completedAt = nowISO();
  inst.variables = vars;
  const log = (action: string, detail?: string) =>
    prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: nodeId ?? null, action, detail: detail ?? null, actor: "engine", at: nowISO() } });
  await prisma.workflowInstance.update({ where: { id: inst.id }, data: { status: "completed", completedAt: inst.completedAt, variables: vars } });
  await log("instance.completed", `${label ?? "End"} · ${result}`);
  logActivity({ type: "task", message: `Workflow ${result}: ${inst.title}${inst.clientName ? ` (${inst.clientName})` : ""}` });

  // Close the client's request when the work it started has finished. Without this every completed
  // job needs a second, manual close, and the queue slowly fills with requests that are actually
  // done — which is how a client ends up chasing something that was delivered last week.
  // A rejected outcome is NOT resolved: the run ended, the client's request did not succeed.
  try {
    const linked = await prisma.serviceRequest.findFirst({ where: { workflowInstanceId: inst.id } });
    if (linked && String(linked.status).toLowerCase() === "accepted") {
      const done = result !== "rejected";
      const reason = linked.rejectedReason || "The process could not be completed";
      await prisma.serviceRequest.update({
        where: { id: linked.id },
        data: done ? { status: "resolved" } : { status: "rejected", rejectedReason: reason },
      });
      logNotification({
        type: "task",
        title: done ? `Request completed — ${linked.clientName ?? "client"}` : `Request could not be completed — ${linked.clientName ?? "client"}`,
        message: `${linked.number ?? "Request"} · ${inst.title}`,
      });
      // Close the loop the client can see. The acceptance message promised they could follow this
      // in the portal; the last thing it owes them is being told when it ends.
      const serviceName = String(vars.serviceName || linked.type || "") || null;
      if (done) notifyRequestCompleted({ companyId: linked.companyId ?? null, number: linked.number ?? null, serviceName });
      else notifyRequestRejected({ companyId: linked.companyId ?? null, number: linked.number ?? null, serviceName, reason });
    }
  } catch { /* the run is finished either way; a link that cannot be updated must not undo that */ }

  // Close the task row that carries this run, for the same reason the cancel path does.
  //
  // Cancelling already closed it; finishing did not — so a run that completed left its task sitting
  // open forever, and an officer kept a finished job in their list with nothing to do to it. The
  // two halves of one job have to end together whichever way the run ends.
  //
  // `done` and `cancelled` are left alone: a task somebody has already closed is a record, not a
  // loose end, and finishing the run should not rewrite what they did.
  try {
    const closed = await prisma.task.updateMany({
      where: { workflowInstanceId: inst.id, NOT: { status: { in: ["done", "cancelled"] } } },
      data: { status: "done" },
    });
    if (closed.count) await log("task.closed", `${closed.count} linked task${closed.count === 1 ? "" : "s"} closed with the run`);
  } catch { /* same rule as above — a link that cannot be updated must not undo a finished run */ }

  // Update the linked subject. subjectKind = "company" → the run concerns the client itself
  // (CR/GOSI/VAT); otherwise it's an employee (Iqama/visa) — update that person + history.
  try {
    const subjectKind = String(vars.subjectKind || "").toLowerCase();
    const tpl2 = await prisma.workflowTemplate.findUnique({ where: { id: inst.templateId } });
    if (subjectKind === "company") {
      await log("company.document_processed", `${inst.clientName ?? inst.companyId ?? "company"} → ${result}`);
      logActivity({ type: "client", message: `${tpl2?.name ?? "Workflow"} ${result} for ${inst.clientName ?? "company"}` });
    } else {
      const empId = vars.employeeId;
      const applicant = vars.applicant || vars.employee || vars.applicantName;
      let emp: any = null;
      if (empId) emp = await prisma.employee.findUnique({ where: { id: String(empId) } });
      else if (applicant && inst.companyId) emp = await prisma.employee.findFirst({ where: { companyId: inst.companyId, name: String(applicant) } });
      if (emp) {
        const hist = Array.isArray(emp.history) ? emp.history : [];
        hist.unshift({ at: nowISO(), event: `${tpl2?.name ?? "Workflow"} — ${result}`, detail: inst.title, by: "workflow" });
        const data: any = { history: hist };
        if (result === "approved") data.status = "valid"; // rejected: keep status, just record history
        await prisma.employee.update({ where: { id: emp.id }, data });
        await log("employee.updated", `${emp.name} → ${result}`);
        logActivity({ type: "client", message: `${emp.name} updated by workflow: ${result}${inst.clientName ? ` (${inst.clientName})` : ""}` });
      }
    }
  } catch { /* non-fatal */ }
}

// One synchronous execution pass. Mutates `inst.variables` (persisted by the caller) and
// creates WorkflowTasks / logs as side effects. `frontier` = node ids to activate now.
//
// EXPORTED for scripts/reenter-at-node.ts. A step inserted into a template BEHIND a running case's
// frontier is never visited — the engine walks forward one node at a time and does not look back —
// so putting an in-flight run onto a newly drawn branch means re-entering it at the fork through
// this same pass, rather than hand-writing the task row the engine would have written.
export async function runFrontier(inst: any, g: Graph, frontier: string[]) {
  const vars: Record<string, any> = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
  vars._joins = vars._joins || {}; // parallel-join arrival counters
  const log = (action: string, nodeId?: string, detail?: string) =>
    prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: nodeId ?? null, action, detail: detail ?? null, actor: "engine", at: nowISO() } });

  let guard = 0;
  const queue = [...frontier];
  while (queue.length) {
    if (guard++ > 500) { await log("engine.guard_stop", undefined, "frontier exceeded 500 steps"); break; }
    const nodeId = queue.shift()!;
    const node = getNode(g, nodeId);
    if (!node) continue;

    switch (node.type) {
      // `trigger` is what the create dialog seeds and what the Builder canvas shows; `start` is what
      // this engine and the authoring spec call it. Runs only ever worked by accident: entryNodes()
      // falls back to "any node with no incoming edge", which happened to be this one, and the switch
      // logged it as an unknown type on the way past. Draw a single edge into it and the run would
      // have had no entry point at all.
      case "trigger":
      case "start":
        queue.push(...nextTargets(g, nodeId));
        break;

      case "notify": {
        // WHAT THE STEP SAYS IT DOES, AND WHAT IT DID.
        //
        // The node is configured with a channel, a recipient — `to: "{{ email }}"` — and a subject.
        // None of the three was read: this raised an in-app notification addressed to nobody and
        // logged that it had notified. The run said Notify Employee ✓ and the employee was never
        // told anything. Nobody could see it because the step had never executed at all: it sits
        // behind a 90-day probation delay, and nothing matures inside a test window, so it went
        // through several audits as "configured" on the strength of reading its config.
        //
        // There was also no interpolation anywhere in this engine, so `{{ email }}` was never a
        // placeholder — it was the literal recipient string, and always had been.
        const c = node.config ?? {};
        const ch = String(c.channel ?? "Email");
        const fill = (t: any) => String(t ?? "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => {
          const v = (vars as any)[k];
          return v === undefined || v === null ? "" : String(v);
        });
        const to = fill(c.to).trim();
        const subject = fill(c.subject).trim() || String(node.label ?? "Notification");
        const message = fill(c.template).trim() || inst.title;

        // The in-app notification stays: it is what the office sees, and it worked.
        logNotification({ type: "system", title: node.label || "Workflow notification", message });

        if (!/mail/i.test(ch)) {
          // A channel this engine cannot send on is said out loud rather than quietly treated as sent.
          await log("notify", nodeId, `${node.label ?? "Notify"} · ${ch} — recorded in the app; this engine only sends email`);
        } else if (!to) {
          // The case that was invisible: configured to email somebody, and the run holds no address.
          await log("notify.no_recipient", nodeId, `${node.label ?? "Notify"} · nothing was sent — "${String(c.to ?? "")}" resolved to no address on this run`);
          logActivity({ type: "alert", message: `⚠ "${node.label ?? "Notify"}" could not be sent — no email address on ${inst.title}${inst.clientName ? ` (${inst.clientName})` : ""}` });
        } else if (await heldFromClient(to)) {
          // THE TRAINING BRAKE reaches here too. A Notify step emails whatever address it
          // resolves to, and eight of the shipped templates resolve it to {{ clientEmail }} — so
          // without this the hold would stop every notification the product raises and let the
          // workflows walk straight past it.
          //
          // STAFF STILL GET THEIRS. The rule is the recipient, not the step: a mailbox that
          // belongs to an active staff account is a person being trained, and a step telling
          // them the government work is done is part of what they are rehearsing. Everything
          // else — the client, their employee, an address typed into the step — is held.
          await prisma.mailLog.create({ data: {
            to: to.slice(0, 191), subject: subject.slice(0, 2000),
            status: "skipped", kind: "workflow",
            error: "Client email is on hold (Settings → Notifications)",
            at: new Date().toISOString(),
          } }).catch(() => {});
          await log("notify.held", nodeId, `${node.label ?? "Notify"} · held — client email is paused; nothing was emailed to ${to}`);
        } else {
          try {
            const { sendMail } = await import("./mailer.js");
            const r = await sendMail({ to, subject, html: `<p>${message.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`, text: message, kind: "workflow" });
            await log("notify", nodeId, `${node.label ?? "Notify"} · ${r.sent ? "emailed" : "not sent (sending is switched off)"} ${to} — "${subject}"`);
          } catch (e: any) {
            // Non-fatal, and never silent: the employee not being told must not strand a run that has
            // already done its government work, but it must not read as success either.
            await log("notify.failed", nodeId, `${node.label ?? "Notify"} · could not email ${to}: ${String(e?.message ?? e)}`);
            logActivity({ type: "alert", message: `⚠ "${node.label ?? "Notify"}" could not be emailed to ${to}${inst.clientName ? ` (${inst.clientName})` : ""}` });
          }
        }
        queue.push(...nextTargets(g, nodeId));
        break;
      }

      case "webhook":
      case "api":
        await log(node.type, nodeId, `${node.label ?? node.type} → ${node.config?.url ?? "(no url)"} [stub — not sent]`);
        queue.push(...nextTargets(g, nodeId));
        break;

      // ALIASES, not a rename. The Builder writes `charge_fee` and older graphs carry `invoice` or
      // `create_invoice`, none of which this switch knew — so an invoice step drawn in the Builder fell
      // to `default:`, logged "unknown type", and the run walked on. The document was renewed and the
      // client was never billed, with nothing on screen to say a step had been dropped.
      // Renaming the stored type would have quietly rewritten templates already saved; accepting every
      // spelling fixes the existing ones too.
      /**
       * THE PAYMENT STAGE THE TERMS TIE TO THIS MOMENT.
       *
       * The quotation the client signed says "100% of Government Fees upon approval of the MISA
       * Licence". The schedule has always known that and nobody could act on it: stages were
       * raised by hand because they fall due when something happens in the real world — and a
       * step called "MISA licence approved" IS that thing happening.
       *
       * `moment` is the stage wording to bill, in the firm s own words. Matched the way a moment
       * is grouped everywhere else, so the 30% of professional fees and the 100% of government
       * fees that share it arrive as ONE invoice, as they would by hand.
       *
       * A DRAFT, like every other invoice here. The engine decides WHEN the money is due; a
       * person still decides it is right before the client ever sees it.
       *
       * Never fatal and never twice: the run carries on if there is no quotation, no matching
       * stage, or it has already been billed, and says which in the log.
       */
      case "stage_invoice": {
        const c = node.config ?? {};
        const moment = String(c.moment ?? node.label ?? "").trim();
        const qid = String(vars.quotationId ?? "").trim();
        try {
          if (!qid) await log("stage_invoice_skipped", nodeId, "this run is not linked to a quotation");
          else if (!moment) await log("stage_invoice_skipped", nodeId, "the step does not say which payment moment to bill");
          else {
            const { raiseMomentInvoice } = await import("./stageinvoice.js");
            const out = await raiseMomentInvoice(qid, moment);
            if (out.raised) {
              await log("stage_invoice", nodeId, `${out.raised.number} · ${out.quotation} · ${moment} · SAR ${(Number(out.raised.totalMinor ?? 0) / 100).toFixed(2)}`);
              logActivity({ type: "finance", message: `Draft invoice ${out.raised.number} raised by ${inst.title} — ${moment}` });
            } else {
              await log("stage_invoice_skipped", nodeId, String(out.reason ?? "nothing to bill"));
            }
          }
        } catch (e: any) {
          await log("stage_invoice_failed", nodeId, String(e?.message ?? e));
        }
        queue.push(...nextTargets(g, nodeId));
        break;
      }

      case "charge_fee":
      case "invoice":
      case "create_invoice":
      case "draft_invoice": {
        // Fire a draft invoice into the Finance module — "task completion triggers invoice" from the spec.
        const c = node.config ?? {};
        const amount = Number(c.amount) || 0;
        // Whether the configured fee is what the client pays or what we charge before tax. Absent
        // means inclusive: that is how this amount has always been read, and defaulting the other way
        // would raise the price of every flow already in use without anyone asking for it.
        const includesVat = c.feeIncludesVat !== false;
        const figures = await figuresForFee(amount, includesVat);
        // An invoice raised by a workflow is still an invoice, so it follows the configured
        // sequence rather than a timestamp that collides once every million milliseconds.
        const number = await nextNumber("invoice");
        const label = c.service ?? node.label ?? "Workflow service";
        try {
          await prisma.invoice.create({ data: {
            number, companyId: inst.companyId ?? null, clientName: inst.clientName ?? null,
            ...figures,
            currency: c.currency || await homeCurrency(), status: "draft", date: nowISO().slice(0, 10),
            services: label,
            // This was the only one of the four invoice creators that stored no line items, so its tax
            // invoice printed a description with QTY, PRICE and AMOUNT all blank. The line is priced
            // from the SUBTOTAL rather than the configured figure, so the lines and the subtotal agree
            // whichever way the VAT question was answered — printing a 2,000 line above a 1,739.13
            // subtotal is the mismatch this whole area was just fixed to end.
            items: [{ name: label, units: 1, price: figures.subtotalMinor / 100 }],
          } });
          logActivity({ type: "finance", message: `Draft invoice ${number} (SAR ${(figures.totalMinor / 100).toFixed(2)}) from workflow: ${inst.title}` });
        } catch { /* non-fatal */ }
        await log("draft_invoice", nodeId, `${number} · SAR ${(figures.totalMinor / 100).toFixed(2)}${includesVat ? " (fee incl. VAT)" : ` (SAR ${amount} + VAT)`}`);
        queue.push(...nextTargets(g, nodeId));
        break;
      }

      case "issue_document": {
        // Close the loop: write the workflow's result back to Compliance. Reads the new document details
        // from process variables (captured at earlier stages). If vars.documentId is set → RENEW that doc
        // (archives old→new into history[]); otherwise → ISSUE a new doc against the subject
        // (employee for person docs, the company itself for company docs). Non-fatal on any error.
        const c = node.config ?? {};
        const pick = (...keys: string[]) => { for (const k of keys) { if (!k) continue; const v = vars[k]; if (v !== undefined && v !== null && String(v).trim() !== "") return String(v); } return ""; };
        let   expiry  = pick(c.expiryVar, "newExpiry", "expiryDate", "expiry");
        const number  = pick(c.numberVar, "docNumber", "newNumber", "documentNumber");
        const issue   = pick(c.issueVar, "issueDate", "issue");
        const fee     = pick(c.feeVar, "fee", "renewalFee");
        const receipt = pick(c.receiptVar, "receipt", "receiptNo");
        const docType = String(c.docType || vars.docType || node.label || "Document");
        try {
          const tpl = await prisma.workflowTemplate.findUnique({ where: { id: inst.templateId } });
          // The type is already being read for leadDays; take the issuing authority from the same row.
          // Without it every issued document showed AUTHORITY "—", even though the type knows.
          const dtRow = await prisma.documentType.findFirst({ where: { name: docType } });
          const leadDays = dtRow?.leadDays ?? 30;
          const authority = dtRow?.authority ?? null;
          const statusOf = (exp: string) => { const t = new Date(exp).getTime(); if (isNaN(t)) return { daysLeft: 0, status: "valid" }; const dl = Math.round((t - Date.now()) / 86400000); return { daysLeft: dl, status: dl < 0 ? "overdue" : dl <= leadDays ? "expiring" : "valid" }; };
          /**
           * WHICH DOCUMENT THIS STEP IS RENEWING.
           *
           * This read one run variable, `documentId`. That is right while a run renews a single
           * document and WRONG the moment it renews two — and an Iqama renewal renews two, because a
           * Saudi work permit is renewed with the Iqama and carries the same expiry. With both steps
           * reading the same variable, the second would stamp the first one's row a second time: the
           * permit would never be renewed, and the Iqama could end up wearing the permit's number.
           *
           * So a step may name its own variable, and may say "find the one this subject already
           * holds". Both are opt-in: every existing step keeps `documentId` and the behaviour it has.
           */
          const idVar = String(c.documentIdVar || "documentId");
          let documentId = vars[idVar] ? String(vars[idVar]) : "";
          if (!documentId && c.renewExisting) {
            // The subject's newest live document of this type. Superseded ones are history, and a
            // run must never reopen them.
            const subjKind = String(vars.subjectKind || dtRow?.subjectKind || "employee").toLowerCase();
            const who = subjKind === "company"
              ? { companyId: inst.companyId ?? undefined, employeeId: null }
              : { employeeId: vars.employeeId ? String(vars.employeeId) : undefined };
            if (who.employeeId || who.companyId) {
              const found = await prisma.document.findFirst({
                where: { docType, supersededAt: null, ...(who.employeeId ? { employeeId: who.employeeId } : { companyId: who.companyId, employeeId: null }) },
                orderBy: { expiryDate: "desc" },
              });
              if (found) {
                documentId = found.id;
                await log("issue_document.matched", nodeId, `${docType}: renewing the one already on file`);
              }
            }
          }
          if (documentId) {
            const existing = await prisma.document.findUnique({ where: { id: documentId } });
            if (existing) {
              /**
               * A TERM THAT WAS PAID FOR IS ARITHMETIC, NOT A QUESTION.
               *
               * A Saudi work permit is bought in 3/6/9/12-month blocks at an earlier step, so by the
               * time the renewal is recorded its new expiry is already decided. Asking the officer
               * to type it was a second chance to get it wrong, and the firm asked for it to go.
               *
               * COUNTED FROM THE EXPIRY ON FILE, not from today: cover runs on from where it ran
               * out, so renewing a fortnight early does not throw a fortnight away. The consequence
               * is the honest one — renew a permit that lapsed months ago and the new date can still
               * be in the past, which is true and is said out loud in the run log rather than
               * quietly rounded away.
               */
              if (c.expiryFromTerm && existing.expiryDate) {
                const term = String(vars[String(c.expiryFromTerm)] ?? "");
                const months = parseInt(term, 10);
                // 12 months is a year, not 360 days. The rest are the 30-day blocks the fee is
                // quoted in, which is how the firm states them ("3 month = 90 days").
                const days = months === 12 ? 365 : (months > 0 ? months * 30 : 0);
                const from = new Date(existing.expiryDate).getTime();
                if (days && !isNaN(from)) {
                  expiry = new Date(from + days * 86400000).toISOString().slice(0, 10);
                  await log("issue_document.term", nodeId, `${docType}: ${term} from ${existing.expiryDate} → ${expiry}${new Date(expiry).getTime() < Date.now() ? " (still in the past — this permit lapsed before it was renewed)" : ""}`);
                }
              }
              const st = expiry ? statusOf(expiry) : { daysLeft: existing.daysLeft, status: "valid" };
              const hist = Array.isArray(existing.history) ? (existing.history as any[]) : [];
              hist.unshift({ at: nowISO(), by: "workflow", oldExpiry: existing.expiryDate ?? undefined, newExpiry: expiry || existing.expiryDate, oldNumber: existing.docNumber ?? undefined, newNumber: number || existing.docNumber, fee: fee || undefined, receipt: receipt || undefined, note: `Renewed via ${tpl?.name ?? "workflow"}` });
              await prisma.document.update({ where: { id: documentId }, data: { expiryDate: expiry || existing.expiryDate, docNumber: number || existing.docNumber, issueDate: issue || existing.issueDate, status: st.status, daysLeft: st.daysLeft, history: hist } });
              await log("document.renewed", nodeId, `${docType} → ${expiry || "?"} (no. ${number || "—"})`);
              logActivity({ type: "compliance", message: `${docType} renewed for ${existing.person} — new expiry ${expiry || "?"}${inst.clientName ? ` (${inst.clientName})` : ""}` });
            }
          } else if (c.renewOnlyIfExists) {
            // A SYNC STEP MUST NOT INVENT A RECORD.
            //
            // A CR renewal also re-dates the Chamber of Commerce certificate and the SPL (Saudi Post)
            // address certificate — the same dates, no separate process. But a client who holds no
            // such document ON FILE would otherwise have one created here, carrying the CR's dates,
            // no number and no scan: today that is 7 CR holders and 0 of each, so the first renewals
            // would have filed 14 documents nobody entered. Updating what exists is the whole job;
            // when there is nothing to update this says so in the run's own log and moves on.
            await log("issue_document.skipped", nodeId, `${docType}: nothing on file for this client, so nothing to re-date`);
          } else {
            // Subject scope is a property of the DOCUMENT TYPE — read it from the DB (authoritative),
            // falling back to the process var, then "employee". A manually-started run won't set
            // vars.subjectKind, so without this a company-scoped doc (e.g. Commercial Register) is
            // mis-treated as employee-scoped, comes out with an empty owner, and is silently skipped.
            const dtRec = await prisma.documentType.findFirst({ where: { OR: [{ name: docType }, { id: docType }] } });
            const subjectKind = String(vars.subjectKind || dtRec?.subjectKind || "employee").toLowerCase();
            let employeeId = subjectKind === "company" ? null : (vars.employeeId ? String(vars.employeeId) : null);
            let person = subjectKind === "company" ? (inst.clientName || "Company") : String(vars.applicant || vars.employee || "");
            // Employee-scoped but the applicant name wasn't captured: resolve it from the bound employeeId.
            if (subjectKind !== "company" && !person && employeeId) {
              const emp = await prisma.employee.findUnique({ where: { id: employeeId } });
              if (emp) person = emp.name;
            }
            // …AND THE OTHER DIRECTION, which is the one that actually happens.
            //
            // A run started from a person's page carries their name, not their id — there is no
            // employeeId column on an instance, only whatever happens to be in variables. So every
            // document came out linked by free-text `person` alone, with employeeId null: two people
            // called Mohammed Ali share a record set, and expiry monitoring that keys on the employee
            // misses every one of them. Resolved here by the same name+company lookup completeTask
            // already uses, so the link is made wherever the id was never supplied.
            if (subjectKind !== "company" && !employeeId && person && inst.companyId) {
              const matches = await prisma.employee.findMany({ where: { companyId: inst.companyId, name: person }, select: { id: true } });
              // Exactly one, or none. Two employees of the same name in one company is the very
              // ambiguity this is meant to resolve, and guessing between them would be worse than
              // leaving the document on the name — so that case is left unlinked and said out loud.
              if (matches.length === 1) employeeId = matches[0].id;
              else if (matches.length > 1) {
                await log("document.ambiguous_subject", nodeId, `${docType}: ${matches.length} employees at this client are called "${person}" — the document is not linked to a record`);
              }
            }
            // The same number cannot belong to two people. A renewal or a sponsorship transfer keeps
            // its number for the SAME person and is allowed; two employees holding one Iqama is a
            // record nobody can reconcile against the portal it came from.
            if (inst.companyId && person && number) {
              const { numberHeldByAnother, clashMessage } = await import("./docnumber.js");
              const clash = await numberHeldByAnother(docType, number, person);
              if (clash) throw new Error(clashMessage(clash));
            }
            if (inst.companyId && person) {
              const st = expiry ? statusOf(expiry) : { daysLeft: 0, status: "valid" };
              // Stamped with the run that created it, so the work can be traced back from the record
              // — and so a hire the government refuses halfway through can withdraw exactly the
              // documents that hire produced, rather than every document with the same name on it.
              // A company document issued by a run for one of the client's CRs stays with that CR.
              const establishmentId = subjectKind === "company" && vars.establishmentId ? String(vars.establishmentId) : null;
              const created = await prisma.document.create({ data: { companyId: inst.companyId, person, employeeId, establishmentId, docType, expiryDate: expiry || null, issueDate: issue || null, issuingAuthority: authority, docNumber: number || null, status: st.status, daysLeft: st.daysLeft, issuedByRunId: inst.id } });
              await log("document.issued", nodeId, `${docType} (${subjectKind}) for ${person} → ${expiry || "?"}`);
              // What this replaces leaves the live reports. Without it, a second run of the same
              // onboarding left two identical live rows and every reminder fired twice.
              const { supersedePriorLive } = await import("./docnumber.js");
              const replaced = await supersedePriorLive(created, "workflow");
              if (replaced) await log("document.superseded", nodeId, `${replaced} earlier ${docType} record(s) for ${person} marked replaced by the one just issued`);
              logActivity({ type: "compliance", message: `${docType} issued for ${person} — expiry ${expiry || "?"}${inst.clientName ? ` (${inst.clientName})` : ""}` });
              // Close the loop with the client. They were told the renewal had started; nothing
              // ever told them it finished.
              notifyDocumentRenewed({ companyId: inst.companyId, docType, person, expiryDate: expiry || null, docNumber: number || null });
            } else {
              // Couldn't attach the new document to an owner. Make this VISIBLE — a silent skip made
              // the run look fully successful even though no document was created.
              const why = !inst.companyId ? "no client/company is linked to this run"
                : `no ${subjectKind === "company" ? "client name" : "employee/applicant"} is bound — start this workflow from the client's Compliance page (or bind a subject) so the issued document has an owner`;
              await log("issue_document.skipped", nodeId, `${docType} (${subjectKind}): ${why}`);
              logActivity({ type: "alert", message: `⚠ Workflow finished but could not issue ${docType} — ${why}${inst.clientName ? ` (${inst.clientName})` : ""}` });
            }
          }
        } catch (e: any) {
          // A BARE `catch {}` HERE WAS THE SILENT FAILURE.
          //
          // Everything above — resolving the subject, creating the record, notifying — sat inside a
          // swallow-everything catch, so an exception produced no document, no log line and no sign
          // on the run, and the workflow marched on to joining. Two runs of the same expatriate path
          // in the same audit: one wrote all six documents, the other wrote none and its log has no
          // `document.*` entry of any kind. Nobody reviewing it would see a problem.
          //
          // Still non-fatal — a compliance write must not strand a run that has already done its
          // government work — but it is now impossible for it to be invisible: the run carries the
          // failure, the log names it, and an alert is raised for a human.
          const why = String(e?.message ?? e);
          await log("document.failed", nodeId, `${String(node.config?.docType ?? node.label)}: ${why}`).catch(() => {});
          logActivity({ type: "alert", message: `⚠ ${String(node.config?.docType ?? "Document")} was NOT created by ${inst.title ?? "the workflow"} — ${why}${inst.clientName ? ` (${inst.clientName})` : ""}` });
          const failures: any[] = Array.isArray((vars as any)._documentFailures) ? (vars as any)._documentFailures : [];
          failures.push({ node: nodeId, docType: String(node.config?.docType ?? ""), why, at: nowISO() });
          (vars as any)._documentFailures = failures;
        }
        queue.push(...nextTargets(g, nodeId));
        break;
      }

      // A REAL pause. This used to log the intended wait and continue immediately, so a step that
      // said "wait 3 days then chase" chased instantly — the palette promised something the engine
      // did not do. The wait is recorded on the instance and the hourly tick resumes it; hours is as
      // fine-grained as this needs to be, since nothing here waits in minutes.
      // Send the paperwork somewhere, as a step of the flow.
      //
      // The last thing that happens to a renewed passport is that it goes back to the client, and that
      // was the one part no workflow could express: an officer raised the shipment by hand on another
      // screen, and the envelope had no connection to the document inside it. Raising it here links
      // both automatically, so the document can answer where it is.
      case "courier":
      case "dispatch": {
        const c = node.config ?? {};
        const direction = String(c.direction ?? "").toLowerCase() === "inbound" ? "inbound" : "outbound";
        const ref = await nextNumber("courier");
        // The document this run has been working on — set by an earlier issue/renew step. Null is a
        // normal outcome (a flow that ships something other than a tracked document); the shipment is
        // still created, it just carries no document link.
        const documentId = typeof vars.documentId === "string" && vars.documentId ? vars.documentId : null;
        // The case file this run belongs to, so the shipment shows on the task as well.
        const owningTask = await prisma.task.findFirst({ where: { workflowInstanceId: inst.id }, select: { id: true } }).catch(() => null);
        try {
          await prisma.courierShipment.create({ data: {
            ref,
            description: c.description || node.label || (direction === "inbound" ? "Document collection" : "Document delivery"),
            companyId: inst.companyId ?? null,
            clientName: inst.clientName ?? null,
            carrier: c.carrier || null,
            direction,
            // Not "in transit": nobody has handed it to a courier yet. Claiming otherwise would put a
            // parcel on the board that does not exist.
            //
            // "Requested", not "preparing", because that is the first rung of the ladder the board
            // actually draws. The old word was in no ladder at all, so every shipment this step
            // raised sat outside its own status filter — visible on the board, findable under
            // nothing. Rows written before this still resolve, through the legacy map in index.ts.
            status: "Requested",
            eta: c.eta || null,
            at: nowISO().slice(0, 10),
            documentId,
            taskId: owningTask?.id ?? null,
          } });
          logActivity({ type: "operations", message: `Courier ${ref} raised by workflow: ${inst.title}` });
        } catch { /* a shipment that cannot be raised must not strand the run */ }
        await log("courier.raised", nodeId, `${ref} · ${direction}${c.carrier ? ` · ${c.carrier}` : ""}${documentId ? " · linked to the document" : " · no document linked"}`);
        queue.push(...nextTargets(g, nodeId));
        break;
      }

      case "delay": {
        const c = node.config ?? {};
        /**
         * A WAIT THAT ENDS ON A DATE THE RUN ALREADY KNOWS, not a fixed span from now.
         *
         * `hours`/`days` can only express "wait a while", which is useless for a deadline the client
         * owns — a trade name reservation expires on ITS date, and the firm needs the desk prompted a
         * week ahead of that date however long ago the name was reserved. `untilVar` names the run
         * variable holding the date; `leadDays` is how far ahead of it to wake.
         *
         * Re-reading the variable on every pass is what makes extension a LOOP: the extension step
         * writes the new expiry back onto the same variable, and the next pass sleeps to the new date
         * with nothing to reset.
         */
        const untilVar = String(c.untilVar ?? "").trim();
        if (untilVar) {
          const raw = String(vars[untilVar] ?? "").trim();
          const base = raw ? new Date(raw.length <= 10 ? `${raw}T00:00:00Z` : raw) : new Date(NaN);
          if (isNaN(base.getTime())) {
            // No date to wait for. Falling through is right — a missing answer must not park the case
            // forever — but it is not a pause and the log must not pretend it was one.
            await log("delay.skipped", nodeId, `${node.label ?? "Delay"} — "${untilVar}" holds no date (${raw || "empty"}), so nothing was waited for`);
            queue.push(...nextTargets(g, nodeId));
            break;
          }
          const lead = Number(c.leadDays) > 0 ? Number(c.leadDays) : 0;
          const until = base.getTime() - lead * 86_400_000;
          if (until <= Date.now()) {
            /**
             * The moment is already behind us: the deadline is inside the lead window, or past. Go
             * straight on, so whatever this wait guards happens NOW rather than never —
             *
             * …UNLESS THIS WAIT ALREADY FIRED RECENTLY. A trade name extended by seven days, with a
             * seven-day lead, computes a wake moment of today: the officer pressed Extend, entered
             * the new date, and the same reminder came back in the same minute. It was right and it
             * was useless, and a reminder that nags is one people learn to click past.
             *
             * `minHours` is the floor between two firings of the same wait. The FIRST one is never
             * delayed — a name expiring today must be raised today — so this can only ever space out
             * a repeat, never silence the original.
             */
            const floorMs = (Number(c.minHours) > 0 ? Number(c.minHours) : 0) * 3600_000;
            const last = Date.parse(String((vars._woke ?? {})[nodeId] ?? ""));
            const earliest = isNaN(last) ? 0 : last + floorMs;
            if (floorMs && earliest > Date.now()) {
              vars._delays = vars._delays || {};
              vars._delays[nodeId] = new Date(earliest).toISOString();
              await log("delay.waiting", nodeId, `${node.label ?? "Delay"} — ${raw} is inside the ${lead}-day window, but this was raised less than ${floorMs / 3600_000}h ago, so the next prompt is ${new Date(earliest).toISOString()}`);
              break;
            }
            vars._woke = { ...(vars._woke ?? {}), [nodeId]: nowISO() };
            await log("delay.skipped", nodeId, `${node.label ?? "Delay"} — ${raw} is already within ${lead} day(s), so the run continues immediately`);
            queue.push(...nextTargets(g, nodeId));
            break;
          }
          vars._delays = vars._delays || {};
          vars._delays[nodeId] = new Date(until).toISOString();
          await log("delay.waiting", nodeId, `${node.label ?? "Delay"} — resumes ${new Date(until).toISOString()} (${lead} day(s) before ${raw})`);
          break;
        }
        const hours = Number(c.hours) > 0 ? Number(c.hours) : (Number(c.days) > 0 ? Number(c.days) * 24 : 0);
        if (!hours) {
          // Nothing to wait for. Passing straight through is right, but it is not a pause and the run
          // should not claim it was one.
          await log("delay.skipped", nodeId, `${node.label ?? "Delay"} — no duration set, so nothing was waited for`);
          queue.push(...nextTargets(g, nodeId));
          break;
        }
        // A WAITING PERIOD THE ENGINE CAN COUNT.
        //
        // Probation could be extended without limit — 90 days then 30, then 30, then 30, with no
        // counter, no cap and no exit. Saudi Labour Law Article 53 puts a hard ceiling of 180 days on
        // the total in all cases, so a workflow that cannot add up its own waits cannot express the
        // one rule that matters here. `accumulateInto` names a variable that each pass adds its own
        // days to, which a decision can then test with the operators it already has.
        if (c.accumulateInto) {
          const key = String(c.accumulateInto);
          const days = hours / 24;
          const before = Number(vars[key]) || 0;
          vars[key] = Math.round((before + days) * 100) / 100;
          await log("delay.counted", nodeId, `${node.label ?? "Delay"} — ${key} ${before} → ${vars[key]} days`);
        }
        const until = new Date(Date.now() + hours * 3600_000).toISOString();
        vars._delays = vars._delays || {};
        vars._delays[nodeId] = until;
        await log("delay.waiting", nodeId, `${node.label ?? "Delay"} — resumes ${until} (${hours}h)`);
        // Deliberately NOT queued onward: the frontier stops here and resumeDueDelays() picks it up.
        break;
      }

      case "decision": {
        const key = evalDecision(node, vars);
        await log("decision", nodeId, `${node.label ?? "Decision"} → ${key}`);
        queue.push(...nextTargets(g, nodeId, key));
        break;
      }

      // `split` / `join` are what the Builder palette saves; `parallel_*` is what this engine and the
      // authoring spec call them. Aliased rather than renamed — your templates already contain two of
      // each, and every one of them was being skipped silently.
      case "split":
      case "parallel_split":
        await log("parallel_split", nodeId, node.label);
        queue.push(...nextTargets(g, nodeId));
        break;

      case "join":
      case "parallel_join": {
        const need = inDegree(g, nodeId);
        const got = (vars._joins[nodeId] ?? 0) + 1;
        vars._joins[nodeId] = got;
        if (got >= need) {
          vars._joins[nodeId] = 0; // reset for potential re-entry
          await log("parallel_join", nodeId, `all ${need} branches joined`);
          queue.push(...nextTargets(g, nodeId));
        } else {
          await log("parallel_join.wait", nodeId, `${got}/${need} branches arrived`);
        }
        break;
      }

      /**
       * A CHECK THE SYSTEM ALREADY KNOWS THE ANSWER TO.
       *
       * The Iqama document type carries its own prerequisites — health insurance valid for at least
       * N months, a passport valid for at least N — and the renewal engine has been able to evaluate
       * them all along. Asking an officer "insurance valid?" put 76 people in a queue to re-type an
       * answer the database already held, and invited a wrong one: nothing stopped somebody ticking
       * Valid on an employee whose cover lapsed last month.
       *
       * So this step is not a question. It evaluates, and routes. When everything is met, nobody ever
       * sees it — the run walks straight past and the log says so. When something is not, the reason
       * goes into the run and the "fail" branch raises work with that reason written on it, so the
       * officer is told which document and how short it is rather than being asked to go and look.
       *
       * Re-entered after the fix, it evaluates again. There is no way to answer it by hand, which is
       * the point: a derived fact with a manual override is just a manual fact wearing a uniform.
       */
      case "prereq_gate": {
        const c = node.config ?? {};
        const docType = String(c.docType || vars.docType || "");
        const dt = docType ? await prisma.documentType.findFirst({ where: { name: docType } }) : null;
        if (!dt) {
          // Nothing to check against is not the same as everything being in order, and silently
          // passing would make the gate decorative. Said out loud, then passed, because blocking a
          // whole workflow on a missing configuration row helps nobody.
          await log("prereq.skipped", nodeId, `${docType || "(no document type)"}: no such type — nothing to check`);
          queue.push(...nextTargets(g, nodeId, "pass"));
          break;
        }
        const unmet = await unmetPrereqs(dt, {
          companyId: inst.companyId,
          employeeId: vars.employeeId ? String(vars.employeeId) : null,
          person: String(vars.applicant || vars.person || ""),
        });
        if (!unmet.length) {
          vars.prereqUnmet = "";
          await log("prereq.pass", nodeId, `${dt.name}: every prerequisite is met — no one was asked`);
          queue.push(...nextTargets(g, nodeId, "pass"));
        } else {
          // The sentence the officer will read, built from the rules the firm wrote down.
          vars.prereqUnmet = unmet
            .map(u => `${u.need} ${u.why}${u.months ? ` (at least ${u.months} month${u.months === 1 ? "" : "s"} of validity is required)` : ""}`)
            .join("; ") + ".";
          await log("prereq.blocked", nodeId, `${dt.name}: ${vars.prereqUnmet}`);
          queue.push(...nextTargets(g, nodeId, "fail"));
        }
        break;
      }

      case "task":
      case "approval": {
        // Idempotency: don't spawn a second live task for the same node.
        const existing = await prisma.workflowTask.findFirst({ where: { instanceId: inst.id, nodeId, status: "active" } });
        if (existing) break;
        const c = node.config ?? {};

        /**
         * A STEP THAT ONLY APPLIES TO SOME CASES, SAID ON THE STEP.
         *
         * One workflow serves six shapes of company setup, and the steps differ between them. Until
         * now the only way to run a step for some shapes and not others was a decision node and a
         * pair of edges — which means editing the SHARED chain. So adding a step for the trading
         * route rewired the route every other shape walks, and a case already running on another
         * shape picked the change up at its next step. "Edit one shape's flow" and "leave the other
         * shapes alone" could not both be true.
         *
         * `appliesIf: { var, in | equals }` is the same condition a capture's `showIf` uses, applied
         * to the whole step: when it does not hold, the run walks straight past and the log says
         * which answer sent it past. A step added this way is INERT for every shape it does not
         * name — including for runs already in flight — so one shape's flow can be edited without
         * touching another's.
         *
         * Absent, a step applies to everything, so every step that exists today is unaffected.
         */
        if (c.appliesIf?.var) {
          const cond = c.appliesIf;
          const got = String(vars[String(cond.var)] ?? "").trim().toLowerCase();
          const list = cond.in == null ? null
            : (Array.isArray(cond.in) ? cond.in : String(cond.in).split(",")).map((x: any) => String(x).trim().toLowerCase()).filter(Boolean);
          const want = String(cond.equals ?? "").trim().toLowerCase();
          const applies = list ? list.includes(got) : (want ? got === want : got !== "");
          if (!applies) {
            await log("step.skipped", nodeId,
              `${node.label ?? nodeId} — ${cond.var} is ${got ? `"${got}"` : "unanswered"}, and this step is for ${list ? list.join(", ") : want || "any answer"}`);
            queue.push(...nextTargets(g, nodeId));
            break;
          }
        }
        /**
         * A TABLE THE RUN HAS ALREADY BEEN TOLD HALF OF.
         *
         * The shells are NAMED when the structure is agreed, and their registration documents
         * arrive weeks later on another step. Without this the officer types the same three names
         * a second time beside the attachments — and the two lists disagree the first time anybody
         * is interrupted, which is a shell with no papers and papers with no shell.
         *
         * `seedFrom: { var, column, into }` on a rows capture fills it in from a rows answer the
         * run already holds: each row of the source contributes one row here, carrying that one
         * column across. The rest of the columns are the questions this step is actually asking.
         *
         * Done ONCE, when the task is created, and only while this table is still empty — the
         * same contract as the rest of a task's snapshot. A name corrected here stays corrected,
         * and re-opening the step does not undo the officer's work.
         */
        for (const seeded of seedRows(c.captures, vars)) {
          await log("rows.seeded", nodeId, `${seeded.label} — ${seeded.rows} row(s) carried from "${seeded.from}"`);
        }
        // Snapshot the effective checklist (dynamic rule → variables, else static) so later template edits don't change in-flight runs.
        const items = await resolveChecklist(c, vars);
        const role = c.assigneeRole || c.approverRole || null;
        // Give the step an owner. Templates name a ROLE, not a person, so every task landed with
        // assignee null and sat in a shared pile until somebody claimed it. Falls back to null (the
        // old behaviour) when nobody holds the role — better unassigned than assigned to the wrong desk.
        // Whoever started the run may have named an owner ("Assign to" on the New task dialog). It
        // used to be collected and then ignored, so work you assigned to yourself landed on someone
        // else's desk; the fix for that made it beat everything, which is the opposite mistake — one
        // field on a creation dialog cannot express per-step intent, but it outranked the per-step
        // roles that can. A single choice of "Administrator" therefore routed the PRO-officer steps,
        // the accountant steps and the government steps all to one person, and the roles configured
        // in the builder became decorative.
        //
        // Specific beats general:
        //   1. the node's own assignee — a template author naming a person outright
        //   2. the node's ROLE — configured per step, so it decides who that step belongs to
        //   3. the run-level "Assign to" — the case owner, for steps that name no role
        //   4. unassigned — visible to the whole role pool rather than on the wrong desk
        //
        // APPROVAL steps still ignore the run assignee entirely: routing your own approval to
        // yourself defeats the control.
        const runAssignee = node.type === "approval" ? null : (typeof vars.assignee === "string" ? vars.assignee.trim() : "");
        const ownerFallback = runAssignee && runAssignee !== "Unassigned" ? runAssignee : null;
        // The id travels with the name from here on. A template-named or run-named assignee only has
        // a name, so it is resolved once, at creation — never re-derived later from the stored string.
        // The step's own facts, so a rule can route on the authority it is done at or the country
        // the run belongs to rather than only on who happens to be free this minute.
        const picked = role ? await pickAssignee(role, {
          // Which workflow this is, so a case that is shared for every client — Business Setup —
          // queues its steps while that client's renewals still go to their own officer.
          templateId: inst.templateId ?? null,
          govCenter: (typeof c.govCenter === "string" && c.govCenter.trim()) ? c.govCenter.trim() : null,
          country: typeof vars.country === "string" ? vars.country : null,
          service: typeof vars.service === "string" ? vars.service : null,
          // The client, so a step can go to the officer who handles them. Present for every step of
          // every run, including the ones created weeks in — which is what makes this work for a
          // renewal the nightly job started, not just for work somebody raised by hand.
          companyId: inst.companyId ?? null,
        }) : null;
        // A ROLE NOBODY HOLDS IS A STEP NOBODY GETS.
        //
        // Approvals are auto-assigned by exactly the same path as tasks — the reported "approvals are
        // never auto-assigned" is not what the code does. What actually happened is quieter: this
        // installation has nobody in hr_officer, it_officer or admin, so five steps of this workflow
        // land with no owner and wait forever in a pile addressed to nobody. Falling back to
        // unassigned is right; doing it silently is not.
        if (role && !picked && !c.assignee && !ownerFallback) {
          // TELL THE TRUTH ABOUT WHICH OF THE TWO IT IS. This said "nobody holds the role" whatever
          // the cause, so a step left waiting because the CLIENT has no officer named reported a
          // staffing problem that did not exist — and the fix it implied (hire someone) was not the
          // fix it needed (name the officer on the client).
          const anyone = await prisma.user.count({ where: { roleId: role, status: "active", type: "staff" } });
          // DELIBERATE IS NOT BROKEN. A client set to shared work has no owner on its steps ON
          // PURPOSE, so the log says which it is and no alert is raised — an alert per step on a
          // thirty-eight step run is how a channel gets muted and the real ones stop being read.
          const shared = await workIsShared(inst.companyId, inst.templateId);
          const why = shared
            ? `this work is shared, so it is in the ${role.replace(/_/g, " ")} queue for whoever picks it up`
            : anyone === 0
              ? `nobody holds the role "${role}" on this installation`
              : `no ${role.replace(/_/g, " ")} is named on ${inst.clientName ?? "this client"}, so it is waiting in the ${role.replace(/_/g, " ")} queue`;
          await log("step.unassigned", nodeId, `${node.label ?? nodeId}: ${why}`);
          if (!shared) logActivity({ type: "alert", message: `⚠ "${node.label ?? nodeId}" has no owner — ${why}${inst.clientName ? ` (${inst.clientName})` : ""}` });
        }
        // WHY THIS LANDED ON THEM. routing.ts states the principle — an assignment engine nobody can
        // interrogate is one people stop trusting the first time it surprises them — and then this
        // path threw the reason away. It is recorded now, so the run can answer where its owner came
        // from without anybody having to read the database to find out.
        if (picked?.why) await log("step.assigned", nodeId, `${node.label ?? nodeId} → ${picked.name} (${picked.why})`);
        const assignee = c.assignee || picked?.name || ownerFallback;
        const assigneeId = c.assignee
          ? (await resolveStaffByName(c.assignee))?.id ?? null
          : picked?.id ?? (ownerFallback ? (await resolveStaffByName(ownerFallback))?.id ?? null : null);
        await prisma.workflowTask.create({
          data: {
            instanceId: inst.id, nodeId, nodeType: node.type,
            title: c.title || node.label || (node.type === "approval" ? "Approval" : "Task"),
            assignee,
            assigneeId,
            assigneeRole: role,
            status: "active",
            // Same story as `assignee` directly above: the dialog collects a priority, passes it in
            // as a run variable, and this ignored it — so a task raised as High carried a Medium
            // step, and the two disagreed on the same screen.
            //
            // A node's own priority wins ONLY when it says something. 37 of the 45 configured steps
            // in this system are set to "medium", which is what the builder writes when nobody chose
            // — treating that as an author's decision would let a default silently outrank the
            // person raising the work. Anything else (high/critical/low) was set on purpose and keeps.
            priority: (c.priority && c.priority !== "medium" ? c.priority : null)
              || (typeof vars.priority === "string" && vars.priority.trim() ? vars.priority.trim().toLowerCase() : null)
              || c.priority || "medium",
            // AN SLA THAT IS ONLY STORED IS NOT AN SLA.
            //
            // Thirteen steps declare slaHours from 24 to 240, and every task ever created had
            // dueDate null — so nothing was ever due, nothing breached, nothing escalated, and none
            // of this work could appear in the SLA Monitor. The number was configuration nobody
            // consumed. A due date is derived from it here unless the template names one outright,
            // which is what every other consumer already reads.
            //
            // Calendar hours, deliberately, and worth being explicit about: the Saudi weekend is
            // Friday–Saturday and public holidays move. Anything cleverer than elapsed time needs a
            // working-calendar the product does not have yet, and a wrong calendar is worse than an
            // honest stopwatch.
            dueDate: c.dueDate
              || (typeof c.slaHours === "number" && c.slaHours > 0
                    ? new Date(Date.now() + c.slaHours * 3600_000).toISOString()
                    : null),
            slaHours: typeof c.slaHours === "number" ? c.slaHours : null,
            // EFFORT, WHICH IS NOT THE SLA. `slaHours` above is how long the CLIENT waits, and most
            // of that is spent waiting on an authority. This is how long somebody HERE is working.
            // A licence renewal is routinely five working days of turnaround and forty minutes of
            // effort, and costing it at five days is how a firm concludes every client loses money.
            //
            // Snapshotted for the same reason as everything else on this row: re-costing finished
            // work because the template was edited afterwards would rewrite history.
            effortMinutes: typeof c.effortMinutes === "number" && c.effortMinutes > 0 ? c.effortMinutes : null,
            // ON TRACK FROM THE MOMENT IT EXISTS.
            //
            // slaState was only ever written by the hourly escalator, so a task carried null until the
            // next tick — up to an hour of a live step with no state at all, and a step that opened
            // and closed inside that hour never had one. Twenty of a hundred and nine SLA-bound tasks
            // here have a state, and the other eighty-nine are not a bug in the escalator: they are
            // steps it never saw while they were open.
            slaState: typeof c.slaHours === "number" && c.slaHours > 0 ? "on_track" : null,
            // Snapshotted, not read live from the template — a step someone is mid-way through must
            // keep the brief it was given.
            // {curly} names a run variable, so a step raised because something failed can say what
            // failed. Without it the officer reads "update the insurance" and still has to go and
            // find out which document and by how much.
            instructions: (typeof c.instructions === "string" && c.instructions.trim())
              ? c.instructions.trim().replace(/\{([a-zA-Z_][\w.]*)\}/g, (m0: string, k0: string) => {
                  const v0 = vars[k0];
                  return v0 === undefined || v0 === null || String(v0) === "" ? m0 : String(v0);
                })
              : null,
            // The authority this step is done at, snapshotted for the same reason. This is what the
            // Government Centers queue groups by, so a step that names one appears in that portal's
            // list of work the moment it becomes active.
            govCenter: (typeof c.govCenter === "string" && c.govCenter.trim()) ? c.govCenter.trim() : null,
            // Snapshotted like everything else on the step. "The run's own document" resolves now, so
            // the rule cannot drift if the run's variables change later.
            verifyRule: String(c.verifyDocType ?? "").trim()
              ? { docType: (c.verifyDocType === "_run" ? String(vars.docType ?? "").trim() : String(c.verifyDocType).trim()), minMonths: Math.max(0, Number(c.verifyMinMonths) || 0) }
              : undefined,
            checklist: items.length ? items : undefined,
            // Pre-ticked with whatever the client already uploaded against this request. `requestId`
            // is put on the run by acceptServiceRequest, so this only fires for work that began as a
            // client request — a renewal started by the scheduler has nothing to inherit.
            checklistState: await preTickFromRequest(vars.requestId, items),
            requireVerification: !!c.requireVerification,
            captures: await resolveCaptures(c, vars),
            /**
             * A TABLE THAT OPENS WITH WHAT THE CLIENT ALREADY HAS.
             *
             * The credentials step asks for every portal account created during the setup — and
             * MISA was created three steps earlier, by the step that applied for the licence.
             * Asking for it again invites a second row for one account, or a password typed from
             * memory that does not match the one in the vault.
             *
             * So the table opens with the logins the client already holds: portal, username and
             * expiry, and NO PASSWORD — a password is never sent back out of the vault to a form.
             * A row left with an empty password is skipped on completion, so what is already
             * saved stays exactly as it is unless somebody deliberately types a new one.
             */
            draftAnswers: await (async () => {
              const seedVar = String((c as any).seedCredentials ?? "").trim();
              if (!seedVar || !inst.companyId) return undefined;
              try {
                const held = await prisma.siteCredential.findMany({
                  where: { companyId: inst.companyId },
                  select: { label: true, username: true, nafathId: true, expiryDate: true },
                  orderBy: { label: "asc" },
                });
                if (!held.length) return undefined;
                return { [seedVar]: held.map(h => ({ portal: h.label, username: h.username || h.nafathId || "", password: "", expiry: h.expiryDate || "" })) } as any;
              } catch { return undefined; }
            })(),
            createdAt: nowISO(),
            // The clocks the law is running on this step, alongside the one this office set itself.
            // Computed from what the run knows NOW; a step whose starting date has not been captured
            // yet simply carries none, and picks them up when the date arrives — see refreshStatutory.
            ...(await statutoryFields(c, vars)),
          },
        });
        await log(node.type === "approval" ? "approval.requested" : "task.created", nodeId, node.label);
        {
          const clocks = await resolveClocks(c, vars);
          for (const k of clocks) {
            await log("statutory.due", nodeId, `${k.label} — due ${k.due}, counted from ${k.fromDate}${k.basis ? ` (${k.basis})` : ""}`);
          }
        }
        // wait — do not advance
        break;
      }

      case "end": {
        // AN ABANDONED HIRE LEAVES LIVE GOVERNMENT RECORDS BEHIND IT.
        //
        // When a run stops because the government refused, the documents issued EARLIER in that run
        // are still on file: an Iqama refusal leaves a work visa, a health insurance policy, an
        // authenticated contract and a work permit, all valid, all belonging to somebody who was
        // never onboarded. Nothing here is inert — every one of them sits in compliance and expiry
        // monitoring, counts toward the client's document totals, and is chased by the renewal engine
        // year after year. The deeper the failure, the more orphans it leaves.
        //
        // The refusal step already asks the officer to tick that the documents were withdrawn, and
        // that tick is the right place for the GOVERNMENT-side cancellation — which is work only a
        // person can do at a ministry. It is the wrong place for this system's own records: a tick
        // is a statement about the world, not a change to the database, and the two had quietly been
        // treated as the same thing.
        //
        // Voided rather than deleted, which is the same reasoning as superseding: what was issued
        // did exist, and the client may be asked to account for it. It leaves the live reports and
        // stays readable, with the reason on the record.
        if (node.config?.voidIssued) {
          const orphans = await prisma.document.findMany({
            where: { issuedByRunId: inst.id, supersededAt: null },
            select: { id: true, docType: true, docNumber: true, history: true },
          });
          if (orphans.length) {
            const at = nowISO();
            const why = String(node.config?.voidReason || `Withdrawn — ${node.label ?? "the onboarding"} did not complete`);
            for (const d of orphans) {
              const hist = Array.isArray(d.history) ? (d.history as any[]) : [];
              hist.unshift({ at, by: "workflow", kind: "voided", note: why });
              await prisma.document.update({ where: { id: d.id }, data: { supersededAt: at, history: hist } });
            }
            await log("documents.voided", nodeId, `${orphans.length} document(s) issued by this run withdrawn: ${orphans.map(d => `${d.docType}${d.docNumber ? ` ${d.docNumber}` : ""}`).join(", ")}`);
            logActivity({ type: "compliance", message: `${orphans.length} document(s) withdrawn — ${node.label ?? "the onboarding"} did not complete${inst.clientName ? ` (${inst.clientName})` : ""}` });
          }
        }
        // End nodes can declare an outcome: config.result = "approved" | "rejected" | "completed".
        await finalizeInstance(inst, String(node.config?.result || "completed").toLowerCase(), nodeId, node.label);
        break;
      }

      default:
        // Carried into the run's visible timeline, not just this table. A step the engine does not
        // recognise is dropped and the run still reports success — which is how an unbilled renewal
        // looked exactly like a billed one. The label is included because "unknown type charge_fee"
        // means nothing to the person reading it; "Raise invoice" does.
        await log("node.skipped", nodeId, `${node.label || "Step"} — the engine does not recognise "${node.type}", so it was skipped`);
        queue.push(...nextTargets(g, nodeId));
    }
  }

  inst.variables = vars;
  await prisma.workflowInstance.update({ where: { id: inst.id }, data: { variables: vars } });
}

// Find the entry node: an explicit start node, else any node with no incoming edge.
// Both spellings count as explicit — see the `trigger` case above. Without this the fallback was
// doing the work, and the fallback only holds while nothing points at the start node.
function entryNodes(g: Graph): string[] {
  const start = g.nodes.filter(n => n.type === "start" || n.type === "trigger");
  if (start.length) return start.map(n => n.id);
  return g.nodes.filter(n => inDegree(g, n.id) === 0).map(n => n.id);
}

/**
 * What running this template would produce, without producing it.
 *
 * Lives here, beside the engine, and walks with the engine's own `entryNodes`/`nextTargets` rather
 * than a second copy of the traversal — a preview that disagrees with what actually happens is worse
 * than no preview. `steps` counts the nodes that wait for a person, which is the same filter the
 * acceptance path uses to tell the client how many steps to expect.
 *
 * `firstStep` is the first waiting step reachable from the entry, breadth-first. It is a description
 * of the graph, not a promise about branching: a decision could route elsewhere at runtime.
 */
export async function describeTemplate(templateId: string): Promise<{
  name: string; steps: number; firstStep: string | null; hasSteps: boolean;
} | null> {
  const tpl = await prisma.workflowTemplate.findUnique({ where: { id: templateId } }).catch(() => null);
  if (!tpl) return null;
  const g = asGraph(tpl.graph);
  const waits = (n: any) => n?.type === "task" || n?.type === "approval";

  let firstStep: string | null = null;
  const seen = new Set<string>();
  const queue = [...entryNodes(g)];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = getNode(g, id);
    if (!node) continue;
    if (waits(node)) { firstStep = node.label || node.type || "Step"; break; }
    queue.push(...nextTargets(g, id));
  }

  return { name: tpl.name, steps: g.nodes.filter(waits).length, firstStep, hasSteps: g.nodes.length > 0 };
}

/**
 * `engineVariables` is for bookkeeping the ENGINE sets about a run, not values a caller supplies.
 *
 * `callerVariables` strips every key beginning with an underscore, which is right for anything
 * arriving over HTTP — those names belong to the engine and a caller must not be able to forge them.
 * But the expiry job is the engine, and it was going through the same door: it set `_trigger:
 * "document_expiry"` on every renewal it started and the key was thrown away on the way in. Ninety-
 * five auto-renewals on the live system carry no `_trigger`, and the unbilled-work agent skips any
 * run without it — so a completed renewal has never once been proposed for invoicing.
 *
 * Trusted keys therefore go in separately, after sanitisation, and never from a request body.
 */
/**
 * IS THIS RENEWAL ALREADY UNDER WAY FOR THE SAME SUBJECT?
 *
 * The expiry job has always deduplicated, by stamping `Document.renewalRunId` and only ever looking
 * at documents where that is null. Every OTHER way a run can start — the New task dialog, a service
 * binding, accepting a client request — went straight to `startInstance`, which asked nothing. Two
 * Baladiya renewals for one client, raised half an hour apart, sat in the same officer's queue with
 * no way to tell from either one that the other existed. Nothing links them, so both get worked.
 *
 * SUBJECT, NOT CLIENT. One client has seventy-two Iqamas running at once and every one of them is
 * correct, so the comparison is the person the run is about:
 *
 *   employee named  → the same employee
 *   otherwise       → the same client, and the same CR where both runs name one
 *
 * A missing CR matches any CR deliberately: a hand-started run names none, so requiring an exact
 * match would let a manual run sit alongside the automatic one for the very same licence. Two
 * runs that each name a DIFFERENT branch are genuinely two renewals and are left alone.
 *
 * Only `running` counts. A finished renewal is history and must never block the next one.
 */
export async function openDuplicateRun(templateId: string, vars: Record<string, any>, companyId: string | null) {
  const empId = vars?.employeeId ? String(vars.employeeId) : null;
  const estId = vars?.establishmentId ? String(vars.establishmentId) : null;
  if (!empId && !companyId) return null; // nothing identifies a subject — nothing to compare
  const open = await prisma.workflowInstance.findMany({
    where: { templateId, status: "running", ...(empId ? {} : { companyId }) },
    select: { id: true, title: true, startedAt: true, variables: true },
  });
  return open.find(r => {
    const v: any = (r.variables && typeof r.variables === "object") ? r.variables : {};
    const e = v.employeeId ? String(v.employeeId) : null;
    if (empId || e) return e === empId;
    const est = v.establishmentId ? String(v.establishmentId) : null;
    return !est || !estId || est === estId;
  }) ?? null;
}

export async function startInstance(templateId: string, opts: { title?: string; companyId?: string | null; clientName?: string | null; variables?: any; engineVariables?: Record<string, any>; force?: boolean }) {
  const tpl = await prisma.workflowTemplate.findUnique({ where: { id: templateId } });
  if (!tpl) throw new Error("Template not found");
  // A retired template must not start new work. Hiding it from the lists is not enough: a service
  // binding, the nightly expiry job and the accept-a-request path all start runs by ID and would
  // happily keep using one long after it was uninstalled. Existing runs are left alone — retiring is
  // about stopping NEW work, not abandoning work already under way.
  if (tpl.retired) throw new Error(`"${tpl.name}" has been retired and cannot start new work`);
  const g = asGraph(tpl.graph);
  if (!g.nodes.length) throw new Error("This workflow has no steps yet");
  // Refused rather than merged: which of the two is the real one, and what happens to the answers
  // already given on the other, is a judgement nobody has made yet. `force` is how a caller says
  // the second one is deliberate — the console asks before sending it.
  if (!opts.force) {
    const dup = await openDuplicateRun(templateId, { ...(opts.variables ?? {}), ...(opts.engineVariables ?? {}) }, opts.companyId ?? null);
    if (dup) {
      const err: any = new Error(`"${tpl.name}" is already running for this subject — "${dup.title}", started ${String(dup.startedAt ?? "").slice(0, 10)}.`);
      err.duplicate = { id: dup.id, title: dup.title, startedAt: dup.startedAt };
      throw err;
    }
  }
  const inst = await prisma.workflowInstance.create({
    data: {
      templateId,
      title: opts.title || tpl.name,
      companyId: opts.companyId ?? null,
      clientName: opts.clientName ?? null,
      variables: { ...seedableVariables(g, callerVariables(opts.variables).vars), ...(opts.engineVariables ?? {}) },
      status: "running",
      startedAt: nowISO(),
    },
  });
  await prisma.workflowLog.create({ data: { instanceId: inst.id, action: "instance.started", detail: tpl.name, actor: "engine", at: nowISO() } });
  logActivity({ type: "task", message: `Workflow started: ${inst.title}${opts.clientName ? ` (${opts.clientName})` : ""}` });
  await runFrontier(inst, g, entryNodes(g));
  return prisma.workflowInstance.findUnique({ where: { id: inst.id }, include: { tasks: true, logs: true } });
}

/**
 * The document a step has to check, and whether it passes.
 *
 * Shared by the route the drawer reads and by completeTask, so what the officer is shown and what the
 * server enforces cannot disagree — a gate that only exists in the UI is not a gate.
 *
 * Reads the LIVE document (most life left first), so a superseded row cannot satisfy a requirement.
 */
export async function evalVerifyRule(task: { verifyRule?: any; instanceId: string }): Promise<null | {
  docType: string; minMonths: number; ok: boolean; why: string;
  document: null | { id: string; docNumber: string | null; expiryDate: string | null; daysLeft: number; person: string; filePath: string | null };
}> {
  const rule: any = task.verifyRule;
  const docType = String(rule?.docType ?? "").trim();
  if (!docType) return null;
  const minMonths = Math.max(0, Number(rule?.minMonths) || 0);
  const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId } });
  const vars: any = (inst?.variables && typeof inst.variables === "object") ? inst.variables : {};
  const employeeId = vars.employeeId ? String(vars.employeeId) : null;
  const person = String(vars.person ?? vars.applicant ?? "").trim();
  const dt = await prisma.documentType.findFirst({ where: { name: docType } });
  const byCompany = dt?.subjectKind === "company";
  // Matched on the EMPLOYEE where the run knows one. A gate that resolves by name would show the
  // officer someone else's passport and let them pass a check on it — which is worse than no gate,
  // because it produces a record of a verification that never happened.
  const doc = await prisma.document.findFirst({
    where: {
      docType, companyId: inst?.companyId ?? undefined, supersededAt: null,
      ...(byCompany ? {} : (employeeId ? { employeeId } : (person ? { person } : {}))),
    },
    orderBy: [{ expiryDate: "desc" }],
  });
  // Linked run, nothing linked to it, but the name matches something. Report it as unlinked rather
  // than reaching for the name — this is the case where two same-name people diverge.
  if (!doc && !byCompany && employeeId && person) {
    const loose = await prisma.document.findFirst({ where: { docType, companyId: inst?.companyId ?? undefined, supersededAt: null, person }, orderBy: [{ expiryDate: "desc" }] });
    if (loose) return { docType, minMonths, ok: false, document: null,
      why: `A ${docType} is on file under the name "${person}" but is not linked to this employee record. Link it on the document before this step can be completed.` };
  }
  const shape = (d: typeof doc) => d ? {
    id: d.id, docNumber: d.docNumber ?? null, expiryDate: d.expiryDate ?? null, person: d.person,
    daysLeft: d.expiryDate && !isNaN(new Date(d.expiryDate).getTime()) ? Math.ceil((new Date(d.expiryDate).getTime() - Date.now()) / 86400000) : 0,
    filePath: (() => { const cd: any = d.customData ?? {}; const f = cd.filePath || cd.file; return typeof f === "string" && f.startsWith("/") ? f : null; })(),
  } : null;

  if (!doc) return { docType, minMonths, ok: false, why: `No ${docType} is on file for this ${byCompany ? "client" : "person"}.`, document: null };
  const t = doc.expiryDate ? new Date(doc.expiryDate).getTime() : NaN;
  if (isNaN(t)) return { docType, minMonths, ok: false, why: `The ${docType} on file has no expiry date recorded.`, document: shape(doc) };
  const limit = new Date(); limit.setMonth(limit.getMonth() + minMonths);
  const days = Math.ceil((t - Date.now()) / 86400000);
  if (t < limit.getTime()) {
    return { docType, minMonths, ok: false, document: shape(doc),
      why: days < 0
        ? `The ${docType} expired ${Math.abs(days)} days ago; this step needs at least ${minMonths} month${minMonths === 1 ? "" : "s"} left.`
        : `The ${docType} has ${days} days left; this step needs at least ${minMonths} month${minMonths === 1 ? "" : "s"}.` };
  }
  return { docType, minMonths, ok: true, why: `${docType} has ${days} days left.`, document: shape(doc) };
}

/**
 * Retire documents that a newer one has replaced.
 *
 * Kept rather than deleted — the old number and expiry are the only record of what the person held
 * before, and a compliance system that forgets that has no audit trail. Every reader filters on
 * `supersededAt: null`, so exactly one document of a type is authoritative for a subject.
 */
async function supersede(rows: { id: string; docNumber?: string | null; expiryDate?: string | null }[], byId: string, docType: string, person: string, instanceId?: string, nodeId?: string | null) {
  for (const r of rows) {
    if (r.id === byId) continue;
    await prisma.document.update({ where: { id: r.id }, data: { supersededAt: nowISO(), supersededById: byId } });
    if (instanceId) {
      await prisma.workflowLog.create({ data: { instanceId, nodeId: nodeId ?? null, action: "document.superseded",
        detail: `${docType} for ${person}: ${r.docNumber ?? "no number"} (exp ${r.expiryDate ?? "none"}) replaced`, actor: "engine", at: nowISO() } }).catch(() => {});
    }
    logActivity({ type: "compliance", message: `${docType} for ${person}: an older record (${r.docNumber ?? "no number"}) was superseded` });
  }
}

/**
 * Variables a CALLER is allowed to set.
 *
 * The engine keeps its own bookkeeping in the very same bag the request body is merged into:
 * `_joins` counts arrivals at a parallel join, `_delays` holds wake times, `_result` carries the
 * outcome. Merging a body straight in therefore handed the caller the engine's controls.
 *
 * Demonstrated, not theorised: completing ONE branch of the four-way split with
 * `{"variables":{"_joins":{"join":3}}}` fired the join immediately, and the run reached Joining
 * Confirmation while payroll, assets and health insurance were still open — an employee joined with
 * no salary account, no GOSI number and no insurance policy, and nothing in the run looked wrong.
 *
 * Any key beginning with an underscore is dropped and reported. This is a prefix rule rather than a
 * list of names so a control variable added later is protected the day it is written.
 */
/**
 * Cross-field rules on a step, checked when it is completed.
 *
 * Every validation the engine had looked at one field at a time — is it present, is it a date, is it
 * one of the listed options. Nothing could express a relationship BETWEEN two answers, and that is
 * where the impossible records came from: a profile saying nationality "Saudi" and hiring type
 * "expat new hire" was accepted, and the run went on to issue that Saudi citizen a Work Visa, an
 * Iqama and a Work Permit — three documents that cannot exist for a Saudi national.
 *
 * Declarative and stored on the node, so a market's rules stay configuration rather than becoming
 * code somebody has to deploy. Each rule reads: WHEN this is true, THEN that must be true.
 *
 *   { when: { var, op, value }, then: { var, op, value }, message }
 *
 * ops: eq · ne · in (comma-separated) · notIn · matches (case-insensitive regex) · present
 * A rule whose `when` does not match is simply not applied — it is a condition, not a filter.
 */
type FieldTest = { var?: string; op?: string; value?: any };
function testField(t: FieldTest | undefined, vars: Record<string, any>): boolean {
  if (!t || !t.var) return true;
  const raw = vars[t.var];
  const v = raw === undefined || raw === null ? "" : String(raw).trim();
  const want = t.value === undefined || t.value === null ? "" : String(t.value).trim();
  const list = () => want.split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  switch (String(t.op ?? "eq")) {
    case "eq":      return v.toLowerCase() === want.toLowerCase();
    case "ne":      return v.toLowerCase() !== want.toLowerCase();
    case "in":      return list().includes(v.toLowerCase());
    case "notIn":   return !list().includes(v.toLowerCase());
    case "present": return v !== "";
    case "matches": { try { return new RegExp(want, "i").test(v); } catch { return false; } }
    default:        return true;
  }
}

/**
 * Every rule on this node that the answers break, in the words the rule author wrote — AND the
 * fields each one is about.
 *
 * A cross-field rule is, by definition, about two answers that are each fine alone. Returning only
 * the sentence leaves the person to work out which two boxes it means, from a message that may name
 * neither in the words on their screen. The variables come straight off the rule, so the form can
 * mark exactly the fields in question.
 */
export type BrokenRule = { message: string; vars: string[] };
export function brokenRules(config: any, vars: Record<string, any>): BrokenRule[] {
  const rules: any[] = Array.isArray(config?.rules) ? config.rules : [];
  const out: BrokenRule[] = [];
  for (const r of rules) {
    if (!r || !r.then?.var) continue;
    if (!testField(r.when, vars)) continue;      // the rule does not apply to this answer
    if (testField(r.then, vars)) continue;       // it applies and it holds
    out.push({
      message: String(r.message || `${r.then.var} is not valid for ${r.when?.var ?? "this combination"}`),
      vars: [String(r.then.var), ...(r.when?.var ? [String(r.when.var)] : [])],
    });
  }
  return out;
}

/**
 * Which rules actually govern these steps, and what they say about these answers.
 *
 * A step taking its fields from a set takes the rules over those fields from the same set — the set
 * REPLACES the step's own rules rather than adding to them, which is the same contract resolveChecklist
 * and resolveCaptures follow. Additive was the obvious first move and it is wrong: a rule deleted on
 * the Field Sets screen would go on being enforced from the step's copy, so the screen would appear to
 * work and the rule would not actually be gone. The step's rules remain as the fallback for an
 * installation where the set did not come across, which is why they are not deleted from the graph.
 *
 * A set that has been deleted contributes nothing and the step's own rules apply: losing a set must
 * not make a step uncompletable, and it must not silently drop the validation either.
 */
async function effectiveRules(nodes: any[], vars: Record<string, any>): Promise<BrokenRule[]> {
  const ids = [...new Set(nodes.map(n => String(n?.config?.captureRuleId ?? "")).filter(Boolean))];
  let bySet = new Map<string, any[]>();
  if (ids.length) {
    try {
      const sets = await prisma.fieldSet.findMany({ where: { id: { in: ids } } });
      bySet = new Map(sets.map(st => [st.id, Array.isArray((st as any).rules) ? (st as any).rules : []]));
    } catch { /* fall back to what the steps carry */ }
  }
  return nodes.flatMap((n: any) => {
    const fromSet = bySet.get(String(n?.config?.captureRuleId ?? ""));
    return brokenRules(fromSet && fromSet.length ? { rules: fromSet } : n?.config, vars);
  });
}

/**
 * Variables a run may be STARTED with.
 *
 * Creation used to store whatever it was handed:
 * `{"variables":{"hiringType":"saudi_national","documentsVerified":"pass"}}` was accepted verbatim,
 * so a run could be seeded past its own decisions before any human saw it — documents pre-verified,
 * hiring type chosen, nothing to answer.
 *
 * The rule is not "no decision variables". Plenty of runs are started legitimately with context a
 * decision later reads — a renewal knows its document type before it begins, and nothing in the run
 * will ever produce that. What must not be seeded is an answer the run exists to COLLECT: a variable
 * that some step in this very graph captures. If a step asks for it, a caller must not pre-empt it.
 */
export function seedableVariables(g: { nodes?: any[] }, vars: Record<string, any>): Record<string, any> {
  const captured = new Set<string>();
  for (const n of (g?.nodes ?? []))
    for (const c of (n?.config?.captures ?? [])) if (c?.var) captured.add(String(c.var));
  const decided = new Set<string>();
  for (const n of (g?.nodes ?? []))
    for (const b of (n?.config?.branches ?? [])) if (b?.var) decided.add(String(b.var));

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (captured.has(k) && decided.has(k)) continue;   // the run produces this and routes on it
    out[k] = v;
  }
  return out;
}

export function callerVariables(raw: unknown): { vars: Record<string, any>; rejected: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { vars: {}, rejected: [] };
  const vars: Record<string, any> = {};
  const rejected: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, any>)) {
    if (k.startsWith("_")) { rejected.push(k); continue; }
    vars[k] = v;
  }
  return { vars, rejected };
}

/** Is this instance parked on a `delay` node? Its waits live in variables._delays as { nodeId: ISO }. */
function hasPendingDelay(inst: any): boolean {
  const d = (inst?.variables as any)?._delays;
  return !!d && typeof d === "object" && Object.keys(d).length > 0;
}

/**
 * Resume every run whose delay has come due. Called by the hourly tick.
 *
 * Idempotent: the wait is DELETED from the instance before the frontier advances, so a tick that
 * overlaps the previous one cannot advance the same pause twice. A run whose template has since lost
 * the node is released rather than left parked for good.
 */
export async function resumeDueDelays(): Promise<{ waiting: number; resumed: number; details: string[] }> {
  const out = { waiting: 0, resumed: 0, details: [] as string[] };
  const running = await prisma.workflowInstance.findMany({ where: { status: "running" } });
  const now = Date.now();
  for (const inst of running) {
    const vars: any = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
    const delays: Record<string, string> = vars._delays || {};
    const nodeIds = Object.keys(delays);
    if (!nodeIds.length) continue;
    const due = nodeIds.filter(id => { const t = new Date(delays[id]).getTime(); return !isNaN(t) && t <= now; });
    out.waiting += nodeIds.length - due.length;
    if (!due.length) continue;

    const tpl = await prisma.workflowTemplate.findUnique({ where: { id: inst.templateId } });
    const g = asGraph(tpl?.graph);
    for (const nodeId of due) {
      delete delays[nodeId];
      vars._delays = delays;
      // WHEN THIS WAIT LAST SPOKE. A wait that ends here has fired just as surely as one that fell
      // straight through, and `minHours` above reads this to decide whether a repeat is too soon.
      // Without it, the first prompt after a normal wake would never be counted and a short
      // extension could still bounce the same step back immediately.
      vars._woke = { ...(vars._woke ?? {}), [nodeId]: nowISO() };
      // Cleared FIRST, so a failure below cannot leave a wait that fires again every hour.
      await prisma.workflowInstance.update({ where: { id: inst.id }, data: { variables: vars } });
      await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId, action: "delay.resumed", detail: "the wait is over", actor: "engine", at: nowISO() } });
      const targets = nextTargets(g, nodeId);
      if (!targets.length) {
        out.details.push(`${inst.title}: waited at ${nodeId} and had nowhere to go — closing`);
        await finalizeInstance({ ...inst, variables: vars }, String(vars._result || "completed").toLowerCase(), nodeId, "After delay");
        out.resumed++;
        continue;
      }
      await runFrontier({ ...inst, variables: vars }, g, targets);
      out.resumed++;
      out.details.push(`${inst.title}: resumed after delay`);
    }
    // Same zombie guard as completeTask: a resumed run that produced no work and no end node must not
    // be left running with nothing open.
    const fresh = await prisma.workflowInstance.findUnique({ where: { id: inst.id } });
    if (fresh && fresh.status === "running" && !hasPendingDelay(fresh)) {
      const open = await prisma.workflowTask.count({ where: { instanceId: inst.id, status: "active" } });
      if (open === 0) await finalizeInstance(fresh, String((fresh.variables as any)?._result || "completed").toLowerCase(), null, "Auto-close after delay");
    }
  }
  return out;
}

/**
 * Fill any rows capture that says `seedFrom` from a rows answer the run already holds.
 *
 * Mutates `vars` and reports what it did, so the caller can write the run and log it. Pulled out
 * of the task-creation path because creation is not the only moment it matters: a task that was
 * ALREADY OPEN when the template learned to carry the names has nothing to show, and re-pointing
 * it brings the questions forward without the answers.
 *
 * Only while the table is still empty, wherever it is called from: once the officer has touched
 * it, their work is the record.
 */
export function seedRows(captures: any, vars: Record<string, any>): { label: string; from: string; rows: number }[] {
  const out: { label: string; from: string; rows: number }[] = [];
  for (const cap of (Array.isArray(captures) ? captures : [])) {
    const from = cap?.seedFrom;
    if (!from?.var || !cap?.var) continue;
    const already = vars[cap.var];
    if (Array.isArray(already) && already.length) continue;
    const src = vars[from.var];
    if (!Array.isArray(src) || !src.length) continue;
    const col = String(from.column ?? "name"), into = String(from.into ?? col);
    const rows = src
      .map((r: any) => String((r && typeof r === "object" ? r[col] : r) ?? "").trim())
      .filter(Boolean)
      .map((name: string) => ({ [into]: name }));
    if (!rows.length) continue;
    vars[cap.var] = rows;
    out.push({ label: String(cap.label ?? cap.var), from: String(from.var), rows: rows.length });
  }
  return out;
}

export async function completeTask(taskId: string, opts: { actor?: string; actorId?: string; outcome?: string; checklist?: any; variables?: any }) {
  // Sanitised ONCE, here, and `opts` rebound to the clean object — a dozen places downstream read
  // `opts.variables`, and filtering at each of them is a rule that holds only until somebody adds
  // the thirteenth.
  {
    const clean = callerVariables(opts.variables);
    if (clean.rejected.length) {
      console.warn(`[workflow] refused caller-set internal variable(s) on task ${taskId}: ${clean.rejected.join(", ")}`);
    }
    opts = { ...opts, variables: clean.vars, __rejected: clean.rejected } as any;
  }
  const task = await prisma.workflowTask.findUnique({ where: { id: taskId } });
  if (!task) throw new Error("Task not found");
  if (task.status !== "active") throw new Error("This task is already completed");
  const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId } });
  if (!inst) throw new Error("Instance not found");
  const tpl = await prisma.workflowTemplate.findUnique({ where: { id: inst.templateId } });
  const g = asGraph(tpl?.graph);

  // The document gate, enforced HERE and not only in the drawer. A check that lives in the UI is a
  // suggestion: anything calling the API directly walks straight past it. No override — a control any
  // officer can wave through is not a control, which is the same stance the renewal prerequisite takes.
  {
    const v = await evalVerifyRule(task);
    if (v && !v.ok) throw new Error(v.why);
  }

  // THE PERSON WHO DOES THE WORK NEVER APPROVES THEIR OWN GATE.
  //
  // mayActOnTask already guards WHO may touch a step — the right role, the right team, and a lead
  // may cover their own discipline. What it cannot see is that the person reaching for Approve is
  // the same one who completed the steps that approval certifies, and that is the entire content of
  // the rule. Without this, every gate in a workflow is a signature rather than a control.
  //
  // No override, including for admins, and the refusal is deliberate: a run that stalls because the
  // only available approver did the work is the control working. Reassign the gate; do not wave it
  // through. (Same stance as the document gate above — a check any one officer can bypass is not a
  // check.) In a small team this WILL stall runs, which is the cost of the rule, not a defect.
  //
  // Identified by id where there is one, falling back to the display name only for rows written
  // before completedById existed. There is no exemption for scripts either: a probe that walks a
  // run containing a gate has to complete the work and the approval as two different actors, the
  // same as the people it is standing in for, and the refusal below says so plainly.
  if (task.nodeType === "approval") {
    const certifies = workCertifiedBy(g, task.nodeId);
    const who: any[] = [];
    if (opts.actorId) who.push({ completedById: opts.actorId });
    if (opts.actor) who.push({ completedById: null, completedBy: opts.actor });
    if (certifies.length && who.length) {
      const own = await prisma.workflowTask.findFirst({
        where: { instanceId: inst.id, nodeId: { in: certifies }, status: { not: "active" }, OR: who },
        select: { title: true },
      });
      if (own) throw new Error(`You completed "${own.title}", so this approval has to come from somebody else.`);
    }
  }

  // Reject nonsense dates at the boundary rather than letting them through.
  //
  // A step captured "not-a-date" and "31/13/2026" and completed without complaint. Downstream,
  // issue_document's statusOf() treats an unparseable date as `{ status: "valid" }`, so the run
  // wrote a document whose expiry printed as "?" — a compliance record with no usable expiry, which
  // is worse than no record. The value is checked here, once, where it enters the engine.
  {
    const node0 = getNode(g, task.nodeId);
    // Read the captures the TASK was created with, not the node's config. They are the same thing for
    // a statically configured step, but a step inheriting its fields from the document type has none
    // on the node — so validating against the node would skip every dynamic field, and a bad date
    // would sail through into issue_document exactly as it used to.
    const caps0: any[] = Array.isArray(task.captures)
      ? (task.captures as any[])
      : (Array.isArray((node0?.config as any)?.captures) ? (node0!.config as any).captures : []);
    // A STEP MAY ONLY ANSWER ITS OWN QUESTIONS.
    //
    // Completion merged whatever it was sent, so any task could write any variable. That is the root
    // of three separate bypasses, and the nationality rules did not close them: complete the profile
    // honestly as a Saudi national, then send `hiringType: "expat_new_hire"` from the NEXT step —
    // Eligibility, which declares no such field — and the run walks the expatriate path and issues
    // that Saudi citizen a Work Visa, an Iqama and a Work Permit. One extra call defeated the rules
    // entirely, because the rules only run where they are declared and the write happened elsewhere.
    //
    // Scoped to the node's own captures. `decisionNote` is the one engine-recognised extra: it is a
    // comment on the decision, not an answer to it.
    const declared = new Set<string>(caps0.map((c: any) => String(c?.var ?? "")).filter(Boolean));
    const ENGINE_KEYS = new Set(["decisionNote"]);
    const rawSupplied = (opts.variables && typeof opts.variables === "object") ? opts.variables as Record<string, any> : {};
    const supplied: Record<string, any> = {};
    const foreign: string[] = [];
    for (const [k, v] of Object.entries(rawSupplied)) {
      if (declared.has(k) || ENGINE_KEYS.has(k)) supplied[k] = v;
      else foreign.push(k);
    }
    /**
     * A LOCKED FIELD IS NOT THIS STEP S TO CHANGE.
     *
     * `readOnly` with `fromVar` means the answer was given earlier and is only SHOWN here — the
     * approved trade name, which MISA compares against the reservation. The form draws it as text
     * rather than a box, so a different value can only arrive from a stale screen or a crafted
     * request. The earlier answer wins. Not refused: it is not the officer s mistake, and quietly
     * taking the new one is how a run ends up disagreeing with itself.
     */
    /**
     * …AND WHERE THERE WAS NOTHING TO CARRY, WHAT THEY TYPED IS THE ANSWER ITSELF.
     *
     * A case that was running before the earlier step learned to ask reaches this one with nothing
     * to show, so the form asks instead of locking (an uneditable required box is a step nobody
     * can finish). What they type then has to land on the REAL variable — `parentCompanyName`, the
     * one every other step and every print reads — and not only on the local copy this step shows
     * it through. Otherwise the parent company has a name on one screen and none anywhere else.
     *
     * Only when the source is empty: this never overwrites an answer an earlier step gave, which
     * is the rule the block below enforces from the other direction.
     */
    const writeThrough: Record<string, any> = {};
    for (const cap of caps0) {
      if (!cap?.var || !cap.readOnly || !cap.fromVar) continue;
      // A path reaches INTO a table — and nothing writes back into one from here. The row is the
      // earlier step's answer; a later step quietly editing one cell of it is how two screens come
      // to disagree about who the holder is.
      if (String(cap.fromVar).includes(".")) continue;
      const held0 = (inst?.variables as any)?.[String(cap.fromVar)];
      const given = supplied[String(cap.var)];
      if ((held0 === undefined || held0 === null || String(held0).trim() === "")
          && given !== undefined && given !== null && String(given).trim() !== "") {
        writeThrough[String(cap.fromVar)] = given;
      }
    }
    for (const cap of caps0) {
      if (!cap?.var || !cap.readOnly || !cap.fromVar) continue;
      const held = readVarPath(inst?.variables as any, String(cap.fromVar));
      if (held !== undefined && held !== null && String(held).trim() !== "") supplied[String(cap.var)] = held;
    }
    if (foreign.length) {
      // REFUSED OUT LOUD, not dropped quietly.
      //
      // Silently discarding them was safe and unhelpful: an integrator who mis-spells a variable
      // gets a 200 and a value that never appears, and the only way to find out is to notice the
      // absence later. The scoping is the security fix; saying so is what makes it usable.
      console.warn(`[workflow] "${task.title}" tried to write variables it does not declare: ${foreign.join(", ")}`);
      await prisma.workflowLog.create({ data: {
        instanceId: task.instanceId, action: "task.foreign_variables", nodeId: task.nodeId,
        detail: `${task.title}: ignored ${foreign.join(", ")} — this step does not collect them`,
        actor: "engine", at: nowISO(),
      } }).catch(() => {});
    }
    // A MONEY CAPTURE MUST ANSWER THE RULE THAT GUARDS IT.
    //
    // These fees were once two fields — `jawazatAmount` plus a `jawazatPaid` dropdown — and were
    // replaced by a single money capture that carries the paid flag inside itself. The RULES were
    // left pointing at the old name, and a money answer collapses to just its amount on the run
    // (the flag becomes a Disbursement), so `jawazatPaid` stopped being written at all: the rule
    // could never hold and "Payment for Jawazat" refused to complete no matter what was filled in,
    // with a message about an unpaid fee that was in fact marked paid. Four rules across three
    // steps — the work permit fee, the Jawazat fee, the late charge and the violation — were
    // stranded that way, and only the older snapshots that still carry the dropdown could finish.
    //
    // The pairing is the convention that replacement followed, not a guess: a money field named
    // <thing>Amount is the answer to <thing>Paid. A step still declaring the old dropdown keeps the
    // person's own answer, so those open snapshots are untouched.
    for (const cap of caps0) {
      if (!cap?.var || String(cap.type) !== MONEY) continue;
      const pair = /^(.*)Amount$/.exec(String(cap.var));
      if (!pair) continue;
      const name = `${pair[1]}Paid`;
      if (name in supplied) continue;
      const money = parseMoney(supplied[String(cap.var)]);
      if (money) supplied[name] = money.paid === false ? "unpaid" : "paid";
    }
    for (const [k, v] of Object.entries(writeThrough)) {
      if (!(k in supplied)) supplied[k] = v;
    }
    opts = { ...opts, variables: supplied } as any;
    if (foreign.length) {
      const known = [...declared].sort();
      throw new Error(
        `This step does not collect ${foreign.map(f => `"${f}"`).join(", ")}. ` +
        (known.length ? `It collects: ${known.join(", ")}.` : "It collects nothing."));
    }
    // WHAT THE STEP ASKS FOR, IT MUST GET.
    //
    // Required CHECKLIST items were enforced; required capture FIELDS were not enforced at all.
    // Completing the profile step with an empty body returned 200 and the run advanced to
    // Eligibility with no name, no nationality and no hiring type — and every decision downstream
    // routes on those, while every document is stamped with `applicant`. A blank run is unroutable
    // and unauditable, and nothing said so.
    //
    // A capture counts as required unless it says otherwise: these are the fields a step exists to
    // collect, so opting out should be the deliberate act.
    /**
     * A FIELD THAT ONLY APPLIES SOMETIMES IS NOT REQUIRED WHEN IT DOES NOT APPLY.
     *
     * `showIf: { var, equals }` — a payment reference is asked for only once the fee is marked paid.
     * The form hides it; this must agree, or a step the officer can see no way to complete is
     * refused by the server for a field that was never on screen. Judged against THIS submission,
     * for the same reason the required check below is: the answer that decides it is being given now.
     *
     * Absent, a capture always applies, so every step that exists today is unaffected.
     */
    const appliesMap: Record<string, boolean> = {};
    {
      const eff: Record<string, string> = {};
      /**
       * A CONDITION MAY NAME AN ANSWER THE RUN HOLDS, not only a field on this step.
       *
       * `eff` was built from the step's own captures and nothing else, so `showIf: { var:
       * "setupKind" }` tested a key that was never in it: empty, every time, for every case. The
       * shell-company rows on Business Setup were conditioned exactly that way and had therefore
       * never appeared — not for the trading shape they were written for, not for any shape.
       *
       * The setup shape is not a question anybody is asked. It arrives from the quotation when the
       * case opens and decides what the steps ASK, which is the whole point of it. So the run's own
       * answers seed the map, and the step's captures override them in declaration order — a field
       * still counts only while it is itself shown.
       */
      for (const [k, v] of Object.entries((inst?.variables ?? {}) as Record<string, any>)) {
        if (!k.startsWith("_") && (v == null || typeof v !== "object")) eff[k] = String(v ?? "");
      }
      for (const cap of caps0) {
        if (!cap?.var) continue;
        const cond = cap.showIf;
        let vis = true;
        if (cond?.var) {
          /**
           * `equals` for one answer, `in` for several.
           *
           * A field can belong to two of three shapes — the parent company documents are asked
           * of a service and a trading setup and not of a plain one — and `equals` could only
           * say one. The alternative was a second variable meaning "not plain", which is the
           * same fact written twice and drifting from the first time something changes.
           */
          const got = String(eff[cond.var] ?? "");
          const list = cond.in == null ? null
            : (Array.isArray(cond.in) ? cond.in : String(cond.in).split(",")).map((x: any) => String(x).trim().toLowerCase()).filter(Boolean);
          const want = String(cond.equals ?? "");
          vis = list ? list.includes(got.toLowerCase()) : (want ? got === want : !!got);
        }
        appliesMap[String(cap.var)] = vis;
        eff[String(cap.var)] = vis ? String(supplied[cap.var] ?? "") : "";
      }
    }
    const applies = (cap: any) => (cap?.var ? appliesMap[String(cap.var)] !== false : true);
    const missing: string[] = [];
    for (const cap of caps0) {
      if (!cap || !cap.var) continue;
      if (cap.required === false || cap.optional === true) continue;
      if (!applies(cap)) continue;
      // CHECKED AGAINST THIS SUBMISSION, not against the run.
      //
      // Accepting an existing value was meant to spare a step re-entered after a loop from asking
      // twice. What it actually bought was this: a PRO officer completing Collect Documents could
      // send `employeeJoined: "yes"` as a spare key, and the HR officer's Joining Confirmation —
      // three steps and a parallel block later — could then be submitted empty and pass, because the
      // answer was already on the run. Nobody confirmed the employee joined. It worked in reverse
      // too, terminating a hire at Joining Cancelled with no one deciding it.
      //
      // A step re-entered after a loop asks again, which is the correct behaviour anyway: it is being
      // re-entered precisely because the answer needs revisiting.
      const raw = supplied[cap.var];
      if (!captureFilled(cap, raw)) missing.push(String(cap.label || cap.var));
    }
    /**
     * A TABLE'S CEILING, enforced where it counts. `maxRows` exists because some tables count
     * something the outside world limits — the Ministry takes five candidate names — so a sixth
     * row is a submission that will be rejected. The form stops it being typed; this stops it
     * arriving any other way, which is the half that actually holds.
     */
    for (const cap of caps0) {
      const max = Number(cap?.maxRows);
      if (!cap?.var || !(max > 0) || String(cap.type) !== "rows") continue;
      const rows = supplied[cap.var];
      if (Array.isArray(rows) && rows.length > max) {
        throw new Error(`${cap.label || cap.var}: at most ${max} can be entered — there are ${rows.length}`);
      }
    }
    // And the same for attachments: a field that means ONE document — a company registration
    // certificate — must not quietly accept three because they arrived through another route.
    for (const cap of caps0) {
      const max = Number(cap?.maxFiles);
      if (!cap?.var || !(max > 0) || String(cap.type) !== "files") continue;
      const files = supplied[cap.var];
      if (Array.isArray(files) && files.length > max) {
        throw new Error(`${cap.label || cap.var}: ${max} document${max === 1 ? "" : "s"} only — there are ${files.length}`);
      }
    }
    if (missing.length) {
      throw new Error(missing.length === 1
        ? `${missing[0]} is required to complete this step`
        : `These are required to complete this step: ${missing.join(", ")}`);
    }

    for (const cap of caps0) {
      if (!cap) continue;
      const raw = supplied[cap.var];
      if (raw === undefined || raw === null || String(raw).trim() === "") continue;

      if (String(cap.type) === "date") {
        const t0 = new Date(String(raw)).getTime();
        // Also rejects 31/13/2026, which Date parses as Invalid rather than rolling over.
        if (isNaN(t0)) throw new Error(`${cap.label || cap.var}: "${raw}" is not a valid date`);
      }

      // A select is a closed list, and it was not being treated as one: any string was accepted, so
      // a decision reading it fell through to `else`. A value outside the list is a typo or a
      // tampered request, and both should be refused where they enter rather than routed on.
      if (String(cap.type) === "select") {
        const allowed = allowedOptions(cap.options);
        if (allowed.length && !allowed.includes(String(raw).trim())) {
          throw new Error(`${cap.label || cap.var}: "${raw}" is not one of ${allowed.join(", ")}`);
        }
      }

      // A money answer is refused here for the same reason a bad date is: downstream it becomes a
      // Disbursement row and then an invoice line, and "two thousand" recorded as a payment is a
      // figure nobody can re-charge.
      if (String(cap.type) === MONEY) {
        const m = parseMoney(raw);
        if (!m || minorFromTyped(m.amount) === null) {
          throw new Error(`${cap.label || cap.var}: "${typeof raw === "object" ? (raw as any).amount : raw}" is not an amount`);
        }
        if (m.paidOn && isNaN(new Date(String(m.paidOn)).getTime())) {
          throw new Error(`${cap.label || cap.var}: "${m.paidOn}" is not a valid payment date`);
        }
      }
    }

    // Cross-field rules, against the run's variables WITH this step's answers applied — a rule about
    // nationality and hiring type has to see both, whichever step supplied each of them.
    /**
     * A TABLE OR A FILE LIST IS STILL A FIELD, not a place to put arbitrary JSON.
     *
     * Scoping writes to declared variables stopped a step answering another step's questions; it
     * says nothing about the SHAPE of its own answers. Without this, a `rows` capture accepts any
     * object per row — unknown keys, nested objects, a megabyte of them — and all of it lands in the
     * instance's variables, which every later step reads and the engine carries for the life of the
     * run. Trimmed to the columns the template declares, and to a file's path, name and note.
     */
    for (const cap of caps0) {
      if (!cap?.var) continue;
      const t = String(cap.type ?? "");
      const v = supplied[cap.var];
      if (t === ROWS && Array.isArray(v)) {
        const colDefs = (Array.isArray(cap.columns) ? cap.columns : []).filter((c: any) => c && c.var);
        supplied[cap.var] = v.slice(0, 50).map((r: any) => {
          const out: Record<string, any> = {};
          for (const col of colDefs) {
            const key = String(col.var);
            const raw = r && r[key];
            // A FILE COLUMN KEEPS ITS SHAPE. String({path,name}) is "[object Object]", so trimming
            // every cell the same way would turn an attached passport into that literal text and
            // lose the file — the exact class of bug the typed emptiness check above exists for.
            if (String(col.type) === "file") {
              out[key] = (raw && typeof raw === "object" && String(raw.path ?? "").trim())
                ? { path: String(raw.path).slice(0, 400), name: String(raw.name ?? "").slice(0, 200) }
                : "";
            } else {
              out[key] = String(raw ?? "").slice(0, 300);
            }
          }
          return out;
          // Rows the officer added and left blank are dropped rather than stored: "+ Add partner"
          // pressed twice is not two partners.
        }).filter(r => Object.values(r).some(x => (x && typeof x === "object")
          ? String((x as any).path ?? "").trim() !== ""
          : String(x ?? "").trim() !== ""));
      } else if (t === FILES && Array.isArray(v)) {
        supplied[cap.var] = v.slice(0, 25)
          .filter((f: any) => f && String(f.path ?? "").trim() !== "")
          .map((f: any) => ({
            path: String(f.path).slice(0, 400),
            name: String(f.name ?? "").slice(0, 200),
            note: String(f.note ?? "").slice(0, 300),
          }));
      }
    }
    const merged = { ...((inst.variables as any) ?? {}), ...supplied };
    // The completing node's rules, AND the rules of any node that owns one of the variables being
    // written. Scoping above means a variable can now only be written where it is declared, so this
    // is belt and braces — but the hold step also declares hiringType, and a rule that lives on the
    // profile has to hold there too.
    const written = new Set(Object.keys(supplied));
    const owners = (g.nodes ?? []).filter((n: any) =>
      n?.id === node0?.id ||
      (n?.config?.captures ?? []).some((c: any) => written.has(String(c?.var ?? ""))));
    const broken = await effectiveRules(owners, merged);
    if (broken.length) {
      // Deduplicated by MESSAGE — the same rule can be reached from two nodes that both own one of
      // the answers, and saying it twice is still one thing wrong.
      const seen = new Set<string>();
      const uniq = broken.filter(b => (seen.has(b.message) ? false : (seen.add(b.message), true)));
      const err: any = new Error(uniq.map(b => b.message).join(" · "));
      // The fields travel with it so the form can mark them, rather than the person re-reading a
      // sentence against a screenful of boxes.
      err.fields = [...new Set(uniq.flatMap(b => b.vars))];
      err.rules = uniq;
      throw err;
    }
  }

  // THE STEP CALLED "CREATE EMPLOYEE PROFILE" DID NOT CREATE ONE.
  //
  // It captured a name, a nationality and a profession onto the run and stopped there, so onboarding
  // produced no employee record at all. Every document the run issued was therefore linked by
  // free-text `person` and nothing else — 57 of 65 documents on this installation have employeeId
  // null, and not one of them has an employee of that name to link to. That was reported three times
  // as "documents are not linked to the employee record", and the linking was never the problem.
  //
  // Explicit on the node rather than inferred from having a name: creating a personnel record is not
  // something a workflow should do as a side effect of somebody filling in a form.
  const profileNode = getNode(g, task.nodeId);
  const answered: Record<string, any> = (opts.variables && typeof opts.variables === "object") ? opts.variables as any : {};
  if ((profileNode?.config as any)?.createsEmployee && inst.companyId) {
    // WHICH ANSWERS BECOME THE PERSON. These four variable names used to be written into this
    // function — applicant, nationality, profession, employmentType — which was fine while the only
    // way to change a field was to edit the builder script. Fields are editable now, on the step and
    // in a field set, so a rename here is a silent amputation: rename `profession` and the person
    // arrives with no job title; rename `applicant` and NO EMPLOYEE IS CREATED AT ALL, because the
    // name reads empty. The run would go on issuing documents against a string, which is precisely
    // how 57 of 65 documents on this installation ended up with nobody behind them.
    //
    // So the mapping is configuration, defaulting to the names it always used — every existing graph
    // keeps working untouched, and a renamed field is repointed here rather than quietly dropped.
    const empMap: any = (profileNode?.config as any)?.employeeFields ?? {};
    const pick = (key: string, fallback: string) => {
      const v = String(empMap[key] ?? fallback).trim();
      return v ? (answered[v] ?? (inst.variables as any)?.[v]) : undefined;
    };
    const name = String(pick("name", "applicant") ?? "").trim();
    if (name) {
      try {
        const val = (key: string, fallback: string) => {
          const raw = pick(key, fallback);
          return raw === undefined || raw === null || String(raw).trim() === "" ? null : String(raw);
        };
        // Match before creating: a run started for somebody the client already employs must attach to
        // them, not mint a second record and split their documents across the two.
        const existing = await prisma.employee.findFirst({ where: { companyId: inst.companyId, name } });
        const emp = existing ?? await prisma.employee.create({ data: {
          companyId: inst.companyId, name,
          nationality: val("nationality", "nationality"),
          role: val("role", "profession"),
          employmentType: val("employmentType", "employmentType"),
          status: "onboarding",
        } });
        // The id joins the run, so every document issued from here links to the person rather than
        // to a string that happens to spell their name.
        (opts as any).variables = { ...answered, employeeId: emp.id };
        await prisma.workflowLog.create({ data: {
          instanceId: inst.id, action: existing ? "employee.matched" : "employee.created", nodeId: task.nodeId,
          detail: `${emp.name}${existing ? " — already on file, linked to this run" : " — added to the client's people"}`,
          actor: "engine", at: nowISO(),
        } }).catch(() => {});
      } catch (e: any) {
        // Non-fatal: onboarding must not stop because a personnel record could not be written, but it
        // must not pretend it wrote one either.
        await prisma.workflowLog.create({ data: {
          instanceId: inst.id, action: "employee.failed", nodeId: task.nodeId,
          detail: `could not create the employee record: ${String(e?.message ?? e)}`, actor: "engine", at: nowISO(),
        } }).catch(() => {});
      }
    }
  }

  // Merge captured variables into the instance before routing.
  // IMPORTANT: never let a blank capture wipe an existing value (e.g. passportValid set at start
  // must survive completing a step whose empty capture field would otherwise overwrite it).
  const vars: Record<string, any> = (inst.variables && typeof inst.variables === "object") ? inst.variables as any : {};
  // A money capture's answer is an object; what the RUN carries is the amount inside it, so that
  // changing a step from `number` to `money` cannot break a decision that reads that variable.
  const moneyVars = new Set((Array.isArray(task.captures) ? task.captures as any[] : [])
    .filter(c => c && String(c.type) === MONEY && c.var).map(c => String(c.var)));
  if (opts.variables && typeof opts.variables === "object") {
    for (const [k, v] of Object.entries(opts.variables)) {
      if (moneyVars.has(k)) {
        const m = parseMoney(v);
        const text = m ? moneyAmountText(m) : "";
        if (text) vars[k] = text;
        continue;
      }
      if (v !== undefined && v !== null && String(v).trim() !== "") vars[k] = v;
    }
  }
  (inst as any).variables = vars;

  // File the payments this step recorded. After the merge, so the run already carries the amounts.
  if (moneyVars.size) {
    await recordDisbursements({
      captures: (task.captures as any[]) ?? [],
      supplied: (opts.variables ?? {}) as Record<string, any>,
      instanceId: inst.id, taskId: task.id,
      companyId: inst.companyId ?? null, clientName: inst.clientName ?? null,
      actor: opts.actor ?? null,
    });
  }

  /**
   * THE LOGINS THIS STEP CREATED, INTO THE CLIENT'S VAULT.
   *
   * A setup ends with a dozen government accounts, and they were typed into the credential screen
   * afterwards — by whoever remembered, from whatever they could still find. The step that creates
   * them is the only moment every one of them is in front of somebody, so that is where they are
   * recorded.
   *
   * ENCRYPTED THE SAME WAY the credential screen encrypts them, because this writes to the same
   * table the vault reads, and a row the vault cannot decrypt is worse than no row.
   *
   * NOT A SECOND COPY. A portal the client already has a login for is updated rather than added
   * again: two rows called "Qiwa" with different passwords is the thing a vault exists to prevent,
   * and the newer one is the one the officer just used.
   *
   * Never fatal: the step is done either way, and a credential that did not save says so in the
   * run log rather than refusing work that has actually happened.
   */
  try {
    const cfg9: any = getNode(g, task.nodeId)?.config ?? {};
    const credVar = String(cfg9.writesCredentials ?? "").trim();
    /**
     * ONE NAMED LOGIN, from a step that is not a table.
     *
     * The MISA step creates the MISA portal account while it is applying for the licence — one
     * account, asked for in plain fields beside the application details rather than in a table of
     * one row. `writesCredential` names which fields hold it, and it lands in the same vault the
     * table writes to, so the credentials step later opens with it already there.
     */
    const one9 = cfg9.writesCredential;
    const supplied9 = (opts.variables ?? {}) as Record<string, any>;
    const rows = credVar
      ? supplied9[credVar]
      : (one9 && one9.label
          ? [{
              portal: String(one9.label),
              username: String(supplied9[String(one9.nafathVar ?? "")] ?? "").trim() === "Yes"
                ? supplied9[String(one9.nafathIdVar ?? "")]
                : supplied9[String(one9.userVar ?? "")],
              password: supplied9[String(one9.passVar ?? "")],
              expiry: one9.expiryVar ? supplied9[String(one9.expiryVar)] : "",
            }]
          : null);
    if ((credVar || one9) && Array.isArray(rows) && inst.companyId) {
      const { encrypt } = await import("./auth.js");
      const { portalUrl, isNafath } = await import("./portals.js");
      let wrote = 0, updated = 0;
      for (const r of rows as any[]) {
        const label = String(r?.portal ?? "").trim();
        const secret = String(r?.password ?? "").trim();
        const who = String(r?.username ?? "").trim();
        // A row with no portal is an empty line somebody left behind; one with no password is a
        // note, not a credential, and the vault would show a login nobody can use.
        if (!label || !secret) continue;
        const nafath = isNafath(label);
        const data: any = {
          label, url: portalUrl(label), username: nafath ? null : (who || null),
          nafath, nafathId: nafath ? (who || null) : null,
          password: encrypt(secret),
          expiryDate: String(r?.expiry ?? "").trim() || null,
          notes: `Created during ${inst.title}`,
        };
        const existing = await prisma.siteCredential.findFirst({ where: { companyId: inst.companyId, label } });
        if (existing) { await prisma.siteCredential.update({ where: { id: existing.id }, data }); updated++; }
        else { await prisma.siteCredential.create({ data: { ...data, companyId: inst.companyId } }); wrote++; }
      }
      if (wrote || updated) {
        await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "credentials.saved",
          detail: `${wrote} added, ${updated} updated in the client's vault`, actor: opts.actor ?? "engine", at: nowISO() } }).catch(() => {});
      }
    }
  } catch (e: any) {
    await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "credentials.failed",
      detail: String(e?.message ?? e), actor: "engine", at: nowISO() } }).catch(() => {});
  }


  // Write what was captured onto the DOCUMENT this step is about.
  //
  // Run variables are flat, so they cannot hold two documents at once: a passport step and an Iqama
  // step would both write `newExpiry` and the second would silently overwrite the first. A workflow
  // that touches several documents therefore has to put each value on its own document row, which is
  // where the data belongs anyway — it shows up in Compliance the moment the step is completed,
  // instead of only if an Issue/renew node happens to run later in the flow.
  try {
    const node1 = getNode(g, task.nodeId);
    const caps1: any[] = Array.isArray(task.captures) ? (task.captures as any[]) : [];
    const docType1 = stepDocType(node1?.config, vars);
    const suppliedAny = caps1.some(c => {
      const v = (opts.variables ?? {})[c?.var];
      return v !== undefined && v !== null && String(v).trim() !== "";
    });
    if (docType1 && caps1.length && suppliedAny && inst.companyId) {
      const dt1 = await prisma.documentType.findFirst({ where: { name: docType1 } });
      const byCompany = (dt1?.subjectKind ?? "employee") === "company";
      const employeeId = byCompany ? null : (vars.employeeId ? String(vars.employeeId) : null);
      // Which of the client's CRs a company document belongs to. Null is the main CR.
      const establishmentId1 = byCompany && vars.establishmentId ? String(vars.establishmentId) : null;
      let person = byCompany ? (inst.clientName || "Company") : String(vars.applicant ?? vars.employee ?? "");
      if (!byCompany && !person && employeeId) {
        const emp = await prisma.employee.findUnique({ where: { id: employeeId } });
        if (emp) person = emp.name;
      }

      if (person) {
        // The LIVE document of this type for this subject, most life left first. A subject could hold
        // two of the same type, and this used to take whichever the database returned — so a renewal
        // could update the wrong passport and leave the real one untouched.
        const existing = await prisma.document.findFirst({
          where: { docType: docType1, companyId: inst.companyId, supersededAt: null, ...(employeeId ? { employeeId } : byCompany ? { employeeId: null, establishmentId: establishmentId1 } : { person }) },
          orderBy: [{ expiryDate: "desc" }],
        });
        // Anything else still live for the same subject and type is history the moment this step
        // records the current one. Kept, not deleted: the old number and expiry are the audit trail.
        //
        // SUPERSEDING REQUIRES A LINKED EMPLOYEE. Two people can share a name, and retiring a document
        // is destructive-ish — it takes a real record out of every list that matters. Matching on a
        // name would let one Mohammed Ali's renewal retire the other one's passport. With no
        // employeeId, nothing is superseded and the duplicate is reported instead of resolved by guess.
        const canSupersede = !!employeeId || dt1?.subjectKind === "company";
        const alsoLive = canSupersede
          ? await prisma.document.findMany({
              where: { docType: docType1, companyId: inst.companyId, supersededAt: null,
                ...(employeeId ? { employeeId } : { employeeId: null, establishmentId: establishmentId1 }), ...(existing ? { NOT: { id: existing.id } } : {}) },
            })
          : [];
        if (!canSupersede) {
          const others = await prisma.document.count({ where: { docType: docType1, companyId: inst.companyId, supersededAt: null, person, ...(existing ? { NOT: { id: existing.id } } : {}) } });
          if (others) {
            await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.supersede_skipped",
              detail: `${others} other live ${docType1} for the name "${person}" — this run has no linked employee, so nothing was retired on a name match`, actor: "engine", at: nowISO() } }).catch(() => {});
            logActivity({ type: "alert", message: `⚠ ${docType1} for "${person}": ${others} duplicate left in place — the run is not linked to an employee record, and a name is not enough to retire someone's document` });
          }
        }

        // Purposed fields land in the document's own columns; everything else is a custom field of
        // that type, keyed by field id the way customData already is.
        const val = (purpose: string) => {
          const cap = caps1.find(c => String(c?.purpose ?? "") === purpose);
          const raw = cap ? (opts.variables ?? {})[cap.var] : undefined;
          return raw === undefined || raw === null || String(raw).trim() === "" ? null : String(raw).trim();
        };
        const expiry = val("expiry"), number = val("number"), issue = val("issue");
        const custom: Record<string, any> = { ...((existing?.customData as any) ?? {}) };
        for (const cap of caps1) {
          if (String(cap?.purpose ?? "")) continue;
          const raw = (opts.variables ?? {})[cap.var];
          if (raw === undefined || raw === null) continue;
          /**
           * THE DOCUMENT ITSELF, not a note about it.
           *
           * A step could record a licence number and an expiry against the client s document and
           * leave the scan on the workflow step, where only somebody reading that run would ever
           * find it. The viewer reads a document s file from `customData.filePath`, so an
           * attachment captured here lands there and the licence opens from Compliance like any
           * other document. The first file wins: `filePath` holds one, and these fields are
           * capped at one.
           */
          if (Array.isArray(raw)) {
            const first = raw.find((f: any) => f && typeof f.path === "string" && f.path.startsWith("/"));
            if (first) {
              /**
               * THE FIRST FILE IS THE DOCUMENT; THE REST TRAVEL WITH IT.
               *
               * A document row holds one `filePath`, which is right — a Commercial Registration
               * IS one certificate. But the same step collects the Arabic copy of it, and a
               * client asked for their CR wants whichever language they were asked for. Dropping
               * it would leave the only copy on a workflow run nobody outside this office opens.
               *
               * So every file field after the first is listed beside it, labelled with the field
               * that collected it, and the document screen offers them under the main one.
               */
              if (!custom.filePath) { custom.filePath = first.path; if (first.name) custom.filePathName = first.name; }
              else {
                const extras = Array.isArray(custom.extraFiles) ? custom.extraFiles.filter((x: any) => x && x.path !== first.path) : [];
                extras.push({ label: String(cap.label || cap.var), path: first.path, name: first.name ?? null });
                custom.extraFiles = extras;
              }
            }
            continue;
          }
          if (String(raw).trim() !== "") custom[cap.fieldId || cap.var] = raw;
        }

        const lead = dt1?.leadDays ?? 30;
        const effExpiry = expiry ?? existing?.expiryDate ?? null;
        const t1 = effExpiry ? new Date(effExpiry).getTime() : NaN;
        const daysLeft = isNaN(t1) ? (existing?.daysLeft ?? 0) : Math.round((t1 - Date.now()) / 86400000);
        const status = isNaN(t1) ? (existing?.status ?? "valid") : daysLeft < 0 ? "overdue" : daysLeft <= lead ? "expiring" : "valid";

        if (existing) {
          const hist = Array.isArray(existing.history) ? (existing.history as any[]) : [];
          // Only record a version when something a person would recognise actually moved.
          if ((expiry && expiry !== existing.expiryDate) || (number && number !== existing.docNumber)) {
            hist.unshift({ at: nowISO(), by: opts.actor ?? "workflow", oldExpiry: existing.expiryDate ?? undefined, newExpiry: expiry ?? existing.expiryDate,
              oldNumber: existing.docNumber ?? undefined, newNumber: number ?? existing.docNumber, note: `Recorded on "${task.title}"` });
          }
          await prisma.document.update({
            where: { id: existing.id },
            data: { expiryDate: effExpiry, docNumber: number ?? existing.docNumber, issueDate: issue ?? existing.issueDate,
              customData: custom, status, daysLeft, history: hist },
          });
          await supersede(alsoLive, existing.id, docType1, person, inst.id, task.nodeId);
          await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.updated", detail: `${docType1} for ${person} → ${expiry ?? "expiry unchanged"}`, actor: opts.actor ?? "engine", at: nowISO() } });
          logActivity({ type: "compliance", message: `${docType1} updated for ${person} from "${task.title}"${inst.clientName ? ` (${inst.clientName})` : ""}` });
        } else if (expiry || number || issue) {
          // Create if absent: onboarding records a document that has never existed before, and
          // refusing to would mean the captured details had nowhere to go.
          //
          // ONLY WHEN THE STEP ACTUALLY RECORDED SOMETHING ABOUT THE DOCUMENT — a number, an expiry
          // or an issue date. Without that guard this fired on ANY step with answers whenever the run
          // carried a docType, and the first such step in onboarding is the intake form. Completing
          // it filed a WORK VISA for somebody who had not applied for one: no number, no expiry, no
          // issue date, `issuedByRunId` null because no issue step had run — and `status: "valid"`,
          // because the status is derived from an expiry and an absent expiry falls back to valid.
          //
          // A visa nobody applied for, marked valid, sitting on the employee's card and in every
          // compliance count. The captured answers are not lost: they are on the run and on the step,
          // which is where a name and a department belong. They were never facts about a visa.
          const made = await prisma.document.create({
            data: { companyId: inst.companyId, person, employeeId, establishmentId: establishmentId1, docType: docType1, expiryDate: effExpiry,
              issueDate: issue, docNumber: number, issuingAuthority: dt1?.authority ?? null,
              customData: custom, status, daysLeft },
          });
          await supersede(alsoLive, made.id, docType1, person, inst.id, task.nodeId);
          // THE SAME ADOPTION THE DOCUMENTS TAB DOES. A Commercial Registration filed for a client
          // who is still waiting for one becomes their main CR and lifts the waiver — and that lived
          // only in the CRUD create route, so a certificate filed BY A RUN did nothing. Which is the
          // end of a Business Setup: 44 steps, and the client record still said `cr: null`.
          const adopted1 = await adoptMainCr(made).catch(() => null);
          if (adopted1) {
            await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "company.cr_adopted",
              detail: `CR ${adopted1} is now this client's main registration`, actor: "engine", at: nowISO() } }).catch(() => {});
            logActivity({ type: "client", message: `CR ${adopted1} issued — ${inst.clientName || "the client"} is now registered`, user: "System" });
          }
          await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.created", detail: `${docType1} for ${person} → ${expiry ?? "no expiry"}`, actor: opts.actor ?? "engine", at: nowISO() } });
          logActivity({ type: "compliance", message: `${docType1} filed for ${person} from "${task.title}"${inst.clientName ? ` (${inst.clientName})` : ""}` });
        } else {
          // Not silence: the run says what it declined to invent, so anybody wondering where the
          // document is can see that the step recorded nothing to put on one.
          await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.not_created",
            detail: `"${task.title}" recorded no ${docType1} number, expiry or issue date, so no ${docType1} was filed for ${person}`,
            actor: "engine", at: nowISO() } }).catch(() => {});
        }
      }
    }
  } catch (e: any) {
    // Completing the step must not fail because the write-back did — the officer did their part. But
    // it must not vanish either: a step that reports success while the document was never updated is
    // the failure mode this whole feature exists to remove.
    await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.write_failed", detail: String(e?.message ?? e).slice(0, 400), actor: "engine", at: nowISO() } }).catch(() => {});
    logActivity({ type: "alert", message: `⚠ "${task.title}" completed but its document could not be updated — ${String(e?.message ?? e).slice(0, 160)}` });
  }

  /**
   * AN ATTACHMENT THAT IS A DOCUMENT IN ITS OWN RIGHT.
   *
   * A step files ONE document — the one `docType` names — and every other attachment on it rides
   * along underneath that one as an extra. That is right where the extras are second copies of the
   * same certificate: the CR in Arabic belongs under the CR.
   *
   * It is wrong where the step collects a DIFFERENT document. The Articles of Association are not
   * a copy of the Commercial Registration, and a client's existing MISA licence is not a copy of
   * their trade name reservation. Filed as extras they never appear in Documents under their own
   * type, never count toward compliance, and never get a renewal date — they are an attachment on
   * a workflow run, which is the one place nobody outside this office looks.
   *
   * So a files field may name its own type with `filesAs`, and say which fields carry that
   * document's number and dates. Company documents only: everything a setup collects belongs to
   * the client, not to a person, and guessing a person from a company step is how a certificate
   * ends up on somebody's employee card.
   */
  try {
    const node2 = getNode(g, task.nodeId);
    const caps2: any[] = Array.isArray(task.captures) ? (task.captures as any[]) : [];
    const named2 = caps2.filter(c => c?.var && String(c.type) === "files" && String(c.filesAs ?? "").trim());
    if (named2.length && inst.companyId) {
      const vars2 = { ...(inst.variables as any ?? {}), ...(opts.variables ?? {}) };
      for (const cap of named2) {
        const raw2 = (opts.variables ?? {})[cap.var] ?? vars2[cap.var];
        const file2 = Array.isArray(raw2) ? raw2.find((f: any) => f && typeof f.path === "string" && f.path.startsWith("/")) : null;
        if (!file2) continue;
        const type2 = String(cap.filesAs).trim();
        const dt2 = await prisma.documentType.findFirst({ where: { name: type2 } });
        const pick2 = (k: string) => {
          const v = vars2[String(cap[k] ?? "")];
          return v == null || String(v).trim() === "" ? null : String(v).trim();
        };
        const number2 = pick2("numberVar"), issue2 = pick2("issueVar"), expiry2 = pick2("expiryVar");
        /**
         * WHOSE DOCUMENT IT IS. The client's, unless the field says otherwise.
         *
         * A setup collects certificates belonging to companies that are not the client: the
         * parent being acquired arrives with its own registration, articles and audit. Filed
         * under the client they collide with the client's own — same company, same type — and
         * the last write wins, which on a Commercial Registration means a client's certificate
         * replaced by the parent's.
         */
        const person2 = (cap.personVar ? String(vars2[String(cap.personVar)] ?? "").trim() : "")
          || inst.clientName || "Company";
        const estab2 = vars2.establishmentId ? String(vars2.establishmentId) : null;
        const lead2 = dt2?.leadDays ?? 30;
        const ms2 = expiry2 ? new Date(expiry2).getTime() : NaN;
        const days2 = isNaN(ms2) ? 0 : Math.round((ms2 - Date.now()) / 86400000);
        const status2 = isNaN(ms2) ? "valid" : days2 < 0 ? "overdue" : days2 <= lead2 ? "expiring" : "valid";
        const have2 = await prisma.document.findFirst({
          where: { docType: type2, companyId: inst.companyId, person: person2, employeeId: null, establishmentId: estab2, supersededAt: null },
          orderBy: [{ expiryDate: "desc" }],
        });
        const custom2: any = { ...((have2?.customData as any) ?? {}), filePath: file2.path, filePathName: file2.name ?? null };
        if (have2) {
          await prisma.document.update({
            where: { id: have2.id },
            data: { customData: custom2, docNumber: number2 ?? have2.docNumber, issueDate: issue2 ?? have2.issueDate,
              expiryDate: expiry2 ?? have2.expiryDate, status: status2, daysLeft: days2 },
          });
          await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.updated",
            detail: `${type2} for ${person2} — file from "${cap.label ?? cap.var}"`, actor: opts.actor ?? "engine", at: nowISO() } }).catch(() => {});
        } else {
          const made2 = await prisma.document.create({
            data: { companyId: inst.companyId, person: person2, employeeId: null, establishmentId: estab2, docType: type2,
              docNumber: number2, issueDate: issue2, expiryDate: expiry2, issuingAuthority: dt2?.authority ?? null,
              customData: custom2, status: status2, daysLeft: days2 },
          });
          await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.created",
            detail: `${type2} filed for ${person2} from "${cap.label ?? cap.var}" (${made2.id})`, actor: opts.actor ?? "engine", at: nowISO() } }).catch(() => {});
          logActivity({ type: "compliance", message: `${type2} filed for ${person2} from "${task.title}"` });
        }
      }
    }
  } catch (e: any) {
    // Same rule as the write-back above: the officer did their part, so the step closes — but the
    // failure is on the run rather than nowhere.
    await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.write_failed",
      detail: "filesAs: " + String(e?.message ?? e).slice(0, 380), actor: "engine", at: nowISO() } }).catch(() => {});
  }

  /**
   * A TABLE OF PEOPLE, EACH HOLDING A DOCUMENT OF THEIR OWN.
   *
   * `filesAs` files one attachment as one document, which is right for a certificate the company
   * holds. It cannot express the other shape a setup collects: a table of holders — three Premium
   * Residency holders, two Entrepreneur Licence holders — each row a different person with a
   * different card, a different number and a different expiry.
   *
   * Filed through `filesAs` they would overwrite each other, every row landing on one document
   * and the last one winning. So a rows capture may say `rowsFileAs`, and each ROW becomes its own
   * document: named by its holder, numbered by their id, dated by their expiry.
   *
   * Matched on the HOLDER, not just the type. Two holders of the same licence are two documents,
   * and matching on type alone is exactly the overwrite this exists to avoid.
   */
  try {
    const caps3: any[] = Array.isArray(task.captures) ? (task.captures as any[]) : [];
    /**
     * ONE ROW CAN HOLD MORE THAN ONE DOCUMENT. A shell company arrives with its registration AND
     * its articles, in two columns of one row — so `rowsFileAs` takes a list as readily as a
     * single rule, and a row files once per rule rather than once per row.
     */
    const specsOf = (c: any) => (Array.isArray(c?.rowsFileAs) ? c.rowsFileAs : [c?.rowsFileAs])
      .filter((x: any) => x && String(x.filesAs ?? "").trim());
    const tables3 = caps3.filter(c => c?.var && String(c.type) === "rows" && specsOf(c).length);
    if (tables3.length && inst.companyId) {
      const vars3 = { ...(inst.variables as any ?? {}), ...(opts.variables ?? {}) };
      for (const cap of tables3) {
      for (const spec of specsOf(cap)) {
        const type3 = String(spec.filesAs).trim();
        const rows3 = Array.isArray((opts.variables ?? {})[cap.var] ?? vars3[cap.var]) ? ((opts.variables ?? {})[cap.var] ?? vars3[cap.var]) : [];
        if (!rows3.length) continue;
        const dt3 = await prisma.documentType.findFirst({ where: { name: type3 } });
        const estab3 = vars3.establishmentId ? String(vars3.establishmentId) : null;
        for (const row of rows3 as any[]) {
          if (!row || typeof row !== "object") continue;
          const cell = (k: string) => {
            const v = row[String(spec[k] ?? "")];
            return v == null || String(v).trim() === "" ? null : String(v).trim();
          };
          const holder = cell("nameCol");
          const raw3 = row[String(spec.fileCol ?? "")];
          const file3 = Array.isArray(raw3)
            ? raw3.find((f: any) => f && typeof f.path === "string" && f.path.startsWith("/"))
            : (raw3 && typeof raw3 === "object" && typeof raw3.path === "string" ? raw3 : null);
          // A row with neither a name nor a document is a line somebody started and left.
          if (!holder || !file3) continue;
          const number3 = cell("numberCol"), expiry3 = cell("expiryCol"), issue3 = cell("issueCol");
          const lead3 = dt3?.leadDays ?? 30;
          const ms3 = expiry3 ? new Date(expiry3).getTime() : NaN;
          const days3 = isNaN(ms3) ? 0 : Math.round((ms3 - Date.now()) / 86400000);
          const status3 = isNaN(ms3) ? "valid" : days3 < 0 ? "overdue" : days3 <= lead3 ? "expiring" : "valid";
          const have3 = await prisma.document.findFirst({
            where: { docType: type3, companyId: inst.companyId, person: holder, supersededAt: null },
            orderBy: [{ expiryDate: "desc" }],
          });
          const custom3: any = { ...((have3?.customData as any) ?? {}), filePath: file3.path, filePathName: file3.name ?? null };
          if (have3) {
            await prisma.document.update({
              where: { id: have3.id },
              data: { customData: custom3, docNumber: number3 ?? have3.docNumber, issueDate: issue3 ?? have3.issueDate,
                expiryDate: expiry3 ?? have3.expiryDate, status: status3, daysLeft: days3 },
            });
          } else {
            await prisma.document.create({
              data: { companyId: inst.companyId, person: holder, employeeId: null, establishmentId: estab3, docType: type3,
                docNumber: number3, issueDate: issue3, expiryDate: expiry3, issuingAuthority: dt3?.authority ?? null,
                customData: custom3, status: status3, daysLeft: days3 },
            });
            logActivity({ type: "compliance", message: `${type3} filed for ${holder} from "${task.title}"${inst.clientName ? ` (${inst.clientName})` : ""}` });
          }
        }
        await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.created",
          detail: `${type3}: ${rows3.length} row(s) from "${cap.label ?? cap.var}"`, actor: opts.actor ?? "engine", at: nowISO() } }).catch(() => {});
      }
      }
    }
  } catch (e: any) {
    await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: "document.write_failed",
      detail: "rowsFileAs: " + String(e?.message ?? e).slice(0, 374), actor: "engine", at: nowISO() } }).catch(() => {});
  }

  // WHERE IT GOES IS DECIDED BEFORE IT IS MARKED DONE. nextTargets refuses to route a branch nobody
  // chose, and a refusal AFTER the status write closes the step with nothing opened — the run is
  // then stranded, which is a worse failure than the silent fan-out that refusal replaced. Deciding
  // first means the refusal leaves the step exactly as it was, open and completable.
  const _rejecting = task.nodeType === "approval" && opts.outcome === "reject";
  const _targets = _rejecting
    // Reject must NEVER fall through to a bare unconditional (approve) edge — blankFallback=false.
    ? nextTargets(g, task.nodeId, "reject", false)
    : nextTargets(g, task.nodeId, task.nodeType === "approval" ? "approve" : (opts.outcome || null));

  const finalStatus = task.nodeType === "approval" ? (opts.outcome === "reject" ? "rejected" : "approved") : "done";
  await prisma.workflowTask.update({
    where: { id: taskId },
    data: { status: finalStatus, outcome: opts.outcome ?? null, completedBy: opts.actor ?? null, completedById: opts.actorId ?? null, completedAt: nowISO(),
             checklist: Array.isArray(opts.checklist) ? opts.checklist : task.checklist as any,
             // The draft was scaffolding. Its answers are run variables now — recorded, logged and
             // readable — and leaving a stale copy on the row would be a second version of the
             // truth for anyone who later reopens the step.
             draftAnswers: Prisma.DbNull, draftSavedAt: null },
  });
  // The reviewer's note is the reason for the decision — the one thing an audit actually wants to
  // read back. It was collected in the UI and dropped; now it rides on the log line beside the
  // step it explains.
  const _note = String((opts.variables as any)?.decisionNote ?? "").trim();
  await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: task.nodeId, action: `${task.nodeType}.${finalStatus}`, detail: _note ? `${task.title} — ${_note}` : task.title, actor: opts.actor ?? null, at: nowISO() } });

  // Route to the targets worked out above, before this step was closed.
  if (_rejecting && !_targets.length) {
    // No reject branch authored → terminate the run as rejected rather than continue or stall.
    await finalizeInstance(inst, "rejected", task.nodeId, "Rejected");
  } else {
    await runFrontier(inst, g, _targets);
  }

  // Safety net: never leave a "running" instance with no open task (a zombie). If routing produced
  // no further work and no end node fired, auto-close it so it can't hang indefinitely.
  const fresh = await prisma.workflowInstance.findUnique({ where: { id: inst.id } });
  if (fresh && fresh.status === "running") {
    const open = await prisma.workflowTask.count({ where: { instanceId: inst.id, status: "active" } });
    // A run waiting on a delay has no open task BY DESIGN — it is not a zombie. Without this check the
    // net would close the instance the moment it reached the pause, which is the opposite of waiting.
    if (open === 0 && !hasPendingDelay(fresh)) {
      const r = String((fresh.variables as any)?._result || "completed").toLowerCase();
      await finalizeInstance(fresh, r, null, "Auto-close");
    }
  }
  return prisma.workflowInstance.findUnique({ where: { id: inst.id }, include: { tasks: true, logs: true } });
}

/**
 * The statutory clocks a step declares, resolved against what the run currently knows.
 *
 * The step names the run variable holding the starting date; the days and the legal source come from
 * Country Rules when the clock names a document type, so the regulation is maintained in one place
 * rather than copied into every workflow that touches it.
 */
async function resolveClocks(c: any, vars: Record<string, any>) {
  const specs = c?.statutory;
  const list = Array.isArray(specs) ? specs : specs ? [specs] : [];
  if (!list.length) return [];
  const wanted = [...new Set(list.map((x: any) => String(x?.docType ?? "").trim()).filter(Boolean))];
  const types = new Map<string, any>();
  if (wanted.length) {
    for (const r of await prisma.documentType.findMany({
      where: { name: { in: wanted } },
      select: { name: true, statutoryDays: true, statutoryFrom: true, statutoryBasis: true },
    })) types.set(r.name, r);
  }
  const { clocksFor } = await import("./statutory.js");
  return clocksFor(list, vars, types);
}

/** Those clocks as columns, or nothing at all when none has started. */
async function statutoryFields(c: any, vars: Record<string, any>) {
  const clocks = await resolveClocks(c, vars);
  if (!clocks.length) return {};
  const { earliest } = await import("./statutory.js");
  return { statutory: clocks as any, statutoryDue: earliest(clocks) };
}

// ── REST API ──────────────────────────────────────────────────────────
export const workflowRouter = Router();
const R = workflowRouter;

// Templates (design-time) — admin/super_admin only for writes
/**
 * THE CHECKS THAT NEED THE DATABASE.
 *
 * validateGraph is deliberately pure — it reads the graph and nothing else, which is why it can run
 * anywhere and never lies about what the engine does. But the most damaging mistakes in a template
 * are not shape mistakes, they are REFERENCE mistakes: a step issuing a document type that belongs
 * to another country, a checklist rule that was deleted last month, a role nobody holds. Every one
 * of those saves cleanly, reads correctly, and fails on a real client.
 *
 * The country check is the one worth having. Nothing stops a Saudi workflow naming a document type
 * filed under AE — it resolves here only because this database holds every country, and it issues a
 * document against the wrong market's rules, with the wrong authority and the wrong lead days.
 *
 * Reported on every save alongside the graph issues; ENFORCED only on the draft → active
 * transition, the same line the roleless-step rule already draws.
 */
export async function validateReferences(graph: any, tpl: { country?: string | null }): Promise<GraphIssue[]> {
  const out: GraphIssue[] = [];
  const nodes: any[] = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const country = String(tpl?.country ?? "").trim().toUpperCase();

  // ── the step that creates the person, and whether it still can ───────────────────────────────
  //
  // A step with createsEmployee on writes a personnel record from a captured answer, and everything
  // the run issues afterwards links to that record. If the variable holding the name is not captured
  // anywhere — because somebody renamed the field, on the step or in its field set — the flag goes on
  // looking enabled and does nothing at all. That failure is invisible at run time: the step
  // completes, the run proceeds, and the documents attach to a name instead of a person.
  const empNodes = nodes.filter(n => n?.config?.createsEmployee);
  if (empNodes.length) {
    // Every variable this graph can capture, INCLUDING the ones that arrive from a field set — a
    // step reading its fields from a set has no captures of its own to look at.
    const known = new Set<string>();
    for (const n of nodes) for (const c of (n?.config?.captures ?? [])) if (c?.var) known.add(String(c.var));
    const setIds = [...new Set(nodes.map(n => String(n?.config?.captureRuleId ?? "")).filter(Boolean))];
    if (setIds.length) {
      try {
        for (const st of await prisma.fieldSet.findMany({ where: { id: { in: setIds } } })) {
          for (const row of ((st.rows as any[]) ?? [])) for (const f of (row?.fields ?? [])) if (f?.var) known.add(String(f.var));
        }
      } catch { /* an unreadable set must not turn into a false alarm */ }
    }
    for (const n of empNodes) {
      const label = n.label || n.id;
      const nameVar = String((n.config?.employeeFields ?? {}).name ?? "applicant").trim();
      if (!known.has(nameVar)) {
        out.push({ level: "error", nodeId: n.id, node: label,
          message: `"${label}" creates an employee record from "${nameVar}", which no step captures. The step would complete and create nobody, and every document the run issues would hang off a name instead of a person.` });
      }
      for (const [key, fallback, what] of [["nationality", "nationality", "nationality"], ["role", "profession", "job title"], ["employmentType", "employmentType", "employment type"]] as const) {
        const v = String((n.config?.employeeFields ?? {})[key] ?? fallback).trim();
        // A warning, not an error: a person can be created without a job title, and a market that
        // does not ask for one is entitled to leave it unmapped.
        if (v && !known.has(v)) {
          out.push({ level: "warning", nodeId: n.id, node: label,
            message: `"${label}" takes the ${what} from "${v}", which no step captures — the employee record would be created without it.` });
        }
      }
    }
  }

  const docNodes = nodes.filter(n => n?.type === "issue_document");
  if (docNodes.length) {
    const wanted = [...new Set(docNodes.map(n => String(n?.config?.docType ?? "").trim()).filter(Boolean))];
    const rows = await prisma.documentType.findMany({ where: { name: { in: wanted } }, select: { name: true, country: true, retired: true } });
    for (const n of docNodes) {
      const name = String(n?.config?.docType ?? "").trim();
      const label = n.label || n.id;
      if (!name) { out.push({ level: "error", nodeId: n.id, node: label, message: `"${label}" issues a document but names no type.` }); continue; }
      const hits = rows.filter(r => r.name === name);
      if (!hits.length) {
        out.push({ level: "error", nodeId: n.id, node: label, message: `"${label}" issues "${name}", which is not a document type on this installation. It would still create a document — with no authority and default lead days.` });
        continue;
      }
      if (hits.every(h => h.retired)) {
        out.push({ level: "error", nodeId: n.id, node: label, message: `"${label}" issues "${name}", which is retired.` });
        continue;
      }
      // The one that matters: right name, wrong market.
      if (country && !hits.some(h => String(h.country ?? "").toUpperCase() === country)) {
        const where = [...new Set(hits.map(h => h.country ?? "no country"))].join(", ");
        out.push({ level: "error", nodeId: n.id, node: label, message: `"${label}" issues "${name}", which is filed under ${where} — this workflow is ${country}. It resolves here only because this database holds every country.` });
      }
    }
  }

  const ruleIds = [...new Set(nodes.map(n => String(n?.config?.checklistRuleId ?? "").trim()).filter(Boolean))];
  if (ruleIds.length) {
    const found = await prisma.checklistRule.findMany({ where: { id: { in: ruleIds } }, select: { id: true, name: true, retired: true } });
    for (const n of nodes) {
      const id = String(n?.config?.checklistRuleId ?? "").trim();
      if (!id || n?.config?.checklistSource !== "dynamic") continue;
      const hit = found.find(f => f.id === id);
      const label = n.label || n.id;
      if (!hit) out.push({ level: "error", nodeId: n.id, node: label, message: `"${label}" uses a checklist rule that no longer exists, so it falls back to its own list — which is usually empty.` });
      else if (hit.retired) out.push({ level: "warning", nodeId: n.id, node: label, message: `"${label}" uses the retired rule "${hit.name}".` });
    }
  }

  // A role nobody holds is work that lands on an empty desk.
  const roles = [...new Set(nodes.flatMap(n => [n?.config?.assigneeRole, n?.config?.approverRole]).map(r => String(r ?? "").trim()).filter(Boolean))];
  if (roles.length) {
    const builtIn = new Set(["super_admin", "admin", "pro_officer", "accountant", "sales", "client_admin"]);
    const rolesRow = await prisma.appSetting.findUnique({ where: { key: "roles" } });
    const custom = new Set((Array.isArray(rolesRow?.value) ? (rolesRow!.value as any[]) : []).map(r => String(r?.id ?? "")));
    for (const n of nodes) {
      for (const key of ["assigneeRole", "approverRole"]) {
        const r = String(n?.config?.[key] ?? "").trim();
        if (!r || builtIn.has(r) || custom.has(r)) continue;
        out.push({ level: "error", nodeId: n.id, node: n.label || n.id, message: `"${n.label || n.id}" is owned by the role "${r}", which does not exist.` });
      }
    }

    // ...AND A ROLE THAT EXISTS BUT NOBODY HOLDS, WHICH IS THE ONE THAT ACTUALLY HAPPENED.
    //
    // The check above only asks whether the role is defined. `hr_officer`, `it_officer` and `admin`
    // are all defined here and none of them has a single active member, so this template validated
    // clean while five of its steps — including both approvals — were certain to land on an empty
    // desk. The engine says so when a run reaches one, which is too late and once per run: the
    // information arrives mid-flight, buried in one instance's log, to whoever happens to look.
    //
    // Said here it arrives while somebody is publishing the workflow and can still staff the role.
    //
    // A WARNING, NOT AN ERROR. Who holds a role is an operational fact that changes after a template
    // is published — the last member of a team leaving must not retroactively invalidate a workflow,
    // and blocking the publish would push people into assigning steps to whoever exists today, which
    // is how every step ends up on the administrator.
    const eligible = await prisma.user.groupBy({
      by: ["roleId"],
      where: { status: "active", type: "staff", roleId: { in: roles } },
      _count: { _all: true },
    });
    const held = new Map(eligible.map(e => [String(e.roleId), e._count._all]));
    for (const r of roles) {
      if (held.get(r)) continue;
      const steps = nodes.filter(n => [n?.config?.assigneeRole, n?.config?.approverRole].map((x: any) => String(x ?? "").trim()).includes(r));
      const approvals = steps.filter(n => n?.type === "approval").length;
      const names = steps.map(n => `"${n.label || n.id}"`).join(", ");
      out.push({
        level: "warning",
        nodeId: steps[0]?.id,
        node: steps[0]?.label || steps[0]?.id,
        message: `Nobody holds the role "${r}", so ${steps.length === 1 ? "this step waits" : `${steps.length} steps wait`} on an empty desk: ${names}.` +
          (approvals ? ` ${approvals === 1 ? "One of them is an approval, which nothing else can" : `${approvals} of them are approvals, which nothing else can`} clear — the run stops there.` : ""),
      });
    }
  }
  return out;
}

R.get("/templates", requireAuth, requireStaff, async (req, res) => {
  // Templates are served here rather than by the generic CRUD helper, so the retired filter that
  // covers every other collection does NOT reach them. Without this line a workflow retired by a pack
  // uninstall stays in the builder list and in every picker — retired in name only, which is worse
  // than not retiring it at all because the label says otherwise.
  const includeRetired = String((req.query as any)?.includeRetired ?? "") === "1";
  res.json(await prisma.workflowTemplate.findMany({
    where: includeRetired ? {} : { retired: false },
    orderBy: { name: "asc" },
  }));
});
R.get("/templates/:id", requireAuth, requireStaff, async (req, res) => {
  const t = await prisma.workflowTemplate.findUnique({ where: { id: req.params.id }, include: { instances: { select: { id: true, status: true } } } });
  if (!t) return res.status(404).json({ error: "Not found" });
  res.json({ ...t, validation: [...validateGraph(t.graph, t), ...(await validateReferences(t.graph, t))] });
});
R.post("/templates", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    // `country` was silently dropped here and in the PUT below, so every workflow built in the
    // Builder was country-less for ever — only the pack installer ever set one. That is why nothing
    // could show which market a workflow belongs to, and why a cross-country document reference
    // could not be caught: the check has nothing to compare against when the template names no
    // country at all.
    const { name, description, trigger, triggerConfig, entityType, graph, active, country } = req.body ?? {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: "Name is required" });
    const t = await prisma.workflowTemplate.create({
      data: { name: String(name).trim(), description: description ?? null, trigger: trigger || "manual",
              triggerConfig: triggerConfig ?? undefined, entityType: entityType || "generic",
              country: country ? String(country).trim().toUpperCase() : null,
              graph: graph ?? { nodes: [], edges: [] }, active: !!active, createdAt: nowISO() },
    });
    logActivity({ type: "task", message: `Workflow template created: ${t.name}` });
    res.status(201).json({ ...t, validation: validateGraph(t.graph, t) });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
/**
 * OPEN WORK THAT NO LONGER MATCHES THE TEMPLATE.
 *
 * A task snapshots its own fields and instructions when it is created, so that editing a template
 * cannot rewrite work somebody is already holding. That default is right: a person halfway through a
 * step should not have the questions change under them because somebody saved the builder.
 *
 * It is wrong when the edit is a CORRECTION. The Iqama renewal term changed from one-or-two years to
 * 3/6/9/12 months, and two officers were still being asked to choose a term the firm no longer
 * offers — with no way to tell from the screen that the template had moved on, and no way to act on
 * it but to ask somebody with database access.
 *
 * So the builder is told, and the person decides. This only ever COMPARES; `repointOpenTasks` is
 * what writes.
 */
function staleOpenTasks(graph: any, tasks: { id: string; nodeId: string; captures: any; instructions: string | null }[]) {
  const nodes: any[] = (graph?.nodes ?? []);
  const byId = new Map(nodes.map((n: any) => [String(n.id), n]));
  const out = new Map<string, { nodeId: string; label: string; count: number; taskIds: string[] }>();
  for (const t of tasks) {
    const n = byId.get(String(t.nodeId));
    if (!n) continue;                                    // step deleted — re-pointing would blank the task
    const want = n.config?.captures ?? [];
    if (!Array.isArray(want) || !want.length) continue;   // nothing to copy onto it
    const capsDiffer = JSON.stringify(t.captures ?? []) !== JSON.stringify(want);
    const instrDiffer = (t.instructions ?? "") !== String(n.config?.instructions ?? "");
    if (!capsDiffer && !instrDiffer) continue;
    const e = out.get(String(t.nodeId)) ?? { nodeId: String(t.nodeId), label: String(n.label || n.id), count: 0, taskIds: [] };
    e.count++; e.taskIds.push(t.id);
    out.set(String(t.nodeId), e);
  }
  return [...out.values()];
}

/** The open tasks of a template, in the only state where re-pointing is meaningful. */
async function openTasksOf(templateId: string) {
  return prisma.workflowTask.findMany({
    where: { status: "active", instance: { templateId, status: "running" } },
    select: { id: true, nodeId: true, captures: true, instructions: true },
  });
}

/**
 * A RUN STANDING WHERE THE FLOW NO LONGER LEADS.
 *
 * `staleOpenTasks` above answers "is this task asking the step's current questions?". This answers
 * a different one that cost a whole afternoon: "is this task even on the right step?".
 *
 * A task is created from the graph AS IT WAS when the step before it finished. Insert a step
 * between A and B afterwards and every run already past A walks straight to B — the new step is
 * skipped, silently, and the only sign is somebody saying "why am I seeing this screen". It
 * happened six times in one afternoon of editing a live template, and each time the repair was the
 * same by hand: delete the task that should not exist and let the engine run from the node that
 * should.
 *
 * WHAT IT COMPARES. Not the whole history — only the step the run LAST FINISHED. Ask the current
 * graph where that step leads now; if the answer is not where the run is standing, it is
 * misrouted. An approval is asked with the outcome it was given, because approve and reject lead
 * to different places and guessing would re-route a rejection down the approval path.
 *
 * WHAT IT REFUSES. A task somebody has typed into is reported and never moved: a draft is work,
 * and no amount of template tidying is worth throwing it away. The caller sees it in the plan with
 * `touched: true` and can go and ask the person.
 */
export type Misrouted = {
  instanceId: string; instanceTitle: string;
  taskId: string; on: string; onLabel: string;
  shouldBe: string; shouldBeLabel: string;
  after: string; afterLabel: string;
  touched: boolean;
};

export async function misroutedOpenTasks(templateId: string): Promise<Misrouted[]> {
  const insts = await prisma.workflowInstance.findMany({
    where: { templateId, status: "running" },
    select: { id: true, title: true, templateId: true },
  });
  if (!insts.length) return [];
  const tpl = await prisma.workflowTemplate.findUnique({ where: { id: templateId }, select: { graph: true } });
  const g = asGraph(tpl?.graph);
  const label = (id: string) => String((g.nodes ?? []).find((n: any) => String(n.id) === String(id))?.label ?? id);
  const out: Misrouted[] = [];

  for (const inst of insts) {
    const tasks = await prisma.workflowTask.findMany({
      where: { instanceId: inst.id },
      select: { id: true, nodeId: true, nodeType: true, status: true, completedAt: true, draftAnswers: true, checklistState: true },
    });
    const active = tasks.filter(t => t.status === "active");
    if (!active.length) continue;
    // The step this run last finished, and how. Approvals lead two ways, so the outcome decides
    // which — a rejection re-routed down the approval path would be worse than leaving it alone.
    const done = tasks
      .filter(t => t.status !== "active" && t.completedAt)
      .sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))[0];
    if (!done?.nodeId) continue;
    const key = done.nodeType === "approval" ? (done.status === "rejected" ? "reject" : "approve") : null;
    const expected = nextTargets(g, done.nodeId, key);
    if (!expected.length) continue;
    // Parallel work is normal: only a task on NONE of the expected targets is misrouted.
    for (const t of active) {
      if (!t.nodeId || expected.includes(t.nodeId)) continue;
      // And only when the step it is on is not somewhere the graph could legitimately have put it:
      // a run re-entered after a loop sits on a node its predecessor does not point at.
      if ((g.edges ?? []).some((e: any) => e.to === t.nodeId && e.from !== done.nodeId)) {
        const reachable = (g.edges ?? []).some((e: any) => e.from === done.nodeId && e.to === t.nodeId);
        if (reachable) continue;
      }
      out.push({
        instanceId: inst.id, instanceTitle: String(inst.title ?? ""),
        taskId: t.id, on: String(t.nodeId), onLabel: label(String(t.nodeId)),
        shouldBe: expected[0], shouldBeLabel: label(expected[0]),
        after: String(done.nodeId), afterLabel: label(String(done.nodeId)),
        touched: !!((t.draftAnswers && Object.keys(t.draftAnswers as any).length) ||
                    (t.checklistState && Object.keys(t.checklistState as any).length)),
      });
    }
  }
  return out;
}

/**
 * Move them, by letting the ENGINE do it rather than rewriting the row.
 *
 * The task that should not exist is removed and the frontier is run from the node that should —
 * so an automatic step on the new path executes exactly as it would have: an invoice is raised, a
 * document is filed, a gate opens. Re-pointing the row by hand would have skipped all of that and
 * left a run that looks right and has not done what it claims.
 */
export async function moveMisrouted(templateId: string, taskIds?: string[]): Promise<{ moved: Misrouted[]; held: Misrouted[] }> {
  const plan = await misroutedOpenTasks(templateId);
  const want = plan.filter(m => (!taskIds || taskIds.includes(m.taskId)));
  const moved: Misrouted[] = [], held: Misrouted[] = [];
  for (const m of want) {
    if (m.touched) { held.push(m); continue; }
    const inst = await prisma.workflowInstance.findUnique({ where: { id: m.instanceId } });
    const tpl = await prisma.workflowTemplate.findUnique({ where: { id: templateId }, select: { graph: true } });
    if (!inst || !tpl) { held.push(m); continue; }
    await prisma.workflowTask.delete({ where: { id: m.taskId } });
    await prisma.workflowLog.create({ data: { instanceId: m.instanceId, nodeId: m.on, action: "step.misrouted_moved",
      actor: "engine", at: nowISO(),
      detail: `The flow changed after this run passed "${m.afterLabel}": it was standing on "${m.onLabel}" and now goes to "${m.shouldBeLabel}".` } }).catch(() => {});
    await runFrontier(inst, asGraph(tpl.graph), [m.shouldBe]);
    moved.push(m);
  }
  return { moved, held };
}

R.put("/templates/:id", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const { name, description, trigger, triggerConfig, entityType, graph, active, version, country, queueWork } = req.body ?? {};
    const data: any = {};
    // Keyed on PRESENCE, like every other field here: a caller that does not mention it leaves the
    // setting alone rather than quietly turning it off.
    if (queueWork !== undefined) data.queueWork = !!queueWork;
    if (name !== undefined) data.name = String(name).trim();
    if (description !== undefined) data.description = description;
    if (trigger !== undefined) data.trigger = trigger;
    if (triggerConfig !== undefined) data.triggerConfig = triggerConfig;
    if (entityType !== undefined) data.entityType = entityType;
    if (graph !== undefined) data.graph = graph;
    if (active !== undefined) data.active = !!active;
    if (version !== undefined) data.version = version;
    if (country !== undefined) data.country = country ? String(country).trim().toUpperCase() : null;

    // ── Going live is the moment the roles have to exist ──────────────────────────────────────
    // Saving stays unblocked — a half-built template is a normal thing to leave the Builder holding,
    // and that is the whole reason validateGraph only ever reports. Activating is different: from
    // here the graph runs against real clients, and a `task` step with no role produces work that
    // lands unassigned and notifies nobody. In a business whose deadlines are government deadlines,
    // "sitting in a pile somebody will spot eventually" is how a fine happens.
    //
    // Only checked on the DRAFT → ACTIVE transition. Editing a template that is already live must
    // not be blocked by this — that would strand whoever is halfway through fixing it, and the runs
    // in flight are unaffected by the template anyway.
    if (data.active === true) {
      const current = await prisma.workflowTemplate.findUnique({ where: { id: req.params.id }, select: { active: true, graph: true } });
      if (current && !current.active) {
        const missing = stepsMissingRole(graph !== undefined ? graph : current.graph);
        if (missing.length) {
          const names = missing.map(n => `"${n.label || n.type || n.id}"`);
          const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "");
          return res.status(400).json({
            error: `${missing.length === 1 ? "One step names" : `${missing.length} steps name`} no role: ${shown}. Work from ${missing.length === 1 ? "it" : "them"} would land unassigned and notify nobody. Set "Assigned role" on each, then activate.`,
            steps: missing.map(n => ({ id: n.id, label: n.label || n.type || n.id })),
          });
        }
        // Same line, for the references. A document type from the wrong country, a checklist rule
        // that was deleted, a role nobody holds: each of these saves cleanly and fails on a real
        // client, which is exactly the kind of thing that must not reach one.
        const tplNow = await prisma.workflowTemplate.findUnique({ where: { id: req.params.id }, select: { country: true } });
        const refs = (await validateReferences(graph !== undefined ? graph : current.graph, tplNow ?? {}))
          .filter(i => i.level === "error");
        if (refs.length) {
          return res.status(400).json({
            error: `${refs.length === 1 ? "One reference does" : `${refs.length} references do`} not resolve: ${refs.slice(0, 3).map(i => i.message).join(" ")}${refs.length > 3 ? ` (and ${refs.length - 3} more)` : ""}`,
            issues: refs,
          });
        }
      }
    }

    const t = await prisma.workflowTemplate.update({ where: { id: req.params.id }, data });
    // Told on the way out, every time, whatever changed. Never blocking: a half-built template is a
    // normal thing to leave the Builder holding. The point is that "saved" stops implying "will work".
    //
    // staleTasks says which open tasks are still holding an older version of a step. It is reported,
    // not acted on: whether work in flight should change under the person doing it is a judgement
    // about that particular edit, and only the person making the edit can make it.
    const stale = staleOpenTasks(t.graph, await openTasksOf(t.id));
    // And `misrouted`: runs standing on a step this flow no longer leads to, which is what
    // INSERTING a step does to every case already past the join. Reported for the same reason —
    // moving three live cases is the editor's decision, not the save button's.
    const misrouted = await misroutedOpenTasks(t.id).catch(() => []);
    res.json({ ...t, validation: [...validateGraph(t.graph, t), ...(await validateReferences(t.graph, t))],
               staleTasks: stale.map(({ taskIds, ...rest }) => rest), misrouted });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
/**
 * Bring open tasks up to date with the step as it now reads.
 *
 * Copies the current fields and instructions onto tasks that are still ACTIVE on RUNNING instances —
 * nothing else. Answers already recorded, checklist ticks, assignees, due dates and every completed
 * task are left exactly as they are: a completed task must keep the questions it was actually
 * answered against, because that is the record of what the person was asked.
 *
 * Takes the node ids to update, so "yes to this step" is possible without touching the rest.
 */
R.post("/templates/:id/repoint", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const t = await prisma.workflowTemplate.findUnique({ where: { id: req.params.id } });
    if (!t) return res.status(404).json({ error: "Not found" });
    const only: string[] | null = Array.isArray(req.body?.nodeIds) && req.body.nodeIds.length
      ? req.body.nodeIds.map(String) : null;

    const stale = staleOpenTasks(t.graph, await openTasksOf(t.id))
      .filter(e => !only || only.includes(e.nodeId));
    if (!stale.length) return res.json({ updated: 0, steps: [] });

    const nodes: any[] = ((t.graph as any)?.nodes ?? []);
    let updated = 0;
    for (const e of stale) {
      const n = nodes.find((x: any) => String(x.id) === e.nodeId);
      if (!n) continue;
      const r = await prisma.workflowTask.updateMany({
        where: { id: { in: e.taskIds } },
        data: { captures: n.config?.captures ?? [], instructions: n.config?.instructions ?? null },
      });
      updated += r.count;
      /**
       * BRINGING THE QUESTIONS FORWARD BRINGS THE ANSWERS WITH THEM.
       *
       * A table that says `seedFrom` is filled when its task is created. A task already OPEN when
       * the template learned to carry the names was created before that, so it came forward with
       * an empty table and the officer was asked to type names the run already knew — which is
       * the whole thing this was meant to stop.
       */
      for (const taskId of e.taskIds) {
        const task = await prisma.workflowTask.findUnique({ where: { id: taskId }, select: { instanceId: true } });
        if (!task) continue;
        const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId }, select: { id: true, variables: true } });
        if (!inst) continue;
        const vars: Record<string, any> = (inst.variables && typeof inst.variables === "object") ? { ...(inst.variables as any) } : {};
        const seeded = seedRows(n.config?.captures, vars);
        if (!seeded.length) continue;
        await prisma.workflowInstance.update({ where: { id: inst.id }, data: { variables: vars } });
        for (const sd of seeded) {
          await prisma.workflowLog.create({ data: { instanceId: inst.id, nodeId: e.nodeId, action: "rows.seeded",
            detail: `${sd.label} — ${sd.rows} row(s) carried from "${sd.from}"`, actor: "engine", at: nowISO() } }).catch(() => {});
        }
      }
    }
    await logAudit({ action: "workflow.repoint_open_tasks", actorId: (req as any).auth?.sub,
      detail: `${t.name}: ${updated} open task(s) on ${stale.map(e => `"${e.label}"`).join(", ")}` });
    logActivity({ type: "task", message: `${updated} open task(s) updated to the current version of ${t.name}` });
    res.json({ updated, steps: stale.map(({ taskIds, ...rest }) => rest) });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/**
 * WHICH RUNS THE FLOW NO LONGER LEADS TO WHERE THEY ARE STANDING — and moving them.
 *
 * GET plans, POST does it. Two calls rather than one, because the answer to "shall I move three
 * live cases?" belongs to a person and not to the save button: a step inserted by mistake would
 * otherwise re-route every run in the building before anybody noticed.
 */
R.get("/templates/:id/resync", requireAuth, requireStaff, async (req, res) => {
  try { res.json({ misrouted: await misroutedOpenTasks(String(req.params.id)) }); }
  catch (e: any) { res.status(400).json({ error: e.message }); }
});

R.post("/templates/:id/resync", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const ids: string[] | undefined = Array.isArray(req.body?.taskIds) && req.body.taskIds.length
      ? req.body.taskIds.map(String) : undefined;
    const { moved, held } = await moveMisrouted(String(req.params.id), ids);
    if (moved.length) {
      await logAudit({ action: "workflow.resync_runs", actorId: (req as any).auth?.sub,
        detail: moved.map(m => `${m.instanceTitle}: "${m.onLabel}" → "${m.shouldBeLabel}"`).join("; ").slice(0, 900) });
      logActivity({ type: "task", message: `${moved.length} case(s) moved onto the step the flow now leads to`, user: (req as any).auth?.email });
    }
    res.json({ moved, held });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/**
 * Remove a template — but never its history.
 *
 * This used to delete every instance of the template first, so removing a workflow erased the record
 * of every case that had ever run through it. That is not a template being deleted, it is a year of
 * work disappearing, and there was no way to tell from the button which one you were about to do.
 *
 * So it follows the rule the rest of this app already uses. A template nothing has ever run is
 * DELETED; one with runs behind it is RETIRED — it leaves the builder and every picker, its runs stay
 * exactly where they are, and `?force=1` is refused rather than offered, because there is no version
 * of "delete the history too" that is safe by accident.
 */
R.delete("/templates/:id", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const id = String(req.params.id);
    const tpl = await prisma.workflowTemplate.findUnique({ where: { id } });
    if (!tpl) return res.status(404).json({ error: "No such workflow" });

    const runs = await prisma.workflowInstance.count({ where: { templateId: id } });
    const live = await prisma.workflowInstance.count({ where: { templateId: id, status: "running" } });
    // A running case has open tasks on somebody's list. Retiring it out from under them would leave
    // work nobody can finish and no template to explain it.
    if (live) {
      return res.status(409).json({
        error: `${live} case${live === 1 ? " is" : "s are"} still running on this workflow. Finish or cancel ${live === 1 ? "it" : "them"} first.`,
        running: live, runs,
      });
    }
    if (runs) {
      await prisma.workflowTemplate.update({ where: { id }, data: { retired: true, active: false } });
      return res.json({ retired: true, runs,
        message: `Retired — ${runs} case${runs === 1 ? " keeps its" : "s keep their"} history.` });
    }
    await prisma.workflowTemplate.delete({ where: { id } });
    res.json({ deleted: true, runs: 0, message: "Deleted — nothing had ever run on it." });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

// Instances (run-time)
R.post("/instances", requireAuth, requireStaff, async (req, res) => {
  try {
    const { templateId, title, companyId, clientName, variables, force } = req.body ?? {};
    if (!templateId) return res.status(400).json({ error: "templateId is required" });
    const inst = await startInstance(templateId, { title, companyId, clientName, variables, force: !!force });
    res.status(201).json(inst);
  } catch (e: any) {
    // 409 carries the run already open, so the console can name it and offer to start another
    // anyway. A plain 400 gave the officer a sentence and no way past it.
    if (e?.duplicate) return res.status(409).json({ error: e.message, duplicate: e.duplicate });
    res.status(400).json({ error: e.message });
  }
});
R.get("/instances", requireAuth, requireStaff, async (req, res) => {
  const where: any = {};
  if (req.query.templateId) where.templateId = String(req.query.templateId);
  if (req.query.status) where.status = String(req.query.status);
  const list = await prisma.workflowInstance.findMany({
    where, orderBy: { startedAt: "desc" },
    // include a per-task checklist summary (required/received/verified counts) so the list endpoint isn't a mystery vs the detail one.
    // `graph` is selected only to compute the stable progress denominator — it is stripped from the response below (keeps the payload small).
    include: {
      template: { select: { name: true, graph: true } },
      tasks: {
        select: {
          id: true, status: true, nodeType: true, title: true, requireVerification: true, checklist: true, checklistState: true,
          // owner/SLA fields — let the Tasks list render "Pending with: <dept> — <person>" without an N+1 per run.
          assignee: true, assigneeRole: true, dueDate: true, slaHours: true, completedBy: true, completedAt: true, createdAt: true,
        },
      },
    },
  });
  const withSummary = list.map(i => {
    const tasks = i.tasks.map((t: any) => {
      const items = normalizeItems(t.checklist);
      const st = (t.checklistState && typeof t.checklistState === "object") ? t.checklistState : {};
      const required = items.filter(x => x.required).length;
      const received = items.filter(x => (st[x.key]?.received)).length;
      const verified = items.filter(x => (st[x.key]?.verified)).length;
      const { checklist, checklistState, ...rest } = t;
      return { ...rest, checklistSummary: { total: items.length, required, received, verified } };
    });
    const { graph, ...templateRest } = (i.template ?? {}) as any;
    // Who the run is currently sitting with (roles double as departments).
    const pendingWith = tasks
      .filter((t: any) => t.status === "active")
      .map((t: any) => ({ id: t.id, title: t.title, assignee: t.assignee ?? null, assigneeRole: t.assigneeRole ?? null, dueDate: t.dueDate ?? null, nodeType: t.nodeType }));
    return { ...i, template: templateRest, tasks, progress: runProgress(graph, tasks), pendingWith };
  });
  res.json(withSummary);
});
R.get("/instances/:id", requireAuth, requireStaff, async (req, res) => {
  const inst = await prisma.workflowInstance.findUnique({
    where: { id: req.params.id },
    include: { template: true, tasks: true, logs: { orderBy: { at: "asc" } } },
  });
  if (!inst) return res.status(404).json({ error: "Not found" });

  // A PARKED RUN MUST NOT LOOK LIKE A LOST ONE.
  //
  // An instance waiting on a delay has no active task, so every screen showed it as a run with
  // nothing happening and no explanation. Three separate audits concluded from that same silence
  // that the engine had no scheduler at all — it has one, it runs at boot and hourly, and a
  // back-dated delay resumes on the next tick. What was missing was any way to SEE that, so the
  // wait now travels with the run: which step, until when, and whether it is already due.
  const dv: any = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
  const delays: Record<string, string> = dv._delays ?? {};
  const waits = Object.entries(delays).map(([nodeId, until]) => {
    const node = (asGraph(inst.template?.graph).nodes ?? []).find((n: any) => n.id === nodeId);
    const t = new Date(String(until)).getTime();
    return {
      nodeId, label: node?.label ?? nodeId, until: String(until),
      due: !isNaN(t) && t <= Date.now(),
      daysLeft: isNaN(t) ? null : Math.ceil((t - Date.now()) / 86400000),
    };
  });
  res.json({ ...inst, waiting: waits, isWaiting: waits.length > 0 });
});

/**
 * Resume a run that is parked on a delay, now, without waiting for the hourly tick.
 *
 * The scheduler already does this on its own schedule. What did not exist was a way for a person to
 * say "this wait is over" — a probation shortened by agreement, a delay entered in error, or simply
 * a demonstration that the rest of the workflow works. Its absence is why the last eight nodes of
 * the onboarding workflow had never been executed by anybody.
 *
 * Writes an audit line naming who forced it, because skipping a waiting period is a decision.
 */
R.post("/instances/:id/resume", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const inst = await prisma.workflowInstance.findUnique({ where: { id: req.params.id } });
    if (!inst) return res.status(404).json({ error: "Not found" });
    if (inst.status !== "running") return res.status(400).json({ error: `This run is ${inst.status}, so there is nothing to resume` });
    const vars: any = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
    const delays: Record<string, string> = vars._delays ?? {};
    const nodeIds = Object.keys(delays);
    if (!nodeIds.length) return res.status(400).json({ error: "This run is not waiting on anything" });

    const a = (req as any).auth;
    const me = a?.sub ? await prisma.user.findUnique({ where: { id: a.sub }, select: { name: true, email: true } }) : null;
    const who = me?.name ?? me?.email ?? "a supervisor";
    // Bring every wait forward to now and let the engine's own routine do the advancing, so a forced
    // resume and a natural one take exactly the same path.
    for (const n of nodeIds) delays[n] = new Date(Date.now() - 1000).toISOString();
    vars._delays = delays;
    await prisma.workflowInstance.update({ where: { id: inst.id }, data: { variables: vars } });
    await prisma.workflowLog.create({ data: {
      instanceId: inst.id, action: "delay.forced", nodeId: nodeIds[0],
      detail: `${who} resumed the run early — ${nodeIds.length === 1 ? "the wait" : `${nodeIds.length} waits`} skipped`,
      actor: who, at: nowISO(),
    } });
    const r = await resumeDueDelays();
    const now = await prisma.workflowTask.count({ where: { instanceId: inst.id, status: "active" } });
    res.json({ resumed: r.resumed, activeTasks: now, detail: r.details.join("; ") });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
R.post("/instances/:id/cancel", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const inst = await prisma.workflowInstance.update({ where: { id: req.params.id }, data: { status: "cancelled", completedAt: nowISO() } });
    await prisma.workflowTask.updateMany({ where: { instanceId: inst.id, status: "active" }, data: { status: "skipped" } });
    // Close the task row that describes this run too. Cancelling the workflow while its task stays
    // open leaves an officer with work in their inbox for something that was called off, and the
    // two drift apart permanently. `done` is left alone — a finished task is a record, not a
    // loose end, and a cancellation should not rewrite it.
    const closed = await prisma.task.updateMany({
      where: { workflowInstanceId: inst.id, NOT: { status: "done" } },
      data: { status: "cancelled" },
    });
    await prisma.workflowLog.create({ data: { instanceId: inst.id, action: "instance.cancelled", detail: closed.count ? `${closed.count} linked task${closed.count === 1 ? "" : "s"} closed` : null, actor: (req as any).auth?.sub, at: nowISO() } });
    res.json(inst);
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

// Task inbox — active workflow tasks the current user may act on (role-gated).
R.get("/my-work", requireAuth, requireStaff, async (req, res) => {
  const a = (req as any).auth;
  const me = await prisma.user.findUnique({ where: { id: a.sub } });
  // `?completed=1` asks for finished work instead of the queue. My Tasks needs it to show somebody
  // what they have got through — until now the console was never sent a completed step at all, so a
  // step vanished the moment it was closed and there was nowhere to see it again.
  //
  // Bounded rather than unbounded: the last ninety days, newest first. "Everything I have ever
  // closed" is a report, not an inbox, and shipping the whole history to the browser on a tab click
  // is how a screen that was fast becomes slow a year from now.
  const wantDone = String(req.query.completed ?? "") === "1";
  const since = new Date(Date.now() - 90 * 86400000).toISOString();
  const tasks = wantDone
    ? await prisma.workflowTask.findMany({
        where: { status: { in: ["done", "approved"] }, completedAt: { gte: since } },
        orderBy: { completedAt: "desc" }, take: 300 })
    : await prisma.workflowTask.findMany({ where: { status: "active" }, orderBy: { id: "desc" } });
  const isAdmin = a.role === "admin" || a.role === "super_admin";
  // scope=personal → strictly "my work": only steps for my role or assigned to me by name.
  // Default (broad) is used by the Approvals queue: admins see everything + unassigned open work is visible.
  const personal = req.query.scope === "personal";
  /**
   * EVERY ROLE THIS PERSON HOLDS, not just the one on their token.
   *
   * A step is addressed to a role, so somebody covering a second desk has to receive that desk's
   * queue or the second role is only half granted: they could open the work but would never be
   * shown it. Read from their own row — the token carries the primary role alone, and reissuing
   * tokens to change a queue would mean signing everybody out.
   */
  const myRoles = new Set<string>([String(a.role ?? "")]);
  for (const r of (Array.isArray((me as any)?.extraRoles) ? (me as any).extraRoles : [])) {
    if (r && String(r) !== "super_admin") myRoles.add(String(r));
  }
  const mine = tasks.filter(t =>
    // THE ROLE CLAUSE IS FOR THE QUEUE, NOT FOR THE RECORD.
    //
    // Unclaimed work addressed to my role is mine to pick up, so it belongs in my pending list.
    // Finished work is a different claim: "Completed · 3" on a screen called My Tasks says I did
    // those three. It was listing every step anyone of my role had closed — an officer opened his
    // own completed list and read a colleague's afternoon back to himself.
    //
    // So on the completed view, only what I closed, or what was mine when it closed. `completedBy`
    // is the one that answers "who did it"; `assignee` covers steps closed before that was stamped.
    (wantDone
      ? ((t.completedBy && me?.name && t.completedBy === me.name) ||
         (t.assignee && me?.name && t.assignee === me.name))
      : (t.assigneeRole && myRoles.has(t.assigneeRole)) ||
        (t.assignee && me?.name && t.assignee === me.name)) ||
    // Oversight only widens the QUEUE. On the completed view it would answer "everything the firm
    // has closed" to someone asking what they themselves got through, which is a different question
    // and a much longer list.
    (!personal && !wantDone && isAdmin) ||             // oversight view: admins see all
    (!personal && !wantDone && !t.assigneeRole && !t.assignee) // oversight view: unassigned open work
  );
  // attach instance context
  const instIds = [...new Set(mine.map(t => t.instanceId))];
  // `variables` comes too, for the ONE thing every list of workflow work was missing: who it is about.
  // Three rows reading "Create Employee Profile · 24h left · — · workflow" are indistinguishable, and
  // a compliance row beside them names its person because a document carries one. A run carries the
  // applicant in its variables and nothing was reading it.
  // `template` comes too, so a list of work can be narrowed to one WORKFLOW rather than one run.
  // The run's own title is per client — "misa renewal" for this one, something else for the next —
  // so grouping on it would make as many groups as there are cases, which is not a filter.
  const insts = await prisma.workflowInstance.findMany({
    where: { id: { in: instIds } },
    select: { id: true, title: true, clientName: true, variables: true, templateId: true,
              template: { select: { name: true } } },
  });
  const imap = Object.fromEntries(insts.map(i => [i.id, i]));
  // THE WAYS OUT OF A STEP. A task node can be wired to branch — "ok" / "fix", "clear" / "query",
  // "consent" / "blocked" — and the drawer had one button, so the officer could not say which
  // happened and the engine was handed no outcome at all. Sending the branch names with the step is
  // what lets the screen offer them; without this, half of every rework loop is unreachable.
  // Only the named branches: "else"/"default"/blank are the ordinary way on, which is the plain
  // Complete button, not a choice to put in front of somebody.
  const tpls = await prisma.workflowTemplate.findMany({
    where: { id: { in: [...new Set(insts.map(i => i.templateId).filter(Boolean))] as string[] } },
    select: { id: true, graph: true },
  });
  const gmap = Object.fromEntries(tpls.map(t => [t.id, t.graph as any]));
  const outcomesFor = (t: any): string[] => {
    if (t.nodeType === "approval") return []; // approvals already have Approve / Reject
    const g = gmap[(imap[t.instanceId] as any)?.templateId];
    if (!g || !Array.isArray(g.edges)) return [];
    const named = g.edges
      .filter((e: any) => e.from === t.nodeId && e.condition && !["else", "default"].includes(e.condition))
      .map((e: any) => String(e.condition));
    return [...new Set<string>(named)];
  };
  res.json(mine.map(t => {
    const inst = imap[t.instanceId] as any;
    const v = (inst?.variables && typeof inst.variables === "object") ? inst.variables : {};
    const subject = String(v.applicant ?? v.employee ?? v.person ?? "").trim() || null;
    return { ...t, outcomes: outcomesFor(t),
             instance: inst ? { id: inst.id, title: inst.title, clientName: inst.clientName, subject,
                                // THE RUN'S OWN ANSWERS, not just the one name read out of them.
                                // A capture can say `fromVar` and open already filled with what an
                                // earlier step recorded — the approved trade name, which MISA
                                // compares against the reservation character by character. This
                                // route read `variables` to pull out `subject` and then dropped the
                                // rest, so every such box opened empty and the officer retyped it.
                                variables: v,
                                templateId: inst.templateId, workflow: inst.template?.name ?? null } : undefined };
  }));
});
/**
 * The document this step has to check, and the verdict — the same call completeTask makes, so the
 * drawer can never show a green light the server would refuse.
 */
R.get("/tasks/:id/verify", requireAuth, requireStaff, async (req, res) => {
  const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
  if (!task) return res.status(404).json({ error: "Task not found" });
  res.json(await evalVerifyRule(task) ?? { docType: null });
});
/**
 * THE MONEY, ON THE STEP THAT TURNS ON IT.
 *
 * "Approve once the 50% advance is in the bank and matched to this client" is the first gate of
 * Business Setup, and the person signing it had nothing on screen: they checked the bank themselves
 * and remembered which client it was. A gate held open by memory is not a gate — and the receipt
 * they are certifying has a SLIP attached to it, which is the thing that makes it checkable.
 *
 * So this answers, for the client this run is about: what has been billed, what has come in, and
 * every receipt with its proof of payment. It decides nothing — approving stays a person's act —
 * but it puts the evidence in front of them instead of in another screen.
 *
 * Bounded to the twenty most recent receipts: a gate is a decision about the money that just
 * arrived, not an account statement.
 */
R.get("/tasks/:id/money", requireAuth, requireStaff, async (req, res) => {
  const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
  if (!task) return res.status(404).json({ error: "Task not found" });
  const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId } });
  if (!inst?.companyId) return res.json({ clientName: inst?.clientName ?? null, invoices: [], payments: [], receivedMinor: 0, billedMinor: 0 });

  const [invoices, payments] = await Promise.all([
    prisma.invoice.findMany({
      where: { companyId: inst.companyId, NOT: { status: "void" } },
      orderBy: { number: "desc" }, take: 20,
      select: { id: true, number: true, status: true, date: true, dueDate: true, currency: true,
                amount: true, totalMinor: true, vatMinor: true },
    }),
    prisma.payment.findMany({
      where: { companyId: inst.companyId },
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 20,
      select: { id: true, number: true, invoiceNumber: true, date: true, method: true, reference: true,
                amount: true, amountMinor: true, attachment: true, attachmentName: true },
    }),
  ]);
  // Minor units on both sides, for the same reason money.ts gives: `amount` is a whole-riyal copy
  // and comparing it against a total that carries halalas is how an invoice became unsettleable.
  const billedMinor = invoices.reduce((n, i) => n + (i.totalMinor ?? i.amount * 100), 0);
  const receivedMinor = payments.reduce((n, p) => n + (p.amountMinor ?? p.amount * 100), 0);

  /**
   * THE BILL THIS GATE IS ACTUALLY ABOUT.
   *
   * Everything above is the client's ACCOUNT: twenty invoices, twenty receipts, two totals. For
   * "approve once the 50% advance is in" that is the wrong question answered thoroughly — a client
   * with four other invoices running shows a healthy-looking "received" while the advance this gate
   * turns on has not arrived at all. The approver then does the subtraction themselves, which is the
   * arithmetic a gate exists to stop being done from memory.
   *
   * So the stage invoice is named and reconciled on its own. No new field anywhere: the case already
   * carries `quotationId`, delivery put it there, and the stage invoices point back at the quotation
   * — which is how /stages answers the same question for the quotation drawer.
   *
   * The EARLIEST UNSETTLED stage, not the first raised: later stages are billed as the work reaches
   * them, and the one a gate is waiting on is the one still short. Everything settled means the gate
   * has nothing to wait for, and says so.
   */
  const quotationId = String((inst.variables as any)?.quotationId ?? "");
  let advance: any = null;
  if (quotationId) {
    const staged = await prisma.invoice.findMany({
      where: { quotationId, NOT: { status: "void" } },
      orderBy: [{ milestoneIndex: "asc" }, { number: "asc" }],
      select: { id: true, number: true, status: true, date: true, currency: true, amount: true,
                totalMinor: true, milestoneIndex: true, milestoneLabel: true },
    });
    if (staged.length) {
      const sums = await prisma.payment.groupBy({
        by: ["invoiceId"],
        where: { invoiceId: { in: staged.map(i => i.id) } },
        _sum: { amountMinor: true, amount: true },
      });
      const got = new Map(sums.map(r => [r.invoiceId, (r._sum.amountMinor ?? (r._sum.amount ?? 0) * 100)]));
      const rows = staged.map(i => {
        const dueMinor = i.totalMinor ?? Math.round((Number(i.amount) || 0) * 100);
        const receivedMinor = got.get(i.id) ?? 0;
        return {
          id: i.id, number: i.number, status: i.status, date: i.date,
          label: i.milestoneLabel ?? (i.milestoneIndex == null ? "The whole quotation" : `Stage ${i.milestoneIndex + 1}`),
          dueMinor, receivedMinor,
          shortMinor: Math.max(0, dueMinor - receivedMinor),
          settled: receivedMinor >= dueMinor,
        };
      });
      const waiting = rows.find(r => !r.settled) ?? null;
      advance = {
        currency: staged[0].currency ?? "SAR",
        stages: rows,
        // What the gate is waiting on, already subtracted. Null when every stage raised so far is
        // settled, which is a different answer from "short by zero".
        waitingOn: waiting,
        allSettled: !waiting,
      };
    }
  }

  /**
   * MONEY THAT IS IN THE BANK AND NOT ON AN INVOICE.
   *
   * The case this gate is waiting on may already be funded — the transfer arrived and nobody has
   * matched it yet. Without this the approver reads "received SAR 0.00", concludes the client has
   * not paid, and chases somebody who paid last week.
   *
   * BANK LINES, not a parallel allocation of our own. A receipt in this system is attached to an
   * invoice when it is created, so an "unallocated receipt" does not exist; unmatched money lives
   * as a BankLine from an uploaded statement, which the bank reconciliation agent proposes matches
   * for and a person confirms. That flow owns the over-payment guard, the audit entry and the
   * decision record, so this only REPORTS — matching stays where it belongs.
   *
   * Money in only (a negative line is a payment out), still open, and bounded: a gate is a decision
   * about the money that just arrived, not a statement.
   */
  const unmatched = await prisma.bankLine.findMany({
    where: { status: { in: ["unmatched", "proposed"] }, amountMinor: { gt: 0 } },
    orderBy: [{ date: "desc" }], take: 50,
    select: { id: true, date: true, description: true, reference: true, amountMinor: true, currency: true, status: true },
  });
  // Named for THIS client. A statement carries every client's money, and the line does not say
  // whose it is — the name or the reference is the only link until somebody matches it, so this
  // asks the narrow question "does this line mention them" rather than guessing at amounts.
  const who = String(inst.clientName ?? "").trim().toLowerCase();
  const mine = who
    ? unmatched.filter(l => `${l.description} ${l.reference ?? ""}`.toLowerCase().includes(who))
    : [];

  res.json({
    clientName: inst.clientName ?? null,
    currency: invoices[0]?.currency ?? "SAR",
    invoices, payments, billedMinor, receivedMinor,
    advance,
    // Only when the gate is actually short — money sitting unmatched against a settled stage is
    // somebody else's problem, and a panel that always has something in it stops being read.
    unmatchedBank: advance && !advance.allSettled ? mine : [],
  });
});

/**
 * The client's login for the authority this step is done at.
 *
 * Never returns the password. It answers "is there one, and which" so the officer stops hunting
 * through the vault by client and guessing from labels; revealing the secret still goes through
 * /api/credentials/:id/reveal with its own admin-only gate, its human check and its audit entry.
 * Widening who may SEE a client's government login is a security decision, not a convenience one,
 * so this deliberately does not do it — a PRO officer learns the credential exists and who to ask.
 */
R.get("/tasks/:id/credential", requireAuth, requireStaff, async (req, res) => {
  const a = (req as any).auth;
  const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
  if (!task) return res.status(404).json({ error: "Task not found" });
  if (!task.govCenter) return res.json({ portal: null, found: false });

  const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId }, select: { companyId: true, variables: true } });
  if (!inst?.companyId) return res.json({ portal: task.govCenter, found: false, reason: "This run is not attached to a client, so there is no vault to look in." });

  /**
   * WHICH LOGIN, when a client has several for one portal.
   *
   * Each CR has its own Qiwa, Muqeem and GOSI registration, usually under a different Nafath
   * holder, so a client with three establishments has three Qiwa logins that are not
   * interchangeable. This used to be `findFirst` — one of them, in whatever order the database
   * felt like, with nothing on screen saying the others existed. The wrong login on a government
   * portal is a failed submission and sometimes a lockout.
   *
   * The run usually knows which CR it is about: `establishmentId` is already on its variables and
   * is what the duplicate-run guard reads. So the step's own CR wins; a login filed against the
   * client as a whole (NULL) is the fallback, because that is what a main-CR or non-per-CR portal
   * looks like. Only when neither narrows it to one does this refuse to choose — and then it says
   * so and hands the officer the list, which is the one honest answer.
   */
  const vars: any = (inst.variables && typeof inst.variables === "object") ? inst.variables : {};
  const runCr = vars.establishmentId ? String(vars.establishmentId) : null;
  const all = await prisma.siteCredential.findMany({
    where: { companyId: inst.companyId, govCenter: task.govCenter },
    select: { id: true, label: true, url: true, username: true, nafath: true, nafathId: true, establishmentId: true,
              establishment: { select: { crNumber: true, name: true } } },
    orderBy: { label: "asc" },
  });
  const forThisCr = runCr ? all.filter(c => c.establishmentId === runCr) : [];
  const clientWide = all.filter(c => !c.establishmentId);
  const shortlist = forThisCr.length ? forThisCr : (clientWide.length ? clientWide : all);
  const cred = shortlist.length === 1 ? shortlist[0] : null;

  // WHAT MAKES TWO OF THESE DIFFERENT, which is the whole point of handing over a list.
  //
  // The CR separates them when there is one. When there is not - two logins filed against the
  // client as a whole, or a client with a single CR - the discriminator is whose login it is: the
  // username, or on a Nafath login the national ID, because a Nafath row has no username and the
  // label is the portal's own name on every row for that portal. Without these the list was two
  // identical lines, which leaves the officer no better off than the arbitrary pick it replaced.
  //
  // `url` rides along so a login the officer has just identified can be used in place, instead of
  // sending them to the vault to find the row they already have on screen.
  // Who may open the password on this panel — the same three the reveal route itself admits. A hint
  // for the UI, not the gate: the server still decides when the button is pressed.
  const CAN_REVEAL = ["super_admin", "admin", "pro_officer"];
  const asChoice = (c: typeof all[number]) => ({
    id: c.id, label: c.label, username: c.username, nafath: c.nafath, nafathId: c.nafathId, url: c.url,
    cr: c.establishment ? [c.establishment.crNumber, c.establishment.name].filter(Boolean).join(" · ") : "the client as a whole",
  });

  if (!all.length) return res.json({ portal: task.govCenter, found: false, licence: await portalLicence(inst.companyId, task.govCenter), reason: `No ${task.govCenter} login is in this client's vault yet.` });

  if (!cred) return res.json({
    portal: task.govCenter, found: false, ambiguous: true,
    choices: shortlist.map(asChoice),
    // The picked choice renders as the found panel, reveal and all, so it needs the same answer.
    canReveal: CAN_REVEAL.includes(String(a?.role ?? "")),
    licence: await portalLicence(inst.companyId, task.govCenter),
    reason: `${shortlist.length} ${task.govCenter} logins are on file for this client${runCr ? " and this CR" : ""}. Pick the one this step is for — they are different registrations, not copies.`,
  });

  const canReveal = CAN_REVEAL.includes(String(a?.role ?? ""));
  // The CR is named on the panel even when there is only one login: "which account am I in" is the
  // question an officer asks after a submission goes to the wrong establishment, and by then the
  // answer is expensive.
  const { establishment, establishmentId, ...rest } = cred;
  res.json({
    portal: task.govCenter, found: true, ...rest,
    cr: establishment ? [establishment.crNumber, establishment.name].filter(Boolean).join(" · ") : null,
    alternatives: all.length - 1,
    licence: await portalLicence(inst.companyId, task.govCenter), canReveal,
  });
});

/**
 * The client's licence to use this portal, if the firm tracks one.
 *
 * A login and the right to use it are different things, and only one of them expires: the password
 * keeps working right up until the licence behind it lapses, at which point the officer discovers it
 * by failing to sign in, halfway through a step with an SLA running on it. So the answer is fetched
 * beside the credential and shown before the work starts, not after.
 *
 * The licence is an ordinary Document of a type flagged `portalLicence`, which is what gives it an
 * expiry the scheduler already recomputes, a place in Compliance and Renewals, reminders, a renewal
 * workflow and a fee recorded against it. Nothing here re-implements any of that; it only reads the
 * state the document already carries.
 *
 * Superseded rows are excluded for the same reason every other reader excludes them: the renewed
 * licence is the one that governs, and the old one is history.
 */
async function portalLicence(companyId: string, govCenter: string) {
  const types = await prisma.documentType.findMany({
    where: { portalLicence: true, retired: false, authority: govCenter },
    select: { name: true, leadDays: true },
  });
  if (!types.length) return null; // the firm does not track a licence for this authority

  const lead = Math.max(...types.map(t => t.leadDays ?? 30));
  const docs = await prisma.document.findMany({
    where: { companyId, supersededAt: null, docType: { in: types.map(t => t.name) } },
    select: { id: true, docType: true, expiryDate: true, status: true, daysLeft: true },
  });
  if (!docs.length) return { tracked: true, found: false, type: types[0].name };

  // The one that expires first: a client with two licences for an authority is only as covered as
  // its earliest lapse.
  const soonest = docs.slice().sort((x, y) => {
    const a2 = x.expiryDate ? Date.parse(x.expiryDate) : Infinity;
    const b2 = y.expiryDate ? Date.parse(y.expiryDate) : Infinity;
    return a2 - b2;
  })[0];

  const days = soonest.expiryDate ? Math.round((Date.parse(soonest.expiryDate) - Date.now()) / 86400000) : null;
  return {
    tracked: true, found: true, id: soonest.id, type: soonest.docType,
    expiryDate: soonest.expiryDate, days,
    // Expired is the only state worth interrupting someone for; expiring is worth saying quietly.
    state: days == null ? "unknown" : days < 0 ? "expired" : days <= lead ? "expiring" : "valid",
    count: docs.length,
  };
}

R.get("/tasks", requireAuth, requireStaff, async (req, res) => {
  const where: any = {};
  if (req.query.instanceId) where.instanceId = String(req.query.instanceId);
  res.json(await prisma.workflowTask.findMany({ where, orderBy: { id: "desc" } }));
});
/**
 * MAY THIS PERSON ACT ON THIS STEP — the one answer, asked in two places.
 *
 * It was the same expression written out twice, in the checklist route and the complete route. Two
 * copies of a permission check is one copy that eventually stops matching the other, and the half
 * that gets forgotten is always the one nobody is testing.
 *
 * The rungs, narrowest first:
 *   · an admin, who moves anything
 *   · the role the step names, which is how templates address work
 *   · the person the step names
 *   · nobody named at all — a step in the open pool
 *   · A TEAM LEAD, for a step belonging to one of THEIR OWN people.
 *
 * That last rung is new, and it is deliberately not "a lead may approve anything". It requires the
 * step to sit with somebody in their team, which means a lead approving work is always approving
 * SOMEBODY ELSE'S — the second pair of eyes an approval step exists to be. A lead cannot use it to
 * reach a step assigned to a person in another team, and it grants nothing at all on their own
 * steps, where they already stood or did not on the rungs above.
 */
// Exported for the client-team probe. `pickAssignee` returns null for a client with no named
// officer, and the reason that is safe rather than lost work is THIS function's second rung: every
// holder of the step's role may act on it. That claim is load-bearing, so it is asserted rather
// than believed.
export async function mayActOnTask(
  a: { sub?: string; role?: string },
  me: { name?: string | null } | null,
  task: { assigneeRole: string | null; assignee: string | null; assigneeId: string | null },
): Promise<boolean> {
  if (a.role === "admin" || a.role === "super_admin") return true;
  if (task.assigneeRole && task.assigneeRole === a.role) return true;
  if (task.assignee && me?.name && task.assignee === me.name) return true;
  if (!task.assigneeRole && !task.assignee) return true;

  if (!task.assigneeId || task.assigneeId === a.sub) return false;

  // A LEAD MAY COVER THEIR TEAM'S WORK — NOT ANOTHER DISCIPLINE'S.
  //
  // This rung exists so a lead can act on a step sitting with somebody in their team. It was not
  // scoped by role, so a PRO officer leading a team that includes the accountant could complete
  // Payroll & WPS Setup: the officer running the government transactions also certifying the bank
  // details, the WPS registration and the GOSI number. That is the segregation this step exists to
  // create, undone. The same officer was refused the IT and HR steps, which is what made the hole
  // look arbitrary rather than structural — those assignees simply were not in his team.
  //
  // Covering is now limited to steps that call for the lead's OWN role. A lead can take over their
  // accountant's accounting; they cannot become the accountant.
  if (task.assigneeRole && task.assigneeRole !== a.role) return false;

  const { visibleUserIds } = await import("./visibility.js");
  const vis = await visibleUserIds(a);
  return vis.scope === "team" && !!vis.ids && vis.ids.includes(task.assigneeId);
}

/**
 * SAVE WHAT HAS BEEN TYPED, WITHOUT FINISHING THE STEP.
 *
 * A step's answers used to live in the browser until Complete. That is fine for one field and wrong
 * for a run of four, which is what the sheet now offers: the work permit term is known today, the
 * Jawazat receipt arrives on Tuesday and the violations check after that. One refresh in between and
 * the lot was gone, with nothing on the server to show anyone had started.
 *
 * ONE BAG FOR THE WHOLE RUN, kept on the FIRST step — the later steps' tasks do not exist yet (the
 * engine creates each one as the one before it finishes), so there is nowhere else to put their
 * answers. Same shape the completion body posts, `{ [var]: value }`.
 *
 * IT IS NOT A RECORD OF ANYTHING. No rule reads it, no document is written from it, nothing is
 * validated — a draft is allowed to be half-answered and contradictory, that is what makes it a
 * draft. It is deleted the moment the step is completed. The gate that matters still sits on
 * completion, where it always did.
 *
 * Same permission as completing: whoever may do the step may save against it.
 */
R.post("/tasks/:id/draft", requireAuth, requireStaff, async (req, res) => {
  try {
    const a = (req as any).auth;
    const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (task.status !== "active") return res.status(409).json({ error: "This step is already finished." });
    const me = await prisma.user.findUnique({ where: { id: a.sub } });
    if (!(await mayActOnTask(a, me, task))) return res.status(403).json({ error: "This step is assigned to another role" });

    const answers = req.body?.answers;
    if (answers !== null && (typeof answers !== "object" || Array.isArray(answers))) {
      return res.status(400).json({ error: "answers must be an object of { variable: value }" });
    }
    // Replaces rather than merges: the form posts everything it is holding, so a merge would make a
    // cleared field impossible to clear. `null` is how the sheet discards a draft outright.
    const empty = !answers || !Object.keys(answers).length;
    const savedAt = empty ? null : nowISO();
    await prisma.workflowTask.update({
      where: { id: task.id },
      data: { draftAnswers: empty ? Prisma.DbNull : answers, draftSavedAt: savedAt },
    });
    res.json({ ok: true, savedAt });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

// Update a task's checklist state WITHOUT changing status (partial save + per-item receive/verify/reject).
R.post("/tasks/:id/checklist", requireAuth, requireStaff, async (req, res) => {
  try {
    const a = (req as any).auth;
    const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (task.status !== "active") return res.status(400).json({ error: "This step is already completed" });
    const me = await prisma.user.findUnique({ where: { id: a.sub } });
    const isAdmin = a.role === "admin" || a.role === "super_admin";
    const allowed = await mayActOnTask(a, me, task);
    if (!allowed) return res.status(403).json({ error: "This step is assigned to another role" });
    const { checklistState, itemKey, action, note, fileRef } = req.body ?? {};
    const state = effectiveState(task);
    const logItem = (act: string, detail: string) => prisma.workflowLog.create({ data: { instanceId: task.instanceId, nodeId: task.nodeId, action: act, detail, actor: me?.name ?? a.sub, at: nowISO() } });
    if (itemKey && action) {
      const s = { ...(state[itemKey] || {}) };
      if (fileRef !== undefined) s.fileRef = fileRef; // reference/receipt no. or file id (upload UI later)
      if (action === "receive") { s.received = true; s.rejected = false; if (note !== undefined) s.note = note; await logItem("checklist.item.received", `${itemKey}${s.fileRef ? ` · ref ${s.fileRef}` : ""}`); }
      else if (action === "unreceive") { s.received = false; s.verified = false; await logItem("checklist.item.unreceived", itemKey); }
      else if (action === "verify") { s.received = true; s.verified = true; s.rejected = false; await logItem("checklist.item.verified", itemKey); }
      // A rejection is its own state. The server only cleared received/verified, so a document that
      // was TURNED DOWN was indistinguishable from one that never arrived — the client UI showed a
      // rejected badge from local state that vanished on reload, and nothing downstream could act on it.
      else if (action === "reject") { s.received = false; s.verified = false; s.rejected = true; if (note !== undefined) s.note = note; await logItem("checklist.item.rejected", `${itemKey}${note ? ` — ${note}` : ""}`); }
      else if (action === "note") { if (note !== undefined) s.note = note; }
      state[itemKey] = s;
    } else if (checklistState && typeof checklistState === "object") {
      Object.assign(state, checklistState); // bulk partial save
    }
    const updated = await prisma.workflowTask.update({ where: { id: task.id }, data: { checklistState: state } });

    // Surface the block on the task that carries this run, so it stops reading "To do" while its
    // step cannot advance. Derived from the whole checklist, never from the one item just touched:
    // un-rejecting the last outstanding document has to clear the flag as well as set it.
    try {
      const items = normalizeItems(task.checklist);
      const rejected = items.filter(it => it.required && (state as any)[it.key]?.rejected)
        .map(it => it.label || it.key);
      const linked = await prisma.task.findFirst({ where: { workflowInstanceId: task.instanceId, NOT: { status: "done" } } });
      if (linked) {
        const blockedBy = rejected.length
          ? { reason: `Rejected: ${rejected.join(", ")}`, stepId: task.id, at: nowISO() }
          : null;
        const had = !!(linked as any).blockedBy;
        if (rejected.length || had) {
          await prisma.task.update({ where: { id: linked.id }, data: { blockedBy: blockedBy as any } });
        }
      }
    } catch { /* the checklist write already succeeded; the flag is a convenience, not the record */ }

    res.json(updated);
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
R.post("/tasks/:id/complete", requireAuth, requireStaff, async (req, res) => {
  try {
    const a = (req as any).auth;
    const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ error: "Task not found" });
    const me = await prisma.user.findUnique({ where: { id: a.sub } });
    const isAdmin = a.role === "admin" || a.role === "super_admin";
    const allowed = await mayActOnTask(a, me, task);
    if (!allowed) return res.status(403).json({ error: "This step is assigned to another role" });
    const { outcome, checklist, checklistState, variables } = req.body ?? {};
    // #2/#3 completion gating (tasks only — approvals branch on approve/reject): every REQUIRED item must be
    // received (and verified when requireVerification). Enforced server-side even if the UI is bypassed.
    const gate = await applyChecklistGate(task, checklistState);
    if (gate) return res.status(400).json({ error: gate });
    // actorId is what the segregation guard compares; actor stays the display name everything else
    // already reads. Never let this call omit the id — that is the identity the control runs on.
    const inst = await completeTask(req.params.id, { actor: me?.name ?? a.sub, actorId: a.sub, outcome, checklist, variables });
    await logAudit({ action: "workflow.task_complete", actorId: a.sub, target: `${task.title} (${task.id})`, detail: outcome ?? undefined });
    /**
     * WHAT THE SCREEN SHOULD OFFER NEXT.
     *
     * A step that just created a dozen government logins is the one moment somebody wants the
     * credential sheet — before the officer closes the case and the next person has to go looking.
     * The step says so in its own config and the response carries it, so the console asks rather
     * than the officer remembering. Declining changes nothing: the run has already moved on.
     */
    const offer = inst ? String((await prisma.workflowTemplate.findUnique({ where: { id: inst.templateId }, select: { graph: true } })
      .then(t => (t?.graph as any)?.nodes?.find((n: any) => n.id === task.nodeId)?.config?.offerAfterComplete)
      .catch(() => null)) ?? "") : "";
    res.json(offer && inst ? { ...(inst as any), offerAfterComplete: offer, companyId: inst.companyId } : inst);
  } catch (e: any) {
    // `fields` rides along only on a cross-field refusal, and the console uses it to mark the boxes
    // in question. Every other failure keeps the plain shape it has always had.
    res.status(400).json({ error: e.message, ...(e.fields ? { fields: e.fields, rules: e.rules } : {}) });
  }
});
/**
 * THE RUN OF STEPS ONE PERSON CAN DO WITHOUT PUTTING THE FILE DOWN.
 *
 * An Iqama renewal is four task nodes in a row — the permit, the Jawazat payment, the violations
 * check, the renewal itself — every one of them the same officer's, with nothing between them that
 * anybody else decides. They were four separate visits to the same sheet because the engine creates
 * each task only when the one before it finishes, so the form could only ever show one.
 *
 * This walks forward from a task's node and returns the nodes that follow it WHILE ALL OF THIS
 * HOLDS, stopping at the first that does not:
 *
 *   · exactly one way out of the current node — a decision or a split is somebody choosing, and a
 *     form cannot ask for answers to a branch that has not been taken yet
 *   · the next node is a plain `task` — an approval belongs to a second person by design (the
 *     engine's own segregation rule), and an automatic node has nobody to ask
 *   · it is assigned the same way — same role, or the same named person
 *   · it has no checklist — documents are received and verified one at a time, against a step that
 *     is open; collecting five steps' worth of uploads in one form is a different screen
 *   · nothing loops back to it from further on — a rework wire means this node can be reached more
 *     than once, and "fill it in now" would be answering the wrong visit
 *
 * The cap is there because this is a form, not a batch tool: past half a dozen steps the officer is
 * no longer looking at one piece of work.
 */
const CHAIN_MAX = 6;

export function stepChain(g: Graph, fromNodeId: string): Node[] {
  const start = getNode(g, fromNodeId);
  if (!start) return [];
  const out: Node[] = [];
  let cur = start;
  while (out.length < CHAIN_MAX) {
    const edges = outEdges(g, cur.id);
    if (edges.length !== 1) break;
    const next = getNode(g, edges[0].to);
    if (!next || next.type !== "task") break;
    // A node anything else also points at can be arrived at twice — a rework loop's target. Its
    // turn is whichever visit it is on, and this form would be answering for the wrong one.
    if (inDegree(g, next.id) !== 1) break;
    const a = (cur.config ?? {}) as any, b = (next.config ?? {}) as any;
    if (String(b.assigneeRole ?? "") !== String(a.assigneeRole ?? "")) break;
    if (String(b.assignee ?? "") !== String(a.assignee ?? "")) break;
    /**
     * A STEP CAN ASK FOR A SCREEN OF ITS OWN.
     *
     * Chaining is right for four short steps that are one visit to one file. It is wrong for a
     * step that is a form in itself: the acquisition KYC asks for every owner, manager and
     * beneficial owner, and folding it under the partners step gave the officer one sheet with
     * two headings, two sets of required rows, and a Complete button that refused until both were
     * done. The step before it could no longer be finished on its own.
     *
     * Set on the NODE, so it is a property of that piece of work rather than a rule about
     * workflows in general — every other chain in the product is unaffected.
     */
    if ((b as any).ownScreen) break;
    // DOCUMENTS NO LONGER END IT. They used to, because a document is received against a task and
    // the later steps' tasks do not exist yet — so there was nowhere to put a tick. The form holds
    // them instead and `complete-chain` writes each step's ticks onto its task at the moment the
    // engine creates it, which is the only moment the row is there to write to. Without this a
    // Business Setup officer could never see more than one step at a time: almost every step
    // between two gates collects something.
    out.push(next);
    cur = next;
  }
  return out;
}

/**
 * What the sheet needs to draw the rest of the run: each following step's id, title, brief and the
 * questions it will ask. Captures are resolved the same way the engine resolves them when it
 * creates the task, so the form shows the fields the step will actually carry.
 */
R.get("/tasks/:id/chain", requireAuth, requireStaff, async (req, res) => {
  try {
    const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ error: "Task not found" });
    const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId } });
    const tpl = inst ? await prisma.workflowTemplate.findUnique({ where: { id: inst.templateId } }) : null;
    if (!tpl || !task.nodeId) return res.json({ steps: [] });
    const g = asGraph(tpl.graph);
    const vars = ((inst as any)?.variables ?? {}) as Record<string, any>;
    const steps = [];
    for (const n of stepChain(g, task.nodeId)) {
      steps.push({
        nodeId: n.id,
        title: n.label ?? n.id,
        instructions: (n.config as any)?.instructions ?? "",
        slaHours: (n.config as any)?.slaHours ?? null,
        captures: (await resolveCaptures(n.config, vars)) ?? [],
        // Resolved the same way the engine resolves them when it creates the task — a dynamic rule
        // or a service's own list, not just the node's static array — so the form collects exactly
        // what the step will ask for and the ticks line up when they are written.
        checklist: (await resolveChecklist(n.config, vars)) ?? [],
        requireVerification: !!(n.config as any)?.requireVerification,
      });
    }
    res.json({ steps });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/**
 * COMPLETE A RUN OF STEPS IN ONE PRESS.
 *
 * Done on the server, not as a loop in the browser, for one reason that matters: each step's task
 * does not exist until the step before it finishes, so a browser loop would be completing a task,
 * re-reading the run, hoping the next one has appeared, and guessing which of several live tasks is
 * the one it meant. Here the next task is whatever the engine just created against the node we are
 * expecting, and if that is not what appeared, the run stops.
 *
 * STOPS AT THE FIRST REFUSAL AND SAYS WHERE. Everything already completed stays completed — this is
 * a sequence of real state changes, not a transaction, and pretending otherwise by rolling back
 * would undo work the engine has already acted on (documents filed, renewals started, a CR
 * adopted). The response names the step that stopped it and why, and the sheet reopens there.
 */
R.post("/tasks/:id/complete-chain", requireAuth, requireStaff, async (req, res) => {
  const a = (req as any).auth;
  const done: string[] = [];
  try {
    const first = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!first) return res.status(404).json({ error: "Task not found" });
    const me = await prisma.user.findUnique({ where: { id: a.sub } });
    if (!(await mayActOnTask(a, me, first))) return res.status(403).json({ error: "This step is assigned to another role" });

    const body = req.body ?? {};
    const rest: Array<{ nodeId: string; variables?: any; checklistState?: any }> = Array.isArray(body.steps) ? body.steps : [];
    const inst0 = await prisma.workflowInstance.findUnique({ where: { id: first.instanceId } });
    const tpl = inst0 ? await prisma.workflowTemplate.findUnique({ where: { id: inst0.templateId } }) : null;
    // The browser's list is checked against the graph rather than trusted: a stale sheet naming a
    // step that is no longer next must not drive the engine somewhere it was not going.
    const allowed = (tpl && first.nodeId) ? stepChain(asGraph(tpl.graph), first.nodeId).map(n => n.id) : [];
    for (const [i, s] of rest.entries()) {
      if (allowed[i] !== s.nodeId) {
        return res.status(409).json({
          error: "This run has moved on since the form was opened — reopen the step and try again.",
          expected: allowed, got: rest.map(x => x.nodeId),
        });
      }
    }

    const gate0 = await applyChecklistGate(first, body.checklistState);
    if (gate0) return res.status(400).json({ error: gate0, completed: [] });
    let inst = await completeTask(first.id, { actor: me?.name ?? a.sub, actorId: a.sub, outcome: body.outcome, checklist: body.checklist, variables: body.variables });
    await logAudit({ action: "workflow.task_complete", actorId: a.sub, target: `${first.title} (${first.id})` });
    done.push(first.title);

    for (const step of rest) {
      const next = await prisma.workflowTask.findFirst({
        where: { instanceId: first.instanceId, nodeId: step.nodeId, status: "active" },
        orderBy: { createdAt: "desc" },
      });
      if (!next) {
        return res.status(409).json({ error: `"${step.nodeId}" did not open — the run went a different way. The steps before it are done.`, completed: done, instance: inst });
      }
      if (!(await mayActOnTask(a, me, next))) {
        return res.status(403).json({ error: `"${next.title}" is assigned to another role, so it was left open.`, completed: done, instance: inst });
      }
      /**
       * THE TICKS, WRITTEN AT THE ONLY MOMENT THERE IS A ROW TO WRITE THEM TO.
       *
       * A document is received against a TASK, and this task came into existence a line ago — so
       * the form has been holding its ticks since before it existed. They go on now, before the
       * step is completed, because completion is what checks them: `checklistSatisfied` reads
       * `checklistState`, and an empty one would refuse a step whose documents the officer has in
       * front of them.
       *
       * MERGED, not replaced. `preTickFromRequest` may already have ticked items the client
       * uploaded through the portal, and overwriting that would discard a real receipt and its
       * file reference in favour of a box nobody touched.
       */
      const gateN = await applyChecklistGate(next, step.checklistState);
      if (gateN) return res.status(400).json({ error: `${gateN} The steps before it are done.`, completed: done, instance: inst });
      inst = await completeTask(next.id, { actor: me?.name ?? a.sub, actorId: a.sub, variables: step.variables });
      await logAudit({ action: "workflow.task_complete", actorId: a.sub, target: `${next.title} (${next.id})`, detail: "completed as part of a run" });
      done.push(next.title);
    }
    res.json({ instance: inst, completed: done });
  } catch (e: any) {
    // The steps already finished are reported with the failure: "it did not work" would be untrue,
    // and the officer needs to know where in the run they now are.
    res.status(400).json({ error: e.message, completed: done, ...(e.fields ? { fields: e.fields, rules: e.rules } : {}) });
  }
});

/**
 * WHERE EACH RULE IS ACTUALLY USED — one answer, two readers.
 *
 * The delete guard and the rules screen both need this. Computing it twice is how the screen ends up
 * saying "not used anywhere" about a rule the guard then refuses to delete, so it is written once and
 * both call it. Returns a Map of ruleId → plain sentences, already in the words a person would use.
 */
async function checklistRuleUsage(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const add = (id: string, what: string) => out.set(id, [...(out.get(id) ?? []), what]);

  for (const st of await prisma.pipelineStage.findMany({ where: { checklistRuleId: { not: null }, retired: false }, select: { name: true, country: true, checklistRuleId: true } })) {
    add(String(st.checklistRuleId), `Pipeline stage "${st.name}"${st.country ? ` · ${st.country}` : ""}`);
  }
  for (const t of await prisma.workflowTemplate.findMany({ select: { name: true, graph: true } })) {
    for (const n of (((t.graph as any)?.nodes ?? []) as any[])) {
      const id = String(n?.config?.checklistRuleId ?? "").trim();
      if (id) add(id, `Workflow "${t.name}" → step "${n.label ?? n.id}"`);
    }
  }
  return out;
}

// Checklist rules (dynamic per-client document sets) CRUD — admin/super_admin for writes.
R.get("/checklist-rules", requireAuth, requireStaff, async (_req, res) => {
  const [rules, usage] = await Promise.all([
    prisma.checklistRule.findMany({ orderBy: { name: "asc" } }),
    checklistRuleUsage(),
  ]);
  // `usedBy` travels with the rule so the screen can say what a change will affect BEFORE somebody
  // makes it — the delete guard already knew this and only ever said so at the moment of refusal.
  res.json(rules.map(r => ({ ...r, usedBy: usage.get(r.id) ?? [] })));
});
R.post("/checklist-rules", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const { name, rows, country } = req.body ?? {};
    if (!name) return res.status(400).json({ error: "Name required" });
    // COUNTRY, defaulted rather than left null. A rule with no country appears in every country's
    // pickers — the exact problem the column was added to solve — and it cannot travel in a pack.
    const c = String(country ?? "").trim().toUpperCase() || (await homeCountry());
    res.status(201).json(await prisma.checklistRule.create({ data: { name: String(name), country: c, rows: rows ?? [] } }));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
R.put("/checklist-rules/:id", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const { name, rows, country } = req.body ?? {};
    const data: any = {};
    if (name !== undefined) data.name = name;
    if (rows !== undefined) data.rows = rows;
    if (country !== undefined) data.country = String(country ?? "").trim().toUpperCase() || null;
    // Editing a pack-installed rule marks it modified, so an upgrade shows a diff instead of
    // silently overwriting somebody's changes — the same contract every other packable row has.
    data.packModified = true;
    res.json(await prisma.checklistRule.update({ where: { id: req.params.id }, data }));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
R.delete("/checklist-rules/:id", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    // WHO IS STILL POINTING AT IT. A rule can be named by a pipeline stage and by any number of
    // workflow steps; deleting it leaves those pointing at nothing, and a step whose checklist
    // silently became empty is the kind of failure nobody notices until an audit.
    const id = req.params.id;
    const used = (await checklistRuleUsage()).get(id) ?? [];
    if (used.length) {
      return res.status(409).json({ error: `Still in use by ${used.join(", ")}. Point those somewhere else first.`, usedBy: used });
    }
    await prisma.checklistRule.delete({ where: { id } });
    res.status(204).end();
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
/**
 * Who is still pointing at a field set. Same job as checklistRuleUsage, and it exists for the same
 * reason: the screen should be able to say what a change will affect BEFORE somebody makes it,
 * rather than only at the moment a delete is refused.
 */
async function fieldSetUsage(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const t of await prisma.workflowTemplate.findMany({ select: { name: true, graph: true } })) {
    for (const n of (((t.graph as any)?.nodes ?? []) as any[])) {
      const id = String(n?.config?.captureRuleId ?? "").trim();
      if (id) out.set(id, [...(out.get(id) ?? []), `Workflow "${t.name}" → step "${n.label ?? n.id}"`]);
    }
  }
  return out;
}

// Field sets (what a step records) CRUD — admin/super_admin for writes, mirroring checklist rules.
R.get("/field-sets", requireAuth, requireStaff, async (_req, res) => {
  const [sets, usage] = await Promise.all([
    prisma.fieldSet.findMany({ where: { retired: false }, orderBy: { name: "asc" } }),
    fieldSetUsage(),
  ]);
  res.json(sets.map(r => ({ ...r, usedBy: usage.get(r.id) ?? [] })));
});
R.post("/field-sets", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const { name, rows, country, rules } = req.body ?? {};
    if (!name) return res.status(400).json({ error: "Name required" });
    // Defaulted rather than left null, for the same reason a checklist rule is: a set with no
    // country shows up in every market's pickers and cannot travel in a pack.
    const c = String(country ?? "").trim().toUpperCase() || (await homeCountry());
    res.status(201).json(await prisma.fieldSet.create({ data: { name: String(name), country: c, rows: normalizeRows(rows) as any, rules: normalizeSetRules(rules) as any } }));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
R.put("/field-sets/:id", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const { name, rows, country, rules } = req.body ?? {};
    const data: any = {};
    if (name !== undefined) data.name = name;
    if (rows !== undefined) data.rows = normalizeRows(rows);
    if (rules !== undefined) data.rules = normalizeSetRules(rules);
    if (country !== undefined) data.country = String(country ?? "").trim().toUpperCase() || null;
    data.packModified = true;
    res.json(await prisma.fieldSet.update({ where: { id: req.params.id }, data }));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
R.delete("/field-sets/:id", requireAuth, requireStaff, requireWriteRole, async (req, res) => {
  try {
    const id = req.params.id;
    const used = (await fieldSetUsage()).get(id) ?? [];
    // A step whose fields silently became empty is completable by pressing the button, which is how
    // a run reaches the end with nothing recorded on it. Refuse, and name what to fix first.
    if (used.length) return res.status(409).json({ error: `Still in use by ${used.join(", ")}. Point those somewhere else first.`, usedBy: used });
    await prisma.fieldSet.delete({ where: { id } });
    res.status(204).end();
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/**
 * A rule is kept only if it can ever DO anything: it must say which field it constrains, or it is a
 * sentence that reads like validation and enforces nothing. The `when` half is optional — a rule with
 * no condition applies always, which is how "this field must be present" is written.
 */
function normalizeSetRules(raw: unknown): any[] {
  if (!Array.isArray(raw)) return [];
  const half = (h: any) => (h && String(h.var ?? "").trim()
    ? { var: String(h.var).trim(), op: String(h.op ?? "eq").trim() || "eq", value: h.value ?? "" }
    : undefined);
  return (raw as any[])
    .map(r => ({ when: half(r?.when), then: half(r?.then), message: String(r?.message ?? "").trim() }))
    .filter(r => !!r.then);
}

/** Rows in, rows out, with every field put through one definition of what a field is. */
function normalizeRows(raw: unknown): any[] {
  if (!Array.isArray(raw)) return [];
  return (raw as any[]).map(r => ({
    conditions: Array.isArray(r?.conditions) ? r.conditions : [],
    fields: normalizeFields(r?.fields),
  }));
}

// Delegate a workflow step to a specific person (admin only). Clears the role gate so the named person owns it.
/**
 * MAY THIS PERSON HAND WORK TO THAT ONE? One rule, because there are now two callers.
 *
 * Admins move anything. Below that it is the team-lead rung: whoever leads a team handing work to
 * one of their own people. BOTH ENDS are checked — the target must be in their team, and the work
 * must be unassigned or already on one of their team. A lead cannot pull work off somebody outside
 * it, however good their reasons, because the person losing it answers to a different lead.
 *
 * Handing to YOURSELF is not delegation; it is claiming, which has its own narrower rule at the
 * step route and does not apply to a whole task.
 *
 * Lives here rather than beside either caller: the step route and the task route must never answer
 * "who may move this" two different ways, which is precisely how a task came to move to somebody
 * while the step it is the cover sheet for stayed where it was.
 */
export async function mayHandOver(auth: any, targetId: string, currentAssigneeId: string | null | undefined): Promise<boolean> {
  if (auth?.role === "admin" || auth?.role === "super_admin") return true;
  if (!targetId || targetId === auth?.sub) return false;

  /**
   * GIVING AWAY WORK YOU ARE HOLDING YOURSELF.
   *
   * The rule here was admin, or a team lead handing within their team. On a PRO desk that left the
   * commonest hand-off of all impossible: an officer who has picked up a step and cannot finish it
   * — wrong centre, wrong day, off sick, somebody else is already at that ministry — passing it to
   * another officer. With no teams configured it was not merely narrow but total: every non-admin
   * delegation refused, because the team branch can never be true without a team.
   *
   * What the old rule was actually protecting is still protected. The danger in delegation is
   * moving work ONTO or OFF somebody else — dumping a step on a colleague, or pulling one off them
   * — and neither is this. You may only give away a step that is yours right now, and only to
   * active staff, because the name resolves through resolveStaffByName, which refuses anybody
   * disabled, portal-side, or ambiguous. Taking a step off a third party still needs an admin or
   * their own lead, and claiming unassigned role work is its own separate rule.
   *
   * The audit row names you either way, so a step handed on is as traceable as one an admin moved.
   */
  if (currentAssigneeId && currentAssigneeId === auth?.sub) return true;

  const { visibleUserIds } = await import("./visibility.js");
  const vis = await visibleUserIds(auth);
  return vis.scope === "team"
    && !!vis.ids?.includes(targetId)
    && (!currentAssigneeId || !!vis.ids?.includes(currentAssigneeId));
}

R.post("/tasks/:id/reassign", requireAuth, requireStaff, async (req, res) => {
  const a = (req as any).auth;
  const isAdmin = a.role === "admin" || a.role === "super_admin";
  try {
    const { assignee } = req.body ?? {};
    const cur = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!cur) return res.status(404).json({ error: "Step not found" });

    // CLAIMING is not delegating. A step left to a role sits in a shared queue that every holder of
    // that role can see, and taking one out of it is ordinary work — requiring an admin for that
    // would mean nobody could ever pick up their own team's queue. It is allowed only in the one
    // shape that cannot move work onto anybody else:
    //   • the step is currently unclaimed,
    //   • it is queued to a role the caller actually holds,
    //   • and they are assigning it to THEMSELVES.
    // Anything else — moving a step to another person, or off someone who already has it — is
    // delegation and stays admin-only.
    const me = await prisma.user.findUnique({ where: { id: a.sub } });
    const claimingSelf = !!me?.name && assignee === me.name && !cur.assignee && !!cur.assigneeRole && cur.assigneeRole === a.role;

    // A TEAM LEAD MAY DELEGATE WITHIN THEIR TEAM. This is the rung between "claim your own" and
    // "admin moves anything": whoever leads a team (see teams.ts) handing a step to one of their own
    // people. It asks visibility.ts rather than reading membership itself, which is why it kept
    // working unchanged when teams stopped being a pointer on each user and became dated rows.
    // Both ends are checked —
    //   • the TARGET must be in their team (a lead oversees, they do not carry, so handing work to
    //     themselves is not part of the model and is deliberately not allowed here), and
    //   • the step must be UNASSIGNED, or currently on one of their team. A lead cannot pull work
    //     off somebody outside the team, however good their reasons — that stays an admin's call,
    //     because the person losing the step answers to a different lead.
    let leadDelegating = false;
    if (!isAdmin && !claimingSelf && assignee) {
      const target = await resolveStaffByName(assignee);
      if (target) leadDelegating = await mayHandOver(a, target.id, cur.assigneeId);
    }

    if (!isAdmin && !claimingSelf && !leadDelegating) {
      return res.status(403).json({ error: "You can claim unassigned work for your own role, hand on a step you are holding yourself, or hand one to your own team — taking a step off somebody else needs an admin" });
    }

    // A claim keeps assigneeRole so the step still reads as role-owned work; a delegation clears it,
    // because the point of naming a person is to take it out of the role queue entirely.
    // Claiming resolves to the claimer with no lookup — they are signed in. A delegation carries only
    // a name from the form, so it goes through the one bridge that refuses to guess.
    const targetId = claimingSelf && !isAdmin ? a.sub : (await resolveStaffByName(assignee))?.id ?? null;
    const t = await prisma.workflowTask.update({
      where: { id: req.params.id },
      data: claimingSelf && !isAdmin
        ? { assignee, assigneeId: targetId }
        : { assignee: assignee || null, assigneeId: assignee ? targetId : null, assigneeRole: null },
    });
    const verb = claimingSelf && !isAdmin ? "claimed by" : "delegated to";
    await logAudit({ action: claimingSelf && !isAdmin ? "workflow.task_claim" : "workflow.task_reassign", actorId: a.sub, target: `${t.title} (${t.id})`, detail: `→ ${assignee || "unassigned"}` });
    logActivity({ type: "task", message: `Workflow step "${t.title}" ${verb} ${assignee || "unassigned"}` });
    res.json(t);
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/**
 * A STEP AS A SHEET — out to the client, and back in filled.
 *
 * The MISA application asks for nine things, and the answers live with the client, not the
 * officer. Dictated down the phone they arrive as a near-miss of a trade name the Ministry will
 * compare character by character. So the step can be exported as the questions it asks, sent out,
 * filled in and imported back.
 *
 * ONLY WHAT THE STEP ALREADY ASKS. The sheet is built from the task's own captures, so a step
 * edited tomorrow exports tomorrow's questions and nothing has to be kept in step by hand. A file
 * field cannot travel in a spreadsheet and is left out of both directions.
 *
 * THE KEY TRAVELS IN THE SHEET, in a column of its own. Matching on the label would break the
 * moment somebody renamed a field or translated a heading — and the import would then silently
 * drop that answer rather than refusing, which is the worst of the available failures.
 */
const sheetFields = (task: any) =>
  (Array.isArray(task?.captures) ? task.captures : [])
    /**
     * `internal: true` — OUR ANSWER, NOT THEIRS.
     *
     * The sheet is the page a client fills in, and a step mixes their answers with ours: the MISA
     * step asks the client for the capital and the activities, and asks US for the request number
     * we were given and the portal credentials we created. Sent out, those read as questions the
     * client cannot answer, and the portal password reads as a question they should never be
     * asked. The field stays on the step and in the drawer; it just does not travel.
     *
     * Applied in BOTH directions, because this is the one list the export and the import share:
     * a field that cannot go out must not be readable back in from a sheet somebody edited.
     */
    .filter((c: any) => c && c.var && c.internal !== true
      && String(c.type) !== "files" && String(c.type) !== "rows");

/**
 * The TABLES a step asks for — a tab each, see buildStepSheet.
 *
 * Same two exclusions as the fields above, for the same two reasons: what the firm fills in itself
 * is not the client's question, and a file cannot travel in a spreadsheet.
 */
/**
 * The line at the bottom of a table tab — and the one thing on it that is not an answer.
 *
 * Shared by both directions on purpose: the reader skips the row carrying it. Left to a guess,
 * the footnote came back as a manager whose ID was a sentence about spreadsheets.
 */
const ROW_TAB_NOTE = "One row per entry. Add more rows if you need them. The two grey lines are how the answers are read back in — leave them alone.";

const rowFields = (task: any) =>
  (Array.isArray(task?.captures) ? task.captures : [])
    .filter((c: any) => c && c.var && c.internal !== true && String(c.type) === "rows");

export async function buildStepSheet(task: any, answers: Record<string, any>, runTitle = "run") {
  {
    const fields = sheetFields(task);
    if (!fields.length) throw new Error("This step has no questions that can travel in a sheet");

    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    wb.creator = "STIMES PRO";
    const name = String(task.title || "Details");
    // Excel refuses a sheet name over 31 characters or carrying : \ / ? * [ ]
    const ws = wb.addWorksheet(name.replace(/[:\/?*[\]]/g, " ").slice(0, 31));
    ws.columns = [{ width: 46 }, { width: 44 }, { width: 22 }];
    ws.getRow(1).values = ["Field", "Your answer", "Do not edit"];
    ws.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    for (let c = 1; c <= 3; c++) ws.getCell(1, c).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF7C00FF" } };
    fields.forEach((f: any, i: number) => {
      const r = ws.getRow(i + 2);
      const cur = answers[f.var];
      r.values = [
        String(f.label || f.var) + (f.required === false || f.optional === true ? "" : " *"),
        cur == null || typeof cur === "object" ? "" : String(cur),
        String(f.var),
      ];
      r.getCell(2).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFBF8FF" } };
      r.getCell(3).font = { color: { argb: "FFB4AFC4" }, size: 8 };
      // The choices, where there are any — a free-typed "yes " does not match "Yes".
      const opts = Array.isArray(f.options) ? f.options : String(f.options ?? "").split(",").map(x => x.trim()).filter(Boolean);
      if (opts.length) r.getCell(2).dataValidation = { type: "list", allowBlank: true, formulae: [`"${opts.join(",")}"`] };
    });
    const note = ws.getRow(fields.length + 3);
    note.getCell(1).value = "Fill in column B only. The third column is how the answers are read back in — leave it alone.";
    note.getCell(1).font = { italic: true, size: 9, color: { argb: "FF6F6C7A" } };

    /**
     * A TABLE GETS A TAB OF ITS OWN.
     *
     * The CR application asks for every manager named on it — an ID, a mobile, an email, a
     * national address, a date of birth, one row per person. That is most of what the client has
     * to supply, and none of it was on the sheet: a table cannot be a line in a two-column list,
     * so tables were left out of both directions and the sheet quietly asked for four things out
     * of eleven.
     *
     * One worksheet per table, laid out the way a person would: the questions across the top, a
     * row per entry, and spare rows to fill. The two grey rows are how it is read back —
     * the capture in B1 and the column keys in row 3 — for the same reason the main sheet keeps
     * its third column: matching on a heading breaks the moment somebody renames or translates
     * one, and then the import drops that answer silently rather than refusing.
     *
     * FILE COLUMNS ARE LEFT OUT, as they are everywhere else here: a passport scan cannot travel
     * in a spreadsheet, and a column inviting one is a question nobody can answer in this file.
     */
    for (const cap of rowFields(task)) {
      const cols = (Array.isArray(cap.columns) ? cap.columns : [])
        .filter((c: any) => c?.var && String(c.type ?? "") !== "file");
      if (!cols.length) continue;
      const label = String(cap.label || cap.var);
      const rs = wb.addWorksheet(label.replace(/[:\/?*[\]]/g, " ").slice(0, 31));
      rs.columns = cols.map(() => ({ width: 26 }));

      rs.getRow(1).values = [label, String(cap.var)];
      rs.getCell(1, 1).font = { bold: true, size: 12, color: { argb: "FF26074D" } };
      rs.getCell(1, 2).font = { size: 8, color: { argb: "FFB4AFC4" } };

      rs.getRow(2).values = cols.map((c: any) => String(c.label || c.var));
      rs.getRow(2).font = { bold: true, color: { argb: "FFFFFFFF" } };
      for (let i = 1; i <= cols.length; i++) {
        rs.getCell(2, i).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF7C00FF" } };
      }
      rs.getRow(3).values = cols.map((c: any) => String(c.var));
      rs.getRow(3).font = { size: 8, color: { argb: "FFB4AFC4" } };

      // What is already recorded, then blank rows — enough that nobody has to wonder whether more
      // are allowed, and not so many that the tab looks like a form with twenty empty people on it.
      const held: any[] = Array.isArray(answers[cap.var]) ? answers[cap.var] : [];
      const blanks = Math.max(3, 6 - held.length);
      for (let i = 0; i < held.length + blanks; i++) {
        const row = rs.getRow(4 + i);
        row.values = cols.map((c: any) => {
          const v = held[i] ? held[i][c.var] : "";
          return v == null || typeof v === "object" ? "" : String(v);
        });
        for (let j = 1; j <= cols.length; j++) {
          row.getCell(j).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFBF8FF" } };
          const opts = Array.isArray(cols[j - 1].options) ? cols[j - 1].options
            : String(cols[j - 1].options ?? "").split(",").map((x: string) => x.trim()).filter(Boolean);
          if (opts.length) row.getCell(j).dataValidation = { type: "list", allowBlank: true, formulae: [`"${opts.join(",")}"`] };
        }
      }
      const rnote = rs.getRow(4 + held.length + blanks + 1);
      rnote.getCell(1).value = ROW_TAB_NOTE;
      rnote.getCell(1).font = { italic: true, size: 9, color: { argb: "FF6F6C7A" } };
    }

    const buf = await wb.xlsx.writeBuffer();
    const file = `${name.replace(/[^\w -]+/g, "")} — ${runTitle}`.slice(0, 80).trim();
    return { buf: Buffer.from(buf as ArrayBuffer), file: `${file}.xlsx` };
  }
}

R.get("/tasks/:id/sheet", requireAuth, requireStaff, async (req, res) => {
  try {
    const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ error: "Task not found" });
    const inst = await prisma.workflowInstance.findUnique({ where: { id: task.instanceId }, select: { title: true, variables: true } });
    const answers = { ...((inst?.variables ?? {}) as Record<string, any>), ...((task.draftAnswers ?? {}) as Record<string, any>) };
    const { buf, file } = await buildStepSheet(task, answers, inst?.title ?? "run");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    /**
     * A HEADER IS LATIN-1. The run title carries an em dash, and an Arabic client name carries a
     * great deal more. Node refuses the whole response rather than mangling it, so the download
     * failed with "Invalid character in header content" and nothing said which character.
     *
     * The plain `filename` is stripped to ASCII for anything that only reads that; the real name
     * travels in `filename*` as RFC 5987 UTF-8, which every current browser prefers.
     */
    const QUOTE = String.fromCharCode(34), SLASH = String.fromCharCode(92);
    const ascii = Array.from(file).map(ch => { const n = ch.charCodeAt(0); return (n >= 32 && n <= 126 && ch !== QUOTE && ch !== SLASH) ? ch : "-"; }).join("").replace(/-{2,}/g, "-").trim() || "details.xlsx";
    res.setHeader("Content-Disposition",
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file)}`);
    res.end(buf);
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

/**
 * The same sheet, read back. Returns the answers for the FORM to show — it does not save them and
 * it does not complete anything: an import is somebody handing over a filled page, not a decision,
 * and the officer checks it before it becomes the record.
 */
export async function readStepSheet(task: any, buf: Buffer) {
  {
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buf as any); }
    catch { throw new Error("That file is not a readable .xlsx — export the sheet again and fill in that copy"); }
    const ws = wb.worksheets[0];
    if (!ws) throw new Error("That workbook has no sheets");

    const known = new Map(sheetFields(task).map((f: any) => [String(f.var), f]));
    const answers: Record<string, string> = {};
    /** Tables come back as rows, not strings, so they are gathered apart and merged at the end. */
    const rowAnswers: Record<string, Record<string, string>[]> = {};
    const unknown: string[] = [];
    const text = (v: any): string => {
      if (v == null) return "";
      if (typeof v === "object") {
        if (v.text != null) return String(v.text);
        if (Array.isArray(v.richText)) return v.richText.map((t: any) => t.text).join("");
        if (v.result != null) return String(v.result);
        if (v instanceof Date) return v.toISOString().slice(0, 10);
        return "";
      }
      return String(v);
    };
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const key = text(row.getCell(3).value).trim();
      if (!key) return;
      const val = text(row.getCell(2).value).trim();
      if (!known.has(key)) { unknown.push(key); return; }
      if (val) answers[key] = val;
    });
    /**
     * AND THE TABLES, A TAB EACH — see buildStepSheet for the layout.
     *
     * Found by the key in B1 rather than by the tab's name, which a person may rename and Excel
     * truncates at 31 characters anyway. A tab belonging to another step's sheet is ignored here
     * and reported as such, the same as a stray row on the first sheet: the officer checks what
     * came back before it becomes the record.
     *
     * A row is kept when ANY of its cells has something in it. The alternative — requiring every
     * column — drops the manager whose email nobody has yet, which is the row most worth keeping.
     */
    const rowCaps = new Map(rowFields(task).map((c: any) => [String(c.var), c]));
    const tables: string[] = [];
    for (const sheet of wb.worksheets) {
      if (sheet === ws) continue;
      const key = String(sheet.getCell(1, 2).value ?? "").trim();
      const cap: any = key ? rowCaps.get(key) : null;
      if (!cap) { if (key) unknown.push(key); continue; }

      const colVars: string[] = [];
      sheet.getRow(3).eachCell({ includeEmpty: true }, (cell, i) => { colVars[i - 1] = text(cell.value).trim(); });
      if (!colVars.filter(Boolean).length) continue;

      const rows: Record<string, string>[] = [];
      sheet.eachRow((row, i) => {
        if (i < 4) return;
        if (text(row.getCell(1).value).trim() === ROW_TAB_NOTE) return;   // the tab's own footnote
        const one: Record<string, string> = {};
        let any = false;
        colVars.forEach((v, j) => {
          if (!v) return;
          const val = text(row.getCell(j + 1).value).trim();
          if (val) any = true;
          one[v] = val;
        });
        if (any) rows.push(one);
      });
      if (!rows.length) continue;
      rowAnswers[key] = rows;
      tables.push(`${cap.label || key}: ${rows.length} row(s)`);
    }

    if (!Object.keys(answers).length && !Object.keys(rowAnswers).length) {
      throw new Error(unknown.length
        ? "Nothing in that sheet matches this step — it looks like the sheet for a different step"
        : "That sheet has no answers filled in");
    }
    // A choice field takes one of ITS choices, whatever the sheet says. Corrected where the only
    // difference is case or spacing, refused where it is a different word — accepting it would put
    // a value into the run that no rule and no report can read.
    const bad: string[] = [];
    for (const [k, v] of Object.entries(answers)) {
      const f: any = known.get(k);
      const opts = Array.isArray(f.options) ? f.options : String(f.options ?? "").split(",").map((x: string) => x.trim()).filter(Boolean);
      if (!opts.length) continue;
      const hit = opts.find((o: string) => o.toLowerCase() === v.toLowerCase());
      if (hit) answers[k] = hit; else bad.push(`${f.label || k}: "${v}" is not one of ${opts.join(" / ")}`);
    }
    if (bad.length) throw new Error(bad.join("; "));
    // The tables ride back with the rest. Counted separately in `filled` so the officer is told
    // "9 answers" rather than "4 answers" for a sheet that brought back five managers.
    for (const [k, v] of Object.entries(rowAnswers)) (answers as any)[k] = v as any;
    return {
      answers,
      filled: Object.keys(answers).length,
      of: known.size + rowCaps.size,
      ignored: unknown.length,
      tables,
    };
  }
}

R.post("/tasks/:id/sheet", requireAuth, requireStaff, async (req, res) => {
  try {
    const task = await prisma.workflowTask.findUnique({ where: { id: req.params.id } });
    if (!task) return res.status(404).json({ error: "Task not found" });
    const data = String((req.body ?? {}).data ?? "");
    if (!data) return res.status(400).json({ error: "No file was sent" });
    const buf = Buffer.from(data.replace(/^data:[^;]+;base64,/, ""), "base64");
    if (!buf.length || buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: "The sheet must be under 4 MB" });
    res.json(await readStepSheet(task, buf));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
