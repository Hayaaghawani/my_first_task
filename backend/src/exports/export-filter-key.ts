import { createHash } from "node:crypto";
import {
  normalizeListingFilters,
  type ListingFiltersInput,
} from "../schemas/index.js";

export function createExportFilterKey(filters: ListingFiltersInput, memberId?: string): string {
  const normalizedFilters = normalizeListingFilters(filters);
  const canonicalFilters = Object.fromEntries(
    Object.entries(normalizedFilters).sort(([left], [right]) => left.localeCompare(right)),
  );
  const canonicalValue = memberId === undefined
    ? canonicalFilters
    : { memberId, filters: canonicalFilters };
  return createHash("sha256").update(JSON.stringify(canonicalValue)).digest("hex");
}
