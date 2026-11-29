import { MemcachedCache } from "../cache/memcached-cache.js";
import {
  exportIdSchema,
  exportStatusRecordSchema,
  type ExportStatusRecord,
} from "../schemas/index.js";

const EXPORT_STATUS_PREFIX = "exports:status:"; // Prefix for keys storing export status records in the cache
const EXPORT_FILTER_PREFIX = "exports:filter:"; // Prefix for keys storing filter keys associated with export status records in the cache
const EXPORT_INDEX_COUNTER = "exports:index:counter";
const EXPORT_INDEX_PREFIX = "exports:index:item:";
const EXPORT_INDEXED_PREFIX = "exports:indexed:";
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

    let filterReserved = false;
    try {
      const reserved = await this.cache.add({ //try to reserve the filter key for this export
        key: this.filterKey(validRecord.filterKey),
        value: validRecord.id,
        ttlSeconds: NO_EXPIRATION,
      });
      if (reserved) {
        filterReserved = true;
        await this.addToIndex(validRecord.id);
        return true;
      }

      await this.cache.delete(statusKey);
      return false;
    } catch (error) {
      await this.cache.delete(statusKey).catch(() => false);
      if (filterReserved) {
        await this.cache.delete(this.filterKey(validRecord.filterKey)).catch(() => false);
      }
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
    await this.addToIndex(validRecord.id);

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

  async listAll(): Promise<ExportStatusRecord[]> {
    const count = await this.cache.get<number>(EXPORT_INDEX_COUNTER);
    if (count === null || !Number.isSafeInteger(count) || count < 0) return [];

    const ids = await Promise.all(Array.from({ length: count }, (_, index) =>
      this.cache.get<unknown>(`${EXPORT_INDEX_PREFIX}${index + 1}`)));
    const uniqueIds = [...new Set(ids.filter((id): id is string =>
      typeof id === "string" && exportIdSchema.safeParse(id).success))];
    const records = await Promise.all(uniqueIds.map((id) => this.get(id)));
    return records.filter((record): record is ExportStatusRecord => record !== null);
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

  private async addToIndex(id: string): Promise<void> {
    const markerKey = `${EXPORT_INDEXED_PREFIX}${id}`;
    const reserved = await this.cache.add({ key: markerKey, value: true, ttlSeconds: NO_EXPIRATION });
    if (!reserved) return;
    try {
      const index = await this.cache.increment(EXPORT_INDEX_COUNTER);
      await this.cache.set({
        key: `${EXPORT_INDEX_PREFIX}${index}`,
        value: id,
        ttlSeconds: NO_EXPIRATION,
      });
    } catch (error) {
      await this.cache.delete(markerKey).catch(() => false);
      throw error;
    }
  }
}
