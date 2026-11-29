import { Router } from "express";
import type { AppConfig } from "../config/env.js";
import { ExportsController } from "../controllers/index.js";
import { requireAuth, requireRole } from "../middleware/index.js";

export function createAdminRouter(controller: ExportsController, jwtConfig: AppConfig["jwt"]): Router {
  const router = Router();
  router.get("/exports", requireAuth(jwtConfig), requireRole("admin"), controller.listAll);
  return router;
}
