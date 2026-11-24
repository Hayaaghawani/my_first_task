import { Router } from "express";
import { ExportsController } from "../controllers/exports.controller.js";
import { validateBody } from "../middleware/validate-body.js";
import { exportRequestSchema } from "../schemas/exports.schema.js";

export function createExportsRouter(controller: ExportsController): Router {
  const router = Router();
  router.post("/", validateBody(exportRequestSchema), controller.create);
  return router;
}
