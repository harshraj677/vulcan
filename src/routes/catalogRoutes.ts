import express, { Router } from "express";
import type { RequestHandler } from "express";
import {
  listPublicCatalog,
  getPublicCatalogTest,
} from "../controllers/catalogController.js";

// Public, unauthenticated storefront for purchasable quizzes. Mounted at
// /api/catalog. Intentionally has NO `protect` middleware — these are the
// only test endpoints reachable without a login.
const router: Router = express.Router();

// Handlers declare typed params/query, so cast through unknown (the
// project convention for typed-Request handlers).
router.get("/", listPublicCatalog as unknown as RequestHandler);
router.get("/:id", getPublicCatalogTest as unknown as RequestHandler);

export default router;
