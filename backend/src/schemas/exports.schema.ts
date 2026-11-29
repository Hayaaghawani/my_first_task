import { z } from "zod";
import { listingFiltersInputSchema } from "./listing-filters.schema.js";

export const exportRequestSchema = listingFiltersInputSchema;

export const exportMessageSchema = z.object({
  id: z.uuid(),
  filters: listingFiltersInputSchema,
  member_id: z.string().regex(/^[1-9]\d*$/).optional(),
});

export const exportIdSchema = z.uuid();

export type ExportRequestFilters = z.output<typeof exportRequestSchema>;
export type ExportMessage = z.output<typeof exportMessageSchema>;

const exportStatusFields = {
  id: exportIdSchema,
  filterKey: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.iso.datetime(),
  member_id: z.string().regex(/^[1-9]\d*$/).optional(),
};

export const exportStatusRecordSchema = z.discriminatedUnion("status", [
  z.object({
    ...exportStatusFields,
    status: z.literal("waiting"),
    attempts: z.literal(0),
  }),
  z.object({
    ...exportStatusFields,
    status: z.literal("active"),
    attempts: z.number().int().min(1).max(3),
    progress: z.number().int().min(0).max(99),
    rowsWritten: z.number().int().nonnegative(),
    lastError: z.string().optional(),
  }),
  z.object({
    ...exportStatusFields,
    status: z.literal("completed"),
    attempts: z.number().int().min(1).max(3),
    rowCount: z.number().int().nonnegative(),
  }),
  z.object({
    ...exportStatusFields,
    status: z.literal("failed"),
    attempts: z.number().int().min(0).max(3),
    lastError: z.string().min(1),
  }),
]);

export type ExportStatusRecord = z.output<typeof exportStatusRecordSchema>;
