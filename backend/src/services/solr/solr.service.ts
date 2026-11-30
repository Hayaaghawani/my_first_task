import { AppError, ErrorCode } from "../../errors/app-error.js";
import type { CityOptionsQuery, ListingsQuery, NormalizedListingFilters } from "../../schemas/index.js";
import type {
  ListingItem,
  ListingSearchResult,
  ListingsGateway,
  MemberListing,
  MemberListingsRequest,
  MemberListingsResult,
} from "../listings-gateway.js";
import { SolrQueryBuilder } from "./solr-query.builder.js";

export type SolrExportPage = {
  total: number;
  items: ListingItem[];
  nextCursorMark: string;
};

type SolrRecord = Record<string, unknown>;
type SolrFieldValue = string | number | null | readonly (string | number | null)[];
type SolrListingDocument = {
  post_id?: SolrFieldValue;
  title_t?: SolrFieldValue;
  price_d?: SolrFieldValue;
  price_currency_code_s?: SolrFieldValue;
  city_name_s?: SolrFieldValue;
  city_name_en_s?: SolrFieldValue;
  record_posted_dt?: SolrFieldValue;
  image_uri_s?: SolrFieldValue;
  image_count_i?: SolrFieldValue;
};

const IMAGE_PREVIEW_BASE_URL = "https://arbokv2-images.sooqdev1.com/previews/640x480";

function isRecord(value: unknown): value is SolrRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstValue(value: SolrFieldValue | undefined): string | number | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" || typeof first === "number" ? first : null;
}

function stringValue(value: SolrFieldValue | undefined): string {
  const first = firstValue(value);
  return first === null ? "" : String(first);
}

