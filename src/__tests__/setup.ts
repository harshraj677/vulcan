// Vitest setup. Spins up mongodb-memory-server as a replica set (needed
// for transactions), connects Mongoose, and drops every collection
// between tests so they stay independent.

import { afterAll, beforeAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

console.log("[test-setup] file loaded");

let replset: MongoMemoryReplSet | null = null;

beforeAll(async () => {
  console.log("[test-setup] beforeAll start — booting in-memory replica set…");
  replset = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  const uri = replset.getUri();
  console.log(`[test-setup] replica set ready at ${uri}`);
  // Clear any pre-existing MONGO_URI so the env is consistent.
  process.env.MONGO_URI = uri;
  mongoose.set("debug", false);
  // bufferTimeoutMS: low value so a missing connection fails fast in
  // tests rather than hanging up to the test timeout.
  mongoose.set("bufferTimeoutMS", 2000);
  await mongoose.connect(uri);
  console.log(`[test-setup] mongoose connected (readyState=${mongoose.connection.readyState})`);
}, 120_000);

// Per-test cleanup: drop every collection so each test starts fresh.
afterEach(async () => {
  if (mongoose.connection.readyState !== 1) return;
  const collections = await mongoose.connection.db?.collections();
  if (!collections) return;
  for (const c of collections) {
    await c.deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (replset) await replset.stop();
}, 30_000);
