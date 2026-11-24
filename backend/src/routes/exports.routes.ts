import { Router } from "express";
import { ExportsController } from "../controllers/exports.controller.js";
import { validateBody } from "../middleware/validate-body.js";
import { validateParams } from "../middleware/validate-params.js";
import { exportIdSchema, exportRequestSchema } from "../schemas/exports.schema.js";

export function createExportsRouter(controller: ExportsController): Router {
  const router = Router();
  router.post("/", validateBody(exportRequestSchema), controller.create);
  router.get("/:id", validateParams(exportIdSchema), controller.getStatus);
  router.get("/:id/file", validateParams(exportIdSchema), controller.download);
  return router;
}
