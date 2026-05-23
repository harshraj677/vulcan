// Lists every index Mongoose has registered on every test-engine
// collection, plus the matching live indexes in MongoDB. Use this to
// confirm the indexes in code match what's actually deployed.
//
// Run with: npm run db:indexes
//
// Output format:
//   ── <Collection> ──
//     [code]  <name>  { keys }  (options)
//     [live]  <name>  { keys }  (options)   ← what's actually in Mongo
//     ⚠ missing in live    if a code-side index hasn't been built yet
//     ⚠ orphan in live      if Mongo has an index we no longer declare

import "dotenv/config";
import mongoose from "mongoose";
import connectDB from "../config/db.js";
import { Test } from "../models/Test.js";
import { TestFolder } from "../models/TestFolder.js";
import { TestAssignment } from "../models/TestAssignment.js";
import { TestAttempt } from "../models/TestAttempt.js";
import { TestResponse } from "../models/TestResponse.js";
import { TestAuditLog } from "../models/TestAuditLog.js";
import { TestQuestionFlag } from "../models/TestQuestionFlag.js";

const MODELS = [
  ["Test", Test],
  ["TestFolder", TestFolder],
  ["TestAssignment", TestAssignment],
  ["TestAttempt", TestAttempt],
  ["TestResponse", TestResponse],
  ["TestAuditLog", TestAuditLog],
  ["TestQuestionFlag", TestQuestionFlag],
] as const;

function keyOf(idx: any): string {
  return JSON.stringify(idx.key || idx.keys || {});
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI not set");
  await connectDB();
  console.log("✅ Connected\n");

  for (const [label, model] of MODELS) {
    console.log(`── ${label}  (collection: ${model.collection.collectionName}) ──`);

    // Code-side declared indexes — what Mongoose intends to create.
    const declared = (model.schema as any).indexes() as Array<[Record<string, any>, any]>;
    const declaredByKey = new Map<string, { key: any; options: any }>();
    declared.forEach(([key, options]) => {
      declaredByKey.set(JSON.stringify(key), { key, options: options || {} });
    });

    // Live indexes — what Mongo actually has.
    const live = await model.collection.indexes();
    const liveByKey = new Map<string, any>();
    live.forEach((i: any) => liveByKey.set(JSON.stringify(i.key), i));

    // Print declared + live alignment.
    for (const [k, d] of declaredByKey) {
      const l = liveByKey.get(k);
      const tag = l ? "✓" : "⚠ missing in live";
      console.log(`  [code] ${tag}  ${JSON.stringify(d.key)}  ${d.options.name ? `name=${d.options.name}` : ""}`);
    }

    // Any live indexes not declared in code (besides the auto _id index)?
    for (const [k, l] of liveByKey) {
      if (k === '{"_id":1}') continue;
      if (!declaredByKey.has(k)) {
        console.log(`  [live] ⚠ orphan in live  ${k}  name=${l.name}`);
      }
    }
    console.log("");
  }

  console.log("\nTip: indexes are built lazily on first query after schema register;");
  console.log("     run a normal server boot once if anything shows 'missing in live'.");

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Index audit failed:", err);
  process.exit(1);
});
