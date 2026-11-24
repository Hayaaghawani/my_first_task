import { MemcachedCache } from "../cache/memcached-cache.js";
import {
  exportIdSchema,
  exportStatusRecordSchema,
  type ExportStatusRecord,
} from "../schemas/index.js";

const EXPORT_STATUS_PREFIX = "exports:status:"; // Prefix for keys storing export status records in the cache
const EXPORT_FILTER_PREFIX = "exports:filter:"; // Prefix for keys storing filter keys associated with export status records in the cache
const NO_EXPIRATION = 0;

export class ExportStore {
  constructor(private readonly cache: MemcachedCache) {}

  async createWaiting(
    record: Extract<ExportStatusRecord, { status: "waiting" }>,
  ): Promise<boolean> {
    const validRecord = exportStatusRecordSchema.parse(record);
    const statusKey = this.statusKey(validRecord.id);

    await this.cache.set({
      key: statusKey,
      value: validRecord,
      ttlSeconds: NO_EXPIRATION, //bad practise to use no expiration for cache entries, but in this case, we want to ensure that the export status is always available until it is explicitly removed or updated.
    });

    try {
      const reserved = await this.cache.add({ //try to reserve the filter key for this export
        key: this.filterKey(validRecord.filterKey),
        value: validRecord.id,
        ttlSeconds: NO_EXPIRATION,
      });
      if (reserved) return true;

      await this.cache.delete(statusKey);
      return false;
    } catch (error) {
      await this.cache.delete(statusKey).catch(() => false);
      throw error;
    }
  }

  async save(record: ExportStatusRecord): Promise<void> {
    const validRecord = exportStatusRecordSchema.parse(record);
    await this.cache.set({           // Update the status record in the cache, as set is used to overwrite existing records
      key: this.statusKey(validRecord.id),
      value: validRecord,
      ttlSeconds: NO_EXPIRATION,
    });

    if (validRecord.status !== "failed") {
      await this.cache.add({
        key: this.filterKey(validRecord.filterKey),
        value: validRecord.id,
        ttlSeconds: NO_EXPIRATION,
      });
    } else {
      await this.cache.delete(this.filterKey(validRecord.filterKey));
    }
  }

  async get(id: string): Promise<ExportStatusRecord | null> {
    const parsedId = exportIdSchema.safeParse(id);
    if (!parsedId.success) return null;

    const value = await this.cache.get<unknown>(this.statusKey(parsedId.data));
    if (value === null) return null;

    const result = exportStatusRecordSchema.safeParse(value);
    if (!result.success) {
      throw new Error(`Cached export status has an invalid shape for id ${parsedId.data}`, {
        cause: result.error,
      });
    }
    return result.data;
  }

  async findExportByFilterKey(filterKey: string): Promise<ExportStatusRecord | null> {
    const id = await this.cache.get<unknown>(this.filterKey(filterKey));
    if (typeof id !== "string" || !exportIdSchema.safeParse(id).success) return null;

    const record = await this.get(id);
    if (record?.filterKey === filterKey
      && record.status !== "failed") {
      return record;
    }
    return null;
  }

  clearDuplicateLookup(filterKey: string): Promise<boolean> {
    return this.cache.delete(this.filterKey(filterKey));
  }

  private statusKey(id: string): string {
    return `${EXPORT_STATUS_PREFIX}${id}`;
  }

  private filterKey(filterKey: string): string {
    return `${EXPORT_FILTER_PREFIX}${filterKey}`;
  }
}
