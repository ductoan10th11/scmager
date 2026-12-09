/**
 * Migration 7-12, K1–K2: empties every collection of old document and work data,
 * and keeps organizations, people, roles, settings, MCP/OAuth, connectors and the
 * audit log.
 *
 * Dry run (default): prints what would be kept and emptied, changes nothing.
 *   node dist/src/scripts/wipe-migration-7-12.js
 * Apply: needs the database name typed back, so it cannot hit the wrong database.
 *   node dist/src/scripts/wipe-migration-7-12.js --apply --confirm=<database name>
 *
 * A collection in neither list stops the script before anything is touched: a
 * new collection has to be classified by a person first.
 * Collections are emptied with deleteMany, not dropped, so indexes stay.
 */
import mongoose from "mongoose";
import { connectDB } from "../configs/mongo";

export const KEEP_COLLECTIONS = [
  "organizations",
  "departments",
  "users",
  "roles",
  // Includes the per-organization score tables (A7).
  "configs",
  "governancepolicies",
  "workpolicies",
  "connectors",
  "connectormappings",
  "mcpoauthclients",
  "mcpgrants",
  "mcptokens",
  "mcpauthcodes",
  "mcpauthrequests",
  "mcporgsettings",
  "mcpratebuckets",
  "auditlogs",
] as const;

export const EMPTY_COLLECTIONS = [
  "officedocumentcontexts",
  "documents",
  "incomingdocuments",
  "outgoingdocuments",
  "tasks",
  "workdeclarations",
  "documentresultlinks",
  "timesheets",
  "fileattachments",
  "notifications",
  "leadershipassessments",
  "communemetrics",
  "communereports",
  "aijobs",
  "aitaskdrafts",
  "chatsessions",
  "chatcontents",
  "assistantcalllogs",
  "mcpcalllogs",
  "mcpidempotencies",
  "mcppendingactions",
  "ingestjobs",
  "ingestruns",
  "deadletters",
  "migrationquarantines",
] as const;

export const classifyCollections = (names: string[]) => {
  const keep = new Set<string>(KEEP_COLLECTIONS);
  const empty = new Set<string>(EMPTY_COLLECTIONS);
  return {
    keep: names.filter((name) => keep.has(name)).sort(),
    empty: names.filter((name) => empty.has(name)).sort(),
    unknown: names.filter((name) => !keep.has(name) && !empty.has(name) && !name.startsWith("system.")).sort(),
  };
};

const main = async () => {
  const apply = process.argv.includes("--apply");
  const confirm = process.argv.find((value) => value.startsWith("--confirm="))?.slice("--confirm=".length);
  await connectDB();
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error("MongoDB database is not available.");
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name);
    const plan = classifyCollections(names);
    const counts: Record<string, number> = {};
    for (const name of [...plan.keep, ...plan.empty]) {
      counts[name] = await db.collection(name).countDocuments();
    }
    const report = {
      database: db.databaseName,
      mode: apply ? "apply" : "dry-run",
      keep: Object.fromEntries(plan.keep.map((name) => [name, counts[name]])),
      empty: Object.fromEntries(plan.empty.map((name) => [name, counts[name]])),
      unknown: plan.unknown,
    };
    if (plan.unknown.length) {
      console.log(JSON.stringify(report, null, 2));
      throw new Error(`Unclassified collections, nothing was changed: ${plan.unknown.join(", ")}`);
    }
    if (!apply) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (confirm !== db.databaseName) {
      throw new Error(`--confirm must name the database (${db.databaseName}); nothing was changed.`);
    }
    const deleted: Record<string, number> = {};
    for (const name of plan.empty) {
      deleted[name] = (await db.collection(name).deleteMany({})).deletedCount;
    }
    console.log(JSON.stringify({ ...report, deleted }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
