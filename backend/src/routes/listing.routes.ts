import { Router } from "express";
import { ListingController } from "../controllers/index.js";
import { validateParams } from "../middleware/index.js";
import { listingIdSchema } from "../schemas/index.js";

export function createListingRouter(controller: ListingController): Router {
  const router = Router();
  router.get("/:id", validateParams(listingIdSchema), controller.getById);
  return router;
}
