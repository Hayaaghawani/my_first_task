// This file has 2 main responsibilities:
// (1) to manage the export status records in the cache with reserving a filter key for an export to prevent concurrent exports with the same filters. (dealing with cache)
// (2) to handle the queuing and publishing of export jobs. (dealing with the message queue)

import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import type { ConfirmChannel } from "amqplib";
import { AppError, ErrorCode } from "../errors/app-error.js";
import { createExportFilterKey, ExportStore } from "../exports/index.js";
import {
  exportIdSchema,
  type ExportRequestFilters,
  type ExportStatusRecord,
} from "../schemas/index.js";

type ExportServiceDependencies = {
  store: Pick<ExportStore,
    "clearDuplicateLookup" | "createWaiting" | "findExportByFilterKey" | "get" | "listAll" | "save">;
  publisher: Pick<ConfirmChannel, "publish" | "waitForConfirms">;
  exportsDirectory: string;
};

export type ExportStatusResponse =
  | { id: string; status: "waiting" }
  | { id: string; status: "active"; progress: number }
  | { id: string; status: "completed"; row_count: number }
  | { id: string; status: "failed"; error: string };

export class ExportService {
  private readonly store: ExportServiceDependencies["store"]; //indexed access type to specify the type of the store property based on the ExportServiceDependencies type
  private readonly publisher: ExportServiceDependencies["publisher"];
  private readonly exportsDirectory: string;
  private readonly filterLocks = new Map<string, Promise<void>>();

  constructor(dependencies: ExportServiceDependencies) {
    this.store = dependencies.store;
    this.publisher = dependencies.publisher;
    this.exportsDirectory = dependencies.exportsDirectory;
  }

  create(input: { filters: ExportRequestFilters; memberId: string }): Promise<{ id: string }> {
    const filterKey = createExportFilterKey(input.filters, input.memberId);
    return this.withFilterLock(filterKey, () => this.createLocked({
      filters: input.filters,
      filterKey,
      memberId: input.memberId,
    }));
  }

  async getStatus(input: { id: string; memberId: string }): Promise<ExportStatusResponse> {
    const record = await this.readOwnedRecord(input.id, input.memberId);
    switch (record.status) {
      case "waiting":
        return { id: record.id, status: record.status };
      case "active":
        return { id: record.id, status: record.status, progress: record.progress };
      case "completed":
        return { id: record.id, status: record.status, row_count: record.rowCount };
      case "failed":
        return { id: record.id, status: record.status, error: record.lastError };
    }
  }

  async getDownload(input: { id: string; memberId: string }): Promise<{ path: string; fileName: string }> {
    const record = await this.readOwnedRecord(input.id, input.memberId);
    if (record.status !== "completed") {
      throw new AppError({
        status: 409,
        code: ErrorCode.EXPORT_NOT_READY,
        publicMessage: "This export file is available after the export completes.",
      });
    }

    const fileName = `${record.id}-export.csv`;
    const filePath = join(this.exportsDirectory, fileName);
    try {
      await access(filePath);
    } catch (cause) {
      if (isMissingFile(cause)) {
        throw new AppError({
          status: 404,
          code: ErrorCode.EXPORT_FILE_NOT_FOUND,
          publicMessage: "The completed export file is no longer available.",
          cause,
        });
      }
      throw cause;
    }

    return { path: filePath, fileName };
  }

  async listAll(): Promise<Array<ExportStatusResponse & { member_id: string | null }>> {
    let records: ExportStatusRecord[];
    try {
      records = await this.store.listAll();
    } catch (cause) {
      throw new AppError({
        status: 503,
        code: ErrorCode.EXPORT_STORE_UNAVAILABLE,
        publicMessage: "Export status is temporarily unavailable. Please try again.",
        cause,
      });
    }
    return records.map((record) => ({ ...this.toStatusResponse(record), member_id: record.member_id ?? null }));
  }

  private async readRecord(id: string): Promise<ExportStatusRecord> {
    const parsedId = exportIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new AppError({
        status: 400,
        code: ErrorCode.INVALID_INPUT,
        publicMessage: "The export ID is invalid.",
        field: "id",
        cause: parsedId.error,
      });
    }

    let record: ExportStatusRecord | null;
    try {
      record = await this.store.get(parsedId.data);
    } catch (cause) {
      throw new AppError({
        status: 503,
        code: ErrorCode.EXPORT_STORE_UNAVAILABLE,
        publicMessage: "Export status is temporarily unavailable. Please try again.",
        cause,
      });
    }

    if (record === null) {
      throw new AppError({
        status: 404,
        code: ErrorCode.EXPORT_NOT_FOUND,
        publicMessage: "We couldn't find an export with that ID.",
      });
    }
    return record;
  }

  private async readOwnedRecord(id: string, memberId: string): Promise<ExportStatusRecord> {
    const record = await this.readRecord(id);
    if (record.member_id !== memberId) {
      throw new AppError({
        status: 404,
        code: ErrorCode.EXPORT_NOT_FOUND,
        publicMessage: "We couldn't find an export with that ID.",
      });
    }
    return record;
  }

  private toStatusResponse(record: ExportStatusRecord): ExportStatusResponse {
    switch (record.status) {
      case "waiting": return { id: record.id, status: record.status };
      case "active": return { id: record.id, status: record.status, progress: record.progress };
      case "completed": return { id: record.id, status: record.status, row_count: record.rowCount };
      case "failed": return { id: record.id, status: record.status, error: record.lastError };
    }
  }

  private async createLocked(input: {
    filters: ExportRequestFilters;
    filterKey: string;
    memberId: string;
  }): Promise<{ id: string }> {
    try {
      const existing = await this.store.findExportByFilterKey(input.filterKey);
      if (existing !== null) return { id: existing.id };

      // what if filterkey is reserved but no in-progress/completed export? This can happen if the previous export failed to queue or deleted.
      await this.store.clearDuplicateLookup(input.filterKey); // this line removes the stale mapping before attempting a new reservation.
      const record = {
        id: randomUUID(),
        status: "waiting" as const,
        filterKey: input.filterKey,
        createdAt: new Date().toISOString(),
        member_id: input.memberId,
        attempts: 0 as const,
      };

      const reserved = await this.store.createWaiting(record);
      if (!reserved){
        const concurrentExport = await this.store.findExportByFilterKey(input.filterKey);
        if (concurrentExport !== null) // in case another app instance reserved the filter key after we cleared the stale mapping, we check again for an in-progress export.
          return { id: concurrentExport.id };
        throw new Error("The export filter key is reserved without an in-progress export."); // inconsistent state, should not happen under normal circumstances.
      }

      // Queue the export job for processing
      try {
        this.publisher.publish(
          "exports",
          "run",
          Buffer.from(JSON.stringify({ id: record.id, filters: input.filters, member_id: input.memberId })),
          { persistent: true, contentType: "application/json" },
        );
        await this.publisher.waitForConfirms(); //confirmation doesn't guarantee the job will be processed, but it does confirm that the message was successfully sent to the queue.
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

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null
    && "code" in error && error.code === "ENOENT";
}
