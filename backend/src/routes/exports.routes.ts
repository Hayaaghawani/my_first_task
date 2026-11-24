import { Router } from "express";
import { ExportsController } from "../controllers/index.js";
import { validateBody, validateParams } from "../middleware/index.js";
import { exportIdSchema, exportRequestSchema } from "../schemas/index.js";

export function createExportsRouter(controller: ExportsController): Router {
  const router = Router();
  router.post("/", validateBody(exportRequestSchema), controller.create);
  router.get("/:id", validateParams(exportIdSchema), controller.getStatus);
  router.get("/:id/file", validateParams(exportIdSchema), controller.download);
  return router;
}
