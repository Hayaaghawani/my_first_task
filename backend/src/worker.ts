import "dotenv/config";
import { MemcachedCache } from "./cache/memcached-cache.js";
import { loadConfig } from "./config/env.js";
import { ExportsFailedConsumer } from "./consumers/exports-failed.consumer.js";
import { ExportsRunConsumer } from "./consumers/exports-run.consumer.js";
import { ExportStore } from "./exports/export-store.js";
import { connectRabbit } from "./rabbit.js";
import { CsvExportService } from "./services/csv-export.service.js";
import { ExportJobProcessor } from "./services/export-job-processor.js";
import { SolrQueryBuilder } from "./services/solr/solr-query.builder.js";
import { SolrService } from "./services/solr/solr.service.js";
import { ExportWorkerRuntime } from "./worker-runtime.js";

async function startWorker(): Promise<void> {
  const config = loadConfig();
  const cache = new MemcachedCache(config.memcached);
  const rabbit = await connectRabbit(config.rabbitMqUrl);
  let runtime: ExportWorkerRuntime | null = null;

  try {
    const runChannel = await rabbit.connection.createChannel();
    const failedChannel = await rabbit.connection.createChannel();
    const store = new ExportStore(cache);
    const solr = new SolrService({
      queryBuilder: new SolrQueryBuilder(config.solrUrl),
      timeoutMs: config.solrTimeoutMs,
    });
    const csvExportService = new CsvExportService(solr, config.exportsDirectory);
    const processor = new ExportJobProcessor({ store, csvExportService });

    runtime = new ExportWorkerRuntime({
      runChannel,
      failedChannel,
      topologyChannel: rabbit.channel,
      connection: rabbit.connection,
      runConsumer: new ExportsRunConsumer(processor),
      failedConsumer: new ExportsFailedConsumer(store),
    });
    await runtime.start();

    const shutdown = (): void => {
      void (async () => {
        try {
          await runtime?.shutdown();
        } catch (error) {
          console.error("Worker shutdown failed.", error);
          process.exitCode = 1;
        } finally {
          cache.close();
        }
      })();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    console.log("Export worker is consuming run and failed queues.");
  } catch (error) {
    if (runtime !== null) {
      await runtime.shutdown().catch(() => undefined);
    } else {
      await rabbit.channel.close().catch(() => undefined);
      await rabbit.connection.close().catch(() => undefined);
    }
    cache.close();
    throw error;
  }
}

void startWorker().catch((error: unknown) => {
  console.error("Export worker failed to start.", error);
  process.exitCode = 1;
});
