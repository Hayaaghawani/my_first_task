import { z } from "zod";
import { COUNTRY_CORES } from "../config/countries.js";
import {
  listingBaseInputShape,
  listingFiltersInputSchema,
  normalizeListingFilters,
} from "./listing-filters.schema.js";

function positiveInteger(maximum = Number.MAX_SAFE_INTEGER) {
  return z
    .string()
    .regex(/^[1-9]\d*$/, "Enter a positive whole number.")
    .transform(Number)
    .refine(Number.isSafeInteger, "The number is too large.")
    .refine((value) => value <= maximum, `Enter a value no greater than ${maximum}.`);
}

const cityOptionsInputSchema = z.object(listingBaseInputShape);

export const cityOptionsQuerySchema = cityOptionsInputSchema.transform((query) => ({
  ...query,
  countryCore: COUNTRY_CORES[query.country],
}));

const listingsInputSchema = listingFiltersInputSchema
  .extend({
    page: z.string().default("1").pipe(positiveInteger()),
    per_page: z.string().default("20").pipe(positiveInteger(50)),
  })
  .superRefine((query, context) => {
    if (!Number.isSafeInteger((query.page - 1) * query.per_page)) {
      context.addIssue({
        code: "custom",
        path: ["page"],
        message: "Choose a smaller page number.",
      });
    }
  });

export const memberListingsQuerySchema = z.object({
  page: z.string().default("1").pipe(positiveInteger()),
}).superRefine((query, context) => {
  if (!Number.isSafeInteger((query.page - 1) * 20)) {
    context.addIssue({
      code: "custom",
      path: ["page"],
      message: "Choose a smaller page number.",
    });
  }
});

export const listingsQuerySchema = listingsInputSchema.transform((query) => ({
  ...normalizeListingFilters(query),
  page: query.page,
  perPage: query.per_page,
}));

export type CityOptionsQuery = z.output<typeof cityOptionsQuerySchema>;
export type ListingsQuery = z.output<typeof listingsQuerySchema>;
export type MemberListingsQuery = z.output<typeof memberListingsQuerySchema>;
