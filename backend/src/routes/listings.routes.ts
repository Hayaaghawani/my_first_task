import { Router } from "express";
import { ListingsController } from "../controllers/index.js";
import { validateQuery } from "../middleware/index.js";
import {
  cityOptionsQuerySchema,
  listingsQuerySchema,
} from "../schemas/index.js";

export function createListingsRouter(controller: ListingsController): Router {
  const router = Router();

  router.get(
    "/cities",
    validateQuery(cityOptionsQuerySchema),
    controller.cities,
  );
  router.get(
    "/",
    validateQuery(listingsQuerySchema),
    controller.search,
  );

  return router;
}