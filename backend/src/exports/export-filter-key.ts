import { createHash } from "node:crypto";
import {
  normalizeListingFilters,
  type ListingFiltersInput,
} from "../schemas/listing-filters.schema.js";

export function createExportFilterKey(filters: ListingFiltersInput): string {
  const normalizedFilters = normalizeListingFilters(filters);
  const canonicalFilters = Object.fromEntries(
    Object.entries(normalizedFilters).sort(([left], [right]) => left.localeCompare(right)),
  );
  return createHash("sha256").update(JSON.stringify(canonicalFilters)).digest("hex");
}
