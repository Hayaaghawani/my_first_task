import { Router } from "express";
import type { AppConfig } from "../config/env.js";
import { ExportsController } from "../controllers/index.js";
import { requireAuth, validateBody, validateParams } from "../middleware/index.js";
import { exportIdSchema, exportRequestSchema } from "../schemas/index.js";

export function createExportsRouter(controller: ExportsController, jwtConfig: AppConfig["jwt"]): Router {
  const router = Router();
  router.post("/", requireAuth(jwtConfig), validateBody(exportRequestSchema), controller.create);
  router.get("/:id", requireAuth(jwtConfig), validateParams(exportIdSchema), controller.getStatus);
  router.get("/:id/file", requireAuth(jwtConfig), validateParams(exportIdSchema), controller.download);
  return router;
}
