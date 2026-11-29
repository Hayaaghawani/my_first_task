import express from "express";
import type { AppConfig } from "./config/env.js";
import { AuthController, ExportsController, ListingController, ListingsController, MeController } from "./controllers/index.js";
import { errorHandler, notFoundHandler } from "./middleware/index.js";
import {
  createAuthRouter,
  createAdminRouter,
  createExportsRouter,
  createListingRouter,
  createListingsRouter,
  createMeRouter,
} from "./routes/index.js";

type AppDependencies = {
  config: AppConfig;
  listingController: ListingController;
  listingsController: ListingsController;
  exportsController: ExportsController;
  authController: AuthController;
  meController: MeController;
};

export function createApp(dependencies: AppDependencies) {
  const app = express();

  app.use((request, response, next) => {
    const origin = request.get("Origin");
    if (origin === dependencies.config.frontendOrigin) {
      response.set("Access-Control-Allow-Origin", dependencies.config.frontendOrigin);
      response.set("Vary", "Origin");
      response.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      response.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }

    if (request.method === "OPTIONS") {
      response.sendStatus(204);
      return;
    }
    next();
  });

  app.use(express.json({ limit: "32kb" }));
  app.use("/auth", createAuthRouter(dependencies.authController));
  app.use("/me", createMeRouter(dependencies.meController, dependencies.config.jwt));
  app.use("/api/listing", createListingRouter(dependencies.listingController));
  app.use("/listings", createListingsRouter(dependencies.listingsController));
  app.use("/exports", createExportsRouter(dependencies.exportsController, dependencies.config.jwt));
  app.use("/admin", createAdminRouter(dependencies.exportsController, dependencies.config.jwt));
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
