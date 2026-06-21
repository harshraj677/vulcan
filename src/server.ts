import dotenv from "dotenv";
dotenv.config({ override: true }); // ✅ MUST BE CALLED BEFORE ANY OTHER IMPORTS
import express, {
  type Application,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import morgan from "morgan";
import http from "http";
import path from "path";
import { randomUUID } from "crypto";
import cookieParser from "cookie-parser";
import session from "express-session";
import passport from "./config/passport.js";
import connectDB, { disconnectDB } from "./config/db.js";
import { redisConnection } from "./lib/queues.js";
import authRoutes from "./routes/authRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import podRoutes from "./routes/podRoutes.js";
import transactionRoutes from "./routes/transactionRoutes.js";
import interviewRoutes from "./routes/interviewRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import cartRoutes from "./routes/cartRoutes.js";
import orderRoutes from "./routes/orderRoutes.js";
import questionRoutes from "./routes/questionRoutes.js";
import folderRoutes from "./routes/folderRoutes.js";
import trashRoutes from "./routes/trashRoutes.js";
import testRoutes from "./routes/testRoutes.js";
import testAttemptRoutes from "./routes/testAttemptRoutes.js";
import catalogRoutes from "./routes/catalogRoutes.js";
import subscriptionRoutes from "./routes/subscriptionRoutes.js";
import { razorpayWebhook } from "./controllers/subscriptionController.js";
import { initializeSuperAdmin } from "./utils/initializeSuperAdmin.js";
import { startAIWorker } from "./workers/ai-generation.worker.js";
import { runAutoPurge } from "./services/softDelete.service.js";
import { mockInitializeSuperAdmin } from "./utils/mockInitializeSuperAdmin.js";
import { assertShuffleDeterminism } from "./services/testGrading.service.js";
import { startAutoSubmitWorker } from "./workers/autoSubmit.worker.js";

// ✅ Environment variable validation (re-enabled with proper values)
const requiredEnvVars = [
  "MONGO_URI",
  "JWT_SECRET",
  "JWT_REFRESH_SECRET", // signed on every login/refresh (authController, passport) — missing it fails at request time, not boot, without this check
  "PORT",
  "FRONTEND_URL",
  "SESSION_SECRET",
];
// ADMIN_URL isn't read by anything that crashes without it, but in
// production it's one of the three sources (with FRONTEND_URL and
// CORS_EXTRA_ORIGINS) that populate the CORS allow-list. Forgetting it
// means the admin panel's origin is silently rejected at request time.
if (process.env.NODE_ENV === "production") {
  requiredEnvVars.push("ADMIN_URL");
}
for (const key of requiredEnvVars) {
  if (!process.env[key]) {
    console.error(`❌ Missing environment variable: ${key}`);
    process.exit(1);
  }
}

// 🚨 DEV_MODE fabricates a super-admin and skips auth, the single-super-admin
// lock, and the deactivated-account checks. It must NEVER run in production.
if (process.env.NODE_ENV === "production" && process.env.DEV_MODE === "true") {
  console.error(
    "❌ DEV_MODE=true is forbidden in production — it bypasses authentication. Exiting."
  );
  process.exit(1);
}

const app: Application = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 5000;

// Render (and most PaaS hosts) terminate TLS at a reverse proxy in front
// of the app. Without this, express-rate-limit's IP detection and the
// "secure" cookie flag both see the proxy's IP/protocol instead of the
// real client's, breaking rate limiting and silently dropping cookies.
app.set("trust proxy", 1);

// crossOriginResourcePolicy defaults to "same-origin", which would make
// browsers block the admin/student frontends (separate origins on Vercel)
// from loading files served from /uploads below. contentSecurityPolicy is
// off because this is a JSON API + static-file host, not a page renderer —
// a default CSP has no benefit here and only risks breaking asset URLs.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(compression());

// ✅ CORS Configuration
const FRONTEND_URL: string = process.env.FRONTEND_URL!; // Assumes it MUST be set

// Allowed origins = the student app (FRONTEND_URL), the admin app (ADMIN_URL),
// any extra comma-separated CORS_EXTRA_ORIGINS (e.g. *.vercel.app preview URLs),
// plus localhost for dev. Env-driven so production hosts (Vercel/Railway) work
// without a code change.
const allowedOrigins: string[] = [
  FRONTEND_URL,
  process.env.ADMIN_URL,
  ...(process.env.CORS_EXTRA_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean) || []),
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:3002",
  "https://admin.vulcanprep.com",
].filter(Boolean) as string[];

app.use(
  cors({
    // Dynamically check if the origin is in the allowed list
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or same-origin requests)
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        // Origin is allowed
        callback(null, true);
      } else {
        // Origin is not allowed
        callback(new Error(`CORS policy violation. Origin: ${origin}`), false);
      }
    },

    // Configuration for preflight requests and cookies
    credentials: true, // Allow cookies to be sent
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"], // OPTIONS is handled implicitly
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    optionsSuccessStatus: 204, // Standard for successful OPTIONS/preflight requests
  })
);

// ✅ Middleware
// Request correlation id — attach to every request + echo as a response
// header so a client error can be traced to the exact server log line.
app.use((req: Request, res: Response, next: NextFunction) => {
  const incoming = req.headers["x-request-id"];
  const id =
    (typeof incoming === "string" && incoming) || randomUUID();
  (req as any).id = id;
  res.setHeader("X-Request-Id", id);
  next();
});
morgan.token("reqid", (req: any) => req.id || "-");
app.use(morgan(':reqid :method :url :status :response-time ms'));
app.use(cookieParser());

// Razorpay subscription webhook — MUST be registered before express.json()
// because signature verification needs the raw request body. Its own
// express.raw parser gives the handler a Buffer.
app.post(
  "/api/webhooks/razorpay",
  express.raw({ type: "*/*" }),
  razorpayWebhook as unknown as express.RequestHandler
);

app.use(express.json({ limit: "50mb" })); // 50 MB payload size; increase if needed
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// ✅ Session Configuration
app.use(
  session({
    secret: process.env.SESSION_SECRET as string,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      domain: process.env.NODE_ENV === "production" ? ".vulcanprep.com" : undefined,
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
    },
  })
);

// ✅ Passport Initialization
app.use(passport.initialize());
app.use(passport.session());

// ✅ Serve uploaded files statically
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

// ✅ Routes
app.use("/api/auth", authRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/pods", podRoutes);
app.use("/api/transactions", transactionRoutes);
app.use("/api/interviews", interviewRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/questions", questionRoutes);
app.use("/api/folders", folderRoutes);
app.use("/api/trash", trashRoutes);
// Admin Test Management routes (test CRUD, folders, assignments, attempts).
app.use("/api/tests", testRoutes);
// Student-facing test-taking routes (assigned, start, save, submit, results).
// Mounted under a distinct prefix so the admin/student paths don't collide.
app.use("/api/test-attempts", testAttemptRoutes);
// Public storefront for purchasable quizzes. UNAUTHENTICATED — only
// published public tests, store-safe fields only.
app.use("/api/catalog", catalogRoutes);
// Subscription plans + lifecycle (webhook mounted separately, above).
app.use("/api/subscriptions", subscriptionRoutes);

// ✅ Health and Root routes
app.get("/", (_req: Request, res: Response) => {
  res.send("✅ API is running...");
});

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "Healthy", uptime: process.uptime() });
});

// ✅ Handle Undefined Routes
app.use((req: Request, res: Response) => {
  res.status(404).json({ error: "❌ Route not found" });
});

// ✅ Centralized Error Handling
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  const reqId = (req as any).id;
  console.error(`❌ Error [${reqId}]:`, err.message);
  // Only leak stack traces outside production.
  if (process.env.NODE_ENV !== "production" && err.stack) {
    console.error(err.stack);
  }
  res.status(err.status || 500).json({
    error: err.message || "Internal Server Error",
    requestId: reqId,
  });
});

// ✅ Start Server
const startServer = async () => {
  try {
    if (process.env.DEV_MODE === "true") {
      // Skip DB connection in dev mode
      console.log("⚠️ Development mode: Skipping database connection");
      await mockInitializeSuperAdmin();
    } else {
      await connectDB();
      await initializeSuperAdmin();
      console.log("✅ Super Admin initialization completed.");
      // Start AI generation worker (requires Redis)
      startAIWorker();
    }

    // Auto-purge cron — every hour, permanently remove soft-deleted
    // docs whose retention window has expired. setInterval is enough
    // for single-process deployments; multi-instance setups should
    // gate this behind a leader-election or move to BullMQ.
    const PURGE_INTERVAL_MS = 60 * 60 * 1000; // 1h
    runAutoPurge().catch((err) => console.error("[auto-purge] initial run failed:", err));
    setInterval(() => {
      runAutoPurge().catch((err) => console.error("[auto-purge] run failed:", err));
    }, PURGE_INTERVAL_MS);
    console.log(`🗑️  Auto-purge cron armed (every ${PURGE_INTERVAL_MS / 60000} min)`);

    // Lock the deterministic-shuffle contract at boot. Anti-cheat
    // depends on resume-stability, so a regression here would silently
    // re-order student questions across page reloads.
    try {
      assertShuffleDeterminism();
      console.log("✅ Shuffle determinism self-check passed");
    } catch (err: any) {
      console.error("❌ Shuffle determinism self-check FAILED:", err?.message || err);
      process.exit(1);
    }

    // Auto-submit worker. Sweeps for in-progress attempts whose
    // expiresAt is past, transitions them to auto_submitted, and grades
    // them. Without this, a student closing the tab leaves their
    // attempt orphaned forever.
    if (process.env.DEV_MODE !== "true") {
      startAutoSubmitWorker();
    }

    // Request timeout (10 minutes)
    server.timeout = 10 * 60 * 1000;

    server.listen(PORT, () => {
      console.log(`🚀 Server running on port ${PORT}`);
    });

    // Single owner of shutdown order: stop accepting new HTTP connections,
    // then close Mongo and Redis, then exit. A force-exit timer guards
    // against a stuck keep-alive connection hanging the process past
    // Render's SIGTERM grace period (it sends SIGKILL after ~30s either way,
    // but exiting clean ourselves avoids an abrupt kill mid-write).
    let shuttingDown = false;
    const gracefulShutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`⚠️ ${signal} received. Closing server...`);

      const forceExit = setTimeout(() => {
        console.error("❌ Graceful shutdown timed out — forcing exit.");
        process.exit(1);
      }, 10_000);
      forceExit.unref();

      server.close(async () => {
        console.log("📉 HTTP server closed.");
        try {
          await disconnectDB();
          console.log("📉 MongoDB connection closed.");
        } catch (err: any) {
          console.error("❌ Error closing MongoDB connection:", err?.message || err);
        }
        try {
          await redisConnection?.quit();
        } catch {
          // Redis may already be down — nothing to clean up.
        }
        clearTimeout(forceExit);
        process.exit(0);
      });
    };

    process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
    process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  } catch (error) {
    console.error("❌ Error during server startup:", error);
    process.exit(1);
  }
};

startServer();
