/**
 * A CARRIED FIELD CAN READ ONE CELL OF A TABLE.
 *
 *   npx tsx scripts/carried-path-check.ts
 *
 * `fromVar` read a whole variable, which is right while the thing carried is one value — the
 * approved trade name. It stops being right when the earlier step records rows: the GCC holders
 * are a table and the CR application asks for one of them by name and ID.
 *
 * Nothing writes BACK through a path. The row is the earlier step's answer, and a later step
 * editing one cell of it is how two screens come to disagree about who the holder is.
 */
import assert from "node:assert/strict";
import { readVarPath } from "../src/workflow.js";

const vars = {
  tradeNameApproved: "Mina Trading",
  gccHolders: [{ name: "Ahmed", idNumber: "2411", dob: "1990-01-01" }, { name: "Sara", idNumber: "9900" }],
};

assert.equal(readVarPath(vars, "tradeNameApproved"), "Mina Trading", "a plain variable no longer resolves");
assert.equal(readVarPath(vars, "gccHolders.0.name"), "Ahmed", "the first row's name does not resolve");
assert.equal(readVarPath(vars, "gccHolders.1.idNumber"), "9900", "a later row does not resolve");
assert.equal(readVarPath(vars, "gccHolders.5.name"), undefined, "a row that is not there must be nothing, not a crash");
assert.equal(readVarPath(vars, "missing.0.name"), undefined, "a missing table must be nothing, not a crash");
assert.equal(readVarPath(null, "gccHolders.0.name"), undefined, "a run with no variables must be nothing, not a crash");

console.log("PASS: a carried field reads a variable or one cell of a table, and never throws.");
