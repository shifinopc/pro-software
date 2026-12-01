/**
 * A WORKFLOW BEGINS BECAUSE A PERSON STARTED IT.
 *
 * The firm's rule, decided 01-12-2026: nothing opens a case by itself. The system may NOTICE that
 * something is due — a document inside its lead time, a monthly service, an accepted quotation —
 * and it says so. Opening the case is a person's act.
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
 * TO TURN AUTOMATIC STARTING BACK ON, set AUTO_START_WORKFLOWS to true. It is one constant, read
 * by every site that could open a case on its own, so the rule cannot be half-applied — which is
 * what a per-template switch would have become the first time somebody added a template.
 */
import { prisma } from "./db.js";

/** False: the system notices and tells somebody. True: it opens the case itself, as it used to. */
export const AUTO_START_WORKFLOWS = false;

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
