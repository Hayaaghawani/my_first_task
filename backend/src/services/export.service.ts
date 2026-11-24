import { randomUUID } from "node:crypto";
import type { ConfirmChannel } from "amqplib";
import { AppError, ErrorCode } from "../errors/app-error.js";
import { createExportFilterKey } from "../exports/export-filter-key.js";
import { ExportStore } from "../exports/export-store.js";
import type { ExportRequestFilters } from "../schemas/exports.schema.js";

type ExportServiceDependencies = {
  store: Pick<ExportStore,
    "clearDuplicateLookup" | "createWaiting" | "findInProgressByFilterKey" | "save">;
  publisher: Pick<ConfirmChannel, "publish" | "waitForConfirms">;
};

export class ExportService {
  private readonly store: ExportServiceDependencies["store"];
  private readonly publisher: ExportServiceDependencies["publisher"];
  private readonly filterLocks = new Map<string, Promise<void>>();

  constructor(dependencies: ExportServiceDependencies) {
    this.store = dependencies.store;
    this.publisher = dependencies.publisher;
  }

  create(input: { filters: ExportRequestFilters }): Promise<{ id: string }> {
    const filterKey = createExportFilterKey(input.filters);
    return this.withFilterLock(filterKey, () => this.createLocked({
      filters: input.filters,
      filterKey,
    }));
  }

  private async createLocked(input: {
    filters: ExportRequestFilters;
    filterKey: string;
  }): Promise<{ id: string }> {
    try {
      const existing = await this.store.findInProgressByFilterKey(input.filterKey);
      if (existing !== null) return { id: existing.id };

      await this.store.clearDuplicateLookup(input.filterKey);
      const record = {
        id: randomUUID(),
        status: "waiting" as const,
        filterKey: input.filterKey,
        createdAt: new Date().toISOString(),
        attempts: 0 as const,
      };

      const reserved = await this.store.createWaiting(record);
      if (!reserved) {
        const concurrentExport = await this.store.findInProgressByFilterKey(input.filterKey);
        if (concurrentExport !== null) return { id: concurrentExport.id };
        throw new Error("The export filter key is reserved without an in-progress export.");
      }

      try {
        this.publisher.publish(
          "exports",
          "run",
          Buffer.from(JSON.stringify({ id: record.id, filters: input.filters })),
          { persistent: true, contentType: "application/json" },
        );
        await this.publisher.waitForConfirms();
      } catch (cause) {
        await this.store.save({
          ...record,
          status: "failed",
          lastError: "The export could not be queued. Please try again.",
        });
        throw new AppError({
          status: 503,
          code: ErrorCode.EXPORT_QUEUE_UNAVAILABLE,
          publicMessage: "Exports are temporarily unavailable. Please try again.",
          cause,
        });
      }

      return { id: record.id };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError({
        status: 503,
        code: ErrorCode.EXPORT_STORE_UNAVAILABLE,
        publicMessage: "Export status is temporarily unavailable. Please try again.",
        cause: error,
      });
    }
  }

  private async withFilterLock<TValue>(
    key: string,
    operation: () => Promise<TValue>,
  ): Promise<TValue> {
    const previous = this.filterLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.filterLocks.set(key, current);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.filterLocks.get(key) === current) this.filterLocks.delete(key);
    }
  }
}
