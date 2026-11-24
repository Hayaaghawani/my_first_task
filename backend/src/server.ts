import "dotenv/config";
import { createApp } from "./app.js";
import { MemcachedCache } from "./cache/memcached-cache.js";
import { loadConfig } from "./config/env.js";
import { ListingController } from "./controllers/listing.controller.js";
import { ListingsController } from "./controllers/listings.controller.js";
import { ExportsController } from "./controllers/exports.controller.js";
import { createDatabase } from "./db/database.js";
import { ExportStore } from "./exports/export-store.js";
import { connectRabbit } from "./rabbit.js";
import { ListingService } from "./services/listing.service.js";
import { ListingsService } from "./services/listings.service.js";
import { ExportService } from "./services/export.service.js";
import { SolrQueryBuilder } from "./services/solr/solr-query.builder.js";
import { SolrService } from "./services/solr/solr.service.js";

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
  console.error("Server failed to start.", error);
  process.exitCode = 1;
});
