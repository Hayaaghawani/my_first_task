import { z } from "zod";
import { COUNTRY_CORES, type CountryCode } from "../config/countries.js";

function isCountryCode(value: string): value is CountryCode {
  return Object.hasOwn(COUNTRY_CORES, value);
}

const countrySchema = z
  .string({ error: "Country is required." })
  .trim()
  .toLowerCase()
  .refine(isCountryCode, "This country is not supported.");

const categorySchema = z
  .string({ error: "Category is required." })
  .regex(/^[A-Za-z0-9_-]+$/, "Category may contain letters, numbers, underscores, and hyphens.");

const languageSchema = z.enum(["ar", "en"], {
  error: "Language must be Arabic (ar) or English (en).",
}).default("ar");

function positiveIntegerText(maximum?: number, minimum = 1) {
  let schema = z
    .string()
    .regex(/^[1-9]\d*$/, "Enter a positive whole number.")
    .refine((value) => Number.isSafeInteger(Number(value)), "The number is too large.")
    .refine((value) => Number(value) >= minimum, `Enter a value of at least ${minimum}.`);

  if (maximum !== undefined) {
    schema = schema.refine(
      (value) => Number(value) <= maximum,
      `Enter a value no greater than ${maximum}.`,
    );
  }

  return schema;
}

const optionalYear = positiveIntegerText(2100, 1900).optional();
const optionalPrice = positiveIntegerText().optional();
const toggleSchema = z.enum(["true", "false", "1", "0"], {
  error: "Choose true, false, 1, or 0.",
}).default("false");

export const listingBaseInputShape = {
  country: countrySchema,
  category: categorySchema,
  lang: languageSchema,
};

export const listingFiltersInputSchema = z
  .object({
    ...listingBaseInputShape,
    sort_by: z
      .enum(["record_posted_time_i", "post_id"], {
        error: "Choose a supported sort field.",
      })
      .default("record_posted_time_i"),
    sort_order: z.enum(["asc", "desc"], {
      error: "Sort order must be ascending (asc) or descending (desc).",
    }).default("desc"),
    title: z.string().max(200, "Title must be 200 characters or fewer.")
      .default("").transform((value) => value.trim()),
    has_images: toggleSchema,
    has_reels: toggleSchema,
    has_videos: toggleSchema,
    premium: toggleSchema,
    year_from: optionalYear,
    year_to: optionalYear,
    price_from: optionalPrice,
    price_to: optionalPrice,
    city: z.string().max(120, "City must be 120 characters or fewer.")
      .default("").transform((value) => value.trim()),
  })
  .superRefine((filters, context) => {
    for (const [fromField, toField, label] of [
      ["year_from", "year_to", "year range"],
      ["price_from", "price_to", "price range"],
    ] as const) {
      const from = filters[fromField];
      const to = filters[toField];
      if (from !== undefined && to !== undefined && Number(from) > Number(to)) {
        context.addIssue({
          code: "custom",
          path: [fromField],
          message: `The start of the ${label} must not exceed its end.`,
        });
      }
    }
  });

export type ListingFiltersInput = z.output<typeof listingFiltersInputSchema>;
export type NormalizedListingFilters = ReturnType<typeof normalizeListingFilters>;

export function normalizeListingFilters(filters: ListingFiltersInput) {
  return {
    country: filters.country,
    countryCore: COUNTRY_CORES[filters.country],
    category: filters.category,
    lang: filters.lang,
    sortBy: filters.sort_by,
    sortOrder: filters.sort_order,
    title: filters.title,
    hasImages: filters.has_images === "true" || filters.has_images === "1",
    hasReels: filters.has_reels === "true" || filters.has_reels === "1",
    hasVideos: filters.has_videos === "true" || filters.has_videos === "1",
    premium: filters.premium === "true" || filters.premium === "1",
    city: filters.city,
    ...(filters.year_from === undefined ? {} : { yearFrom: Number(filters.year_from) }),
    ...(filters.year_to === undefined ? {} : { yearTo: Number(filters.year_to) }),
    ...(filters.price_from === undefined ? {} : { priceFrom: Number(filters.price_from) }),
    ...(filters.price_to === undefined ? {} : { priceTo: Number(filters.price_to) }),
  };
}