function mapImagePath(value: SolrFieldValue | undefined): string {
  const imageUri = stringValue(value);
  return imageUri
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function mapListingDocument(
  document: SolrListingDocument,
  language: ListingsQuery["lang"],
): ListingItem {
  const id = firstValue(document.post_id);
  if (id === null) {
    throw new AppError({
      status: 502,
      code: ErrorCode.SOLR_ERROR,
      publicMessage: "The search service returned an invalid listing.",
    });
  }

  const imagePath = mapImagePath(document.image_uri_s);
  const cityValue = language === "en"
    ? document.city_name_en_s
    : document.city_name_s;
  const imageCount = firstValue(document.image_count_i);

  return {
    id,
    title: stringValue(document.title_t),
    price: firstValue(document.price_d),
    currency: stringValue(document.price_currency_code_s),
    city: stringValue(cityValue),
    image: imagePath ? `${IMAGE_PREVIEW_BASE_URL}/${imagePath}.webp` : "",
    image_count: imageCount ?? 0,
  };
}

function nullableStringValue(value: SolrFieldValue | undefined): string | null {
  const first = firstValue(value);
  return first === null ? null : String(first);
}

function mapMemberListingDocument(value: unknown): MemberListing {
  const document = asListingDocument(value);
  const postId = firstValue(document.post_id);
  if (postId === null) {
    throw new AppError({
      status: 502,
      code: ErrorCode.SOLR_ERROR,
      publicMessage: "The search service returned an invalid listing.",
    });
  }
  return {
    post_id: postId,
    title_t: nullableStringValue(document.title_t),
    price_d: firstValue(document.price_d),
    price_currency_code_s: nullableStringValue(document.price_currency_code_s),
    city_name_en_s: nullableStringValue(document.city_name_en_s),
    record_posted_dt: nullableStringValue(document.record_posted_dt),
  };
}

function asListingDocument(value: unknown): SolrListingDocument {
  if (!isRecord(value)) {
    throw new AppError({
      status: 502,
      code: ErrorCode.SOLR_ERROR,
      publicMessage: "The search service returned an invalid response.",
    });
  }
  return value as SolrListingDocument;
}

function asSolrFailure(error: unknown): AppError {
  if (error instanceof Error && error.name === "TimeoutError") {
    return new AppError({
      status: 504,
      code: ErrorCode.SOLR_TIMEOUT,
      publicMessage: "The search service took too long to respond. Please try again.",
      cause: error,
    });
  }

  return new AppError({
    status: 503,
    code: ErrorCode.SOLR_UNAVAILABLE,
    publicMessage: "The search service is temporarily unavailable. Please try again.",
    cause: error,
  });
}

export class SolrService implements ListingsGateway {
  private readonly queryBuilder: SolrQueryBuilder;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    queryBuilder: SolrQueryBuilder;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
  }) {
    this.queryBuilder = options.queryBuilder;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async search(query: ListingsQuery): Promise<ListingSearchResult> {
    const url = this.queryBuilder.buildListingsUrl({
      query,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    const body = await this.requestJson(url);
    const response = body.response;

    if (
      !isRecord(response)
      || !Number.isSafeInteger(response.numFound)
      || !Array.isArray(response.docs)
    ) {
      throw this.invalidSolrResponse("The search service returned an invalid response.");
    }

    return {
      total: response.numFound as number,
      items: response.docs.map((document) =>
        mapListingDocument(asListingDocument(document), query.lang)),
    };
  }

  async searchMemberListings(input: MemberListingsRequest): Promise<MemberListingsResult> {
    const url = this.queryBuilder.buildMemberListingsUrl(input);
    const body = await this.requestJson(url);
    const response = body.response;
    if (
      !isRecord(response)
      || !Number.isSafeInteger(response.numFound)
      || !Array.isArray(response.docs)
    ) {
      throw this.invalidSolrResponse("The search service returned an invalid member listing response.");
    }
    return {
      page: input.page,
      total: response.numFound as number,
      listings: response.docs.map(mapMemberListingDocument),
    };
  }

  async exportPage(input: {
    filters: NormalizedListingFilters;
    nowSeconds: number;
    cursorMark: string;
    rows: number;
    signal?: AbortSignal;
  }): Promise<SolrExportPage> {
    const url = this.queryBuilder.buildExportPageUrl(input);
    const body = await this.requestJson(url, input.signal);
    const response = body.response;

    if (
      !isRecord(response)
      || !Number.isSafeInteger(response.numFound)
      || !Array.isArray(response.docs)
      || typeof body.nextCursorMark !== "string"
    ) {
      throw this.invalidSolrResponse("The search service returned an invalid export page.");
    }

    return {
      total: response.numFound as number,
      items: response.docs.map((document) =>
        mapListingDocument(asListingDocument(document), input.filters.lang)),
      nextCursorMark: body.nextCursorMark,
    };
  }

  async listCities(query: CityOptionsQuery): Promise<string[]> {
    const url = this.queryBuilder.buildCitiesUrl({
      query,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    const body = await this.requestJson(url);
    const facetCounts = body.facet_counts;
    const facetField = query.lang === "en" ? "city_name_en_s" : "city_name_s";
    const facetFields = isRecord(facetCounts) ? facetCounts.facet_fields : undefined;
    const values = isRecord(facetFields) ? facetFields[facetField] : undefined;

    if (!Array.isArray(values) || values.length % 2 !== 0) {
      throw this.invalidSolrResponse("The city list service returned an invalid response.");
    }

    return [...new Set(values.filter(
      (value, index): value is string => index % 2 === 0 && typeof value === "string",
    ))].sort((left, right) => left.localeCompare(right, query.lang));
  }

  private async requestJson(url: URL, signal?: AbortSignal): Promise<SolrRecord> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        signal: signal === undefined
          ? AbortSignal.timeout(this.timeoutMs)
          : AbortSignal.any([AbortSignal.timeout(this.timeoutMs), signal]),
      });
    } catch (error) {
      throw asSolrFailure(error);
    }

    if (!response.ok) {
      const responseText = typeof response.text === "function"
        ? (await response.text().catch(() => "")).trim().slice(0, 2_000)
        : "";
      const sort = url.searchParams.get("sort");
      const cursorMark = url.searchParams.get("cursorMark");
      const requestDetails = [
        ...(sort === null ? [] : [`sort=${sort}`]),
        ...(cursorMark === null ? [] : [`cursorMark=${cursorMark}`]),
      ].join(", ");
      throw new AppError({
        status: 502,
        code: ErrorCode.SOLR_ERROR,
        publicMessage: "The search service returned an error. Please try again.",
        cause: new Error([
          `Solr returned HTTP ${response.status} for ${url.pathname}`,
          requestDetails,
          responseText,
        ].filter(Boolean).join("; ")),
      });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw this.invalidSolrResponse("The search service returned an invalid response.", error);
    }

    if (!isRecord(body)) {
      throw this.invalidSolrResponse("The search service returned an invalid response.");
    }
    return body;
  }

  private invalidSolrResponse(message: string, cause?: unknown): AppError {
    return new AppError({
      status: 502,
      code: ErrorCode.SOLR_ERROR,
      publicMessage: message,
      ...(cause === undefined ? {} : { cause }),
    });
  }
}
