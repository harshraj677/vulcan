import express, { Router } from "express";
import type { RequestHandler } from "express";
import {
  listPublicCatalog,
  getPublicCatalogTest,
  claimFreeTest,
} from "../controllers/catalogController.js";
import { protect } from "../middlewares/authMiddleware.js";

// Public, unauthenticated storefront for purchasable quizzes. Mounted at
// /api/catalog. The browse GETs intentionally have NO `protect` — they're
// the only test endpoints reachable without a login. The free-claim POST
// is per-route protected since it grants an entitlement.
const router: Router = express.Router();

// Handlers declare typed params/query, so cast through unknown (the
// project convention for typed-Request handlers).
router.get("/", listPublicCatalog as unknown as RequestHandler);
router.get("/:id", getPublicCatalogTest as unknown as RequestHandler);
router.post(
  "/:id/claim",
  protect as RequestHandler,
  claimFreeTest as unknown as RequestHandler
);

export default router;
