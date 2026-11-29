import { Router } from "express";
import { AuthController } from "../controllers/index.js";

export function createAuthRouter(controller: AuthController): Router {
  const router = Router();
  router.post("/login", controller.login);
  return router;
}
