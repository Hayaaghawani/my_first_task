import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ListingItem } from "../services/listings-gateway.js";
import { exportIdSchema } from "../schemas/exports.schema.js";

const CSV_HEADER = "id,title,price,currency,city,image,image_count\r\n";

export function mapListingToCsvRow(listing: ListingItem): string {
  const fields = [
    listing.id,
    listing.title,
    listing.price,
    listing.currency,
    listing.city,
    listing.image,
    listing.image_count,
  ];
  return `${fields.map(escapeCsvCell).join(",")}\r\n`;
}

// protect against CSV injection attacks by escaping any cell that starts with =, +, -, or @, which are often used in spreadsheet formulas.
function escapeCsvCell(value: string | number | null): string {
  let text = value === null ? "" : String(value);
  if (/^[\t\r\n ]*[=+\-@]/.test(text)) text = `'${text}`; // this regex checks for leading whitespace followed by any of the characters =, +, -, or @, which are often used in spreadsheet formulas. If such a pattern is found, it prepends a single quote to the text to prevent it from being interpreted as a formula.
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text; //this regex checks for the presence of any of the characters ", or a newline. If any of these characters are found, it wraps the text in double quotes and escapes any existing double quotes by doubling them.
}

export class CsvFileWriter {
  readonly fileName: string;
  readonly finalPath: string;
  private readonly temporaryPath: string;
  private fileHandle: FileHandle | null = null;

  constructor(private readonly directory: string, exportId: string) {
    const id = exportIdSchema.parse(exportId);
    this.fileName = `${id}-export.csv`;
    this.finalPath = join(directory, this.fileName);
    this.temporaryPath = join(directory, `${id}.${randomUUID()}.tmp`);
  }

  async start(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    this.fileHandle = await open(this.temporaryPath, "wx");
    await this.fileHandle.writeFile(CSV_HEADER, "utf8");
  }

  async append(listings: readonly ListingItem[]): Promise<void> {
    const file = this.requireOpenFile();
    const csvRows = listings.map(mapListingToCsvRow).join("");
    if (csvRows.length > 0) await file.writeFile(csvRows, "utf8");
  }

  async complete(): Promise<void> {
    const file = this.requireOpenFile();
    await file.sync();
    await file.close();
    this.fileHandle = null;
    await rename(this.temporaryPath, this.finalPath);
  }

  async discard(): Promise<void> {
    if (this.fileHandle !== null) {
      try {
        await this.fileHandle.close();
      } finally {
        this.fileHandle = null;
      }
    }
    await rm(this.temporaryPath, { force: true });
  }

  private requireOpenFile(): FileHandle {
    if (this.fileHandle === null) {
      throw new Error("CSV output has not been opened.");
    }
    return this.fileHandle;
  }
}
