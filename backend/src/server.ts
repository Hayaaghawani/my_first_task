import "dotenv/config";
import { createApp } from "./app.js";
import { MemcachedCache } from "./cache/memcached-cache.js";
import { loadConfig } from "./config/env.js";
import { AuthController, ExportsController, ListingController, ListingsController, MeController } from "./controllers/index.js";
import { createDatabase } from "./db/database.js";
import { ExportStore } from "./exports/index.js";
import { connectRabbit } from "./rabbit.js";
import {
  ExportService,
  AuthService,
  MemberProfileService,
  ListingService,
  ListingsService,
  SolrQueryBuilder,
  SolrService,
} from "./services/index.js";

async function startServer(): Promise<void> {
  const config = loadConfig();
  const rabbit = await connectRabbit(config.rabbitMqUrl);

  try {
    const database = createDatabase(config.db);
    const cache = new MemcachedCache(config.memcached);
    const solrQueryBuilder = new SolrQueryBuilder(config.solrUrl);
    const solrService = new SolrService({
      queryBuilder: solrQueryBuilder,
      timeoutMs: config.solrTimeoutMs,
    });

    const listingsService = new ListingsService(solrService);
    const listingService = new ListingService({ database, cache });
    const exportService = new ExportService({
      store: new ExportStore(cache),
      publisher: rabbit.channel,
      exportsDirectory: config.exportsDirectory,
    });
    const app = createApp({
      config,
      authController: new AuthController(new AuthService(database, cache, config.jwt, config.osPasswordSalt)),
      meController: new MeController(new MemberProfileService(database), listingsService),
      listingController: new ListingController(listingService),
      listingsController: new ListingsController(listingsService),
      exportsController: new ExportsController(exportService),
    });

    app.listen(config.port, () => {
      console.log(`Server listening on port ${config.port}`);
    });
  } catch (error) {
    await rabbit.channel.close().catch(() => undefined);
    await rabbit.connection.close().catch(() => undefined);
    throw error;
  }
}

void startServer().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : "Unknown startup error";
  console.error(`Server failed to start: ${detail}`);
  process.exitCode = 1;
});
