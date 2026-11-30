import { Router } from "express";
import type { AppConfig } from "../config/env.js";
import { MeController } from "../controllers/index.js";
import { requireAuth, validateQuery } from "../middleware/index.js";
import { memberListingsQuerySchema } from "../schemas/index.js";

export function createMeRouter(controller: MeController, jwtConfig: AppConfig["jwt"]): Router {
  const router = Router();
  router.get("/listings", requireAuth(jwtConfig), validateQuery(memberListingsQuerySchema), controller.getListings);
  router.get("/", requireAuth(jwtConfig), controller.getProfile);
  return router;
}
