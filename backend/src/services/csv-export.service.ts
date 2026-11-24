import { AppError, ErrorCode } from "../errors/app-error.js";
import { CsvFileWriter } from "../exports/csv-file-writer.js";
import {
  normalizeListingFilters,
  type ListingFiltersInput,
} from "../schemas/listing-filters.schema.js";
import type { SolrService } from "./solr/solr.service.js";

const PAGE_SIZE = 500;
const MAX_EXPORT_ROWS = 10_000;
const MAX_EXPORT_PAGES = MAX_EXPORT_ROWS / PAGE_SIZE;

export class ExportRowLimitError extends Error {
  readonly publicMessage = "This export has more than 10,000 results. Add filters and try again.";

  constructor(totalRows: number) {
    super(`Export contains ${totalRows} rows; the maximum is ${MAX_EXPORT_ROWS}.`);
    this.name = "ExportRowLimitError";
  }
}

export class CsvExportService {
  constructor(
    private readonly solr: Pick<SolrService, "exportPage">,
    private readonly exportsDirectory: string,
  ) {}

  async writeExport(input: {
    id: string;
    filters: ListingFiltersInput;
    signal?: AbortSignal;
    onPageWritten: (progress: { rowsWritten: number; totalRows: number }) => Promise<void>;
  }): Promise<number> {
    const normalizedFilters = normalizeListingFilters(input.filters);
    const writer = new CsvFileWriter(this.exportsDirectory, input.id);
    const nowSeconds = Math.floor(Date.now() / 1000);
    let cursorMark = "*";
    let totalRows: number | null = null;
    let rowsWritten = 0;
    let pagesRead = 0;

    try {
      while (true) {
        if (input.signal?.aborted) throw input.signal.reason ?? new Error("Export was stopped.");
        const page = await this.solr.exportPage({
          filters: normalizedFilters,
          nowSeconds,
          cursorMark,
          rows: PAGE_SIZE,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        pagesRead += 1;

        if (!Number.isSafeInteger(page.total) || page.total < 0) {
          throw this.inconsistentExport("Solr returned an invalid match count.");
        }
        if (totalRows === null) {
          totalRows = page.total;
          if (totalRows > MAX_EXPORT_ROWS) throw new ExportRowLimitError(totalRows);
          await writer.start();
        } else if (page.total !== totalRows) {
          throw this.inconsistentExport("Solr's match count changed during the export.");
        }

        if (page.items.length > PAGE_SIZE) {
          throw this.inconsistentExport("Solr returned more rows than requested.");
        }

        await writer.append(page.items);
        rowsWritten += page.items.length;
        if (rowsWritten > totalRows || rowsWritten > MAX_EXPORT_ROWS) {
          throw this.inconsistentExport("Solr returned more rows than the export count.");
        }

        await input.onPageWritten({ rowsWritten, totalRows });

        if (page.nextCursorMark === cursorMark || rowsWritten === totalRows) break;
        if (pagesRead >= MAX_EXPORT_PAGES) {
          throw this.inconsistentExport("Solr did not finish within the export page limit.");
        }
        cursorMark = page.nextCursorMark;
      }

      if (totalRows === null || rowsWritten !== totalRows) {
        throw this.inconsistentExport("The export row count did not match Solr's count.");
      }

      if (input.signal?.aborted) throw input.signal.reason ?? new Error("Export was stopped.");
      await writer.complete();
      return rowsWritten;
    } catch (error) {
      await writer.discard().catch(() => undefined);
      throw error;
    }
  }

  private inconsistentExport(message: string): AppError {
    return new AppError({
      status: 502,
      code: ErrorCode.SOLR_ERROR,
      publicMessage: "The search results changed while creating the export. Please try again.",
      cause: new Error(message),
    });
  }
}
