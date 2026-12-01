/**
 * NO CASE OPENS UNATTENDED.
 *
 * The firm's rule, decided 01-12-2026: the clock must not open a case. The system may NOTICE that
 * something is due — a document inside its lead time, a monthly service — and it says so. Somebody
 * then decides whether there is work to do.
 *
 * THE LINE IS "DID A PERSON DO SOMETHING", NOT "DID CODE CALL IT". Accepting a quotation still
 * opens its case, and should: a person accepted it, the sale is made, and the flow was chosen on
 * the quotation itself. Making them open the case by hand afterwards would be retyping what the
 * quotation already says. What the rule forbids is the nightly tick reading a document nobody
 * mentioned and putting PRO steps in a queue for work the firm has not agreed to do.
 *
 * What this replaced. Completing a Business Setup case filed the CR and the MISA licence, and the
 * nightly tick read those two documents and opened two renewal cases for a client whose setup was
 * still being finished — PRO steps in somebody's queue that nobody had asked for, 90 and 45 days
 * early, for work the firm had not yet agreed to do. Twenty runs had been opened this way.
 *
 * The detection is untouched and still runs every tick: lead times, companions, prerequisites, the
 * suspended-client guard, the leaver guard. Only the last act changes — a notification instead of
 * `startInstance`. Nothing is lost by not starting, because starting was never the thing that
 * noticed; it was the thing that acted without being asked.
 *
 * TO TURN UNATTENDED STARTING BACK ON, set START_RUNS_UNATTENDED to true. It is one constant, read
 * by every site where a clock could open a case, so the rule cannot be half-applied — which is
 * what a per-template switch would have become the first time somebody added a template.
 */
import { prisma } from "./db.js";

/** False: the clock notices and tells somebody. True: it opens the case itself, as it used to. */
export const START_RUNS_UNATTENDED = false;

/**
 * Say that a case is due, at most once per key.
 *
 * The unique index on `dedupeKey` IS the dedupe — no read-then-write race, and no hourly repeat of
 * the same sentence. Key on the thing and the DATE that made it due (`<doc id>:<expiry>`), so a
 * document that is renewed and expires again next year is announced again, while the same due date
 * is announced once.
 *
 * Returns true the first time, which is how a caller knows whether to do the once-only work beside
 * it — emailing the client, writing the activity line.
 */
export async function announceInsteadOfStarting(
  key: string,
  entry: { type: string; title: string; message?: string },
): Promise<boolean> {
  try {
    await prisma.notification.create({
      data: { type: entry.type, title: entry.title, message: entry.message ?? null,
              time: "Just now", createdAt: new Date().toISOString(), read: false, dedupeKey: key },
    });
    return true;
  } catch {
    return false; // unique violation = already said. Expected, not an error.
  }
}
