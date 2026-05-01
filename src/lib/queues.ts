import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import IORedis from "ioredis";

// Redis connection — gracefully handle missing Redis
let connection: Redis | null = null;
let redisAvailable = false;

try {
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  connection = new (IORedis as any)(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true, // Don't connect immediately
    retryStrategy: (times: number) => {
      if (times > 1) {
        console.warn("⚠️ Redis unavailable — AI generation queue disabled");
        return null; // stop retrying
      }
      return 1000;
    },
  });

  // Suppress all error events to prevent crashes
  if (connection) {
    connection.on("error", () => {
      // Silently ignore — Redis is optional
    });

    connection.on("connect", () => {
      redisAvailable = true;
      console.log("✅ Redis connected for BullMQ queues");
    });

    // Try to connect (non-blocking)
    connection.connect().catch(() => {
      console.warn("⚠️ Redis not available — AI question generation requires Redis");
      connection = null;
    });
  }
} catch {
  console.warn("⚠️ Redis connection failed — AI generation disabled");
  connection = null;
}

// AI question generation queue (created lazily when Redis is confirmed)
let _aiQueue: Queue | null = null;

export function getAIQueue(): Queue | null {
  if (_aiQueue) return _aiQueue;
  if (!connection || !redisAvailable) return null;

  _aiQueue = new Queue("generate-questions", {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 5000,
      },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 50 },
    },
  });

  return _aiQueue;
}

// For backwards compatibility
export const aiQueue = null as Queue | null; // Use getAIQueue() instead

export { connection as redisConnection, redisAvailable };
