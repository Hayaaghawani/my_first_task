import { AppError } from "../errors/app-error.js";
import { createExportFilterKey, type ExportStore } from "../exports/index.js";
import type { ExportMessage, ExportStatusRecord } from "../schemas/index.js";
import { ExportRowLimitError } from "./csv-export.service.js";
import type { CsvExportService } from "./csv-export.service.js";

type ExportJobProcessorDependencies = {
  store: Pick<ExportStore, "get" | "save">;
  csvExportService: Pick<CsvExportService, "writeExport">;
};

export type ExportJobResult = "completed" | "already_completed";

export class ExportJobProcessor {
  private readonly store: ExportJobProcessorDependencies["store"];
  private readonly csvExportService: ExportJobProcessorDependencies["csvExportService"];

  constructor(dependencies: ExportJobProcessorDependencies) {
    this.store = dependencies.store;
    this.csvExportService = dependencies.csvExportService;
  }

  async process(input: {
    message: ExportMessage;
    attempt: number;
    signal: AbortSignal;
  }): Promise<ExportJobResult> {
    const { message, signal } = input;
    const attempts = input.attempt;
    const existing = await this.store.get(message.id);
    if (existing?.status === "completed") return "already_completed";

    const statusFields = {
      id: message.id,
      filterKey: existing?.filterKey ?? createExportFilterKey(message.filters, message.member_id),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      ...(existing?.member_id ?? message.member_id
        ? { member_id: existing?.member_id ?? message.member_id }
        : {}),
    };
    let lastProgress = 0;
    let lastRowsWritten = 0;

    try {
      await this.saveActive({
        ...statusFields,
        status: "active",
        attempts,
        progress: 0,
        rowsWritten: 0,
      });

      const rowCount = await this.csvExportService.writeExport({
        id: message.id,
        filters: message.filters,
        signal,
        onPageWritten: async ({ rowsWritten, totalRows }) => {
          const progress = totalRows === 0
            ? 0
            : Math.min(99, Math.floor((rowsWritten / totalRows) * 100));
          lastProgress = progress;
          lastRowsWritten = rowsWritten;
          await this.saveActive({
            ...statusFields,
            status: "active",
            attempts,
            progress,
            rowsWritten,
          });
        },
      });

      await this.store.save({
        ...statusFields,
        id: message.id,
        status: "completed",
        attempts,
        rowCount,
      });
      return "completed";
    } catch (error) {
      if (signal.aborted) throw error;

      await this.saveActive({
        ...statusFields,
        status: "active",
        attempts,
        progress: lastProgress,
        rowsWritten: lastRowsWritten,
        lastError: safeWorkerMessage(error),
      }).catch((statusError: unknown) => {
        logWorkerFailure({ id: message.id, error: statusError });
      });
      throw error;
    }
  }

  private saveActive(record: Extract<ExportStatusRecord, { status: "active" }>): Promise<void> {
    return this.store.save(record);
  }
}

export function safeWorkerMessage(error: unknown): string {
  if (error instanceof AppError) return error.publicMessage;
  if (error instanceof ExportRowLimitError) return error.publicMessage;
  return "The export could not be completed. Please try again.";
}

export function logWorkerFailure(input: { id: string; error: unknown }): void {
  console.error(`Export worker failed for ${input.id}.`, input.error);
}
