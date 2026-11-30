import type { CityOptionsQuery, ListingsQuery, MemberListingsQuery } from "../schemas/index.js";

export type MemberListing = {
  post_id: string | number;
  title_t: string | null;
  price_d: string | number | null;
  price_currency_code_s: string | null;
  city_name_en_s: string | null;
  record_posted_dt: string | null;
};

export type MemberListingsRequest = MemberListingsQuery & { memberId: string };

export type MemberListingsResult = {
  page: number;
  total: number;
  listings: MemberListing[];
};

export type ListingItem = {
  id: number | string;
  title: string;
  price: number | string | null;
  currency: string;
  city: string;
  image: string;
  image_count: number | string;
};

export type ListingSearchResult = {
  total: number;
  items: ListingItem[];
};

export interface ListingsGateway {
  search(query: ListingsQuery): Promise<ListingSearchResult>;
  searchMemberListings(query: MemberListingsRequest): Promise<MemberListingsResult>;
  listCities(query: CityOptionsQuery): Promise<string[]>;
}
