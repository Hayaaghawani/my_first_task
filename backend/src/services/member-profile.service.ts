import type { Pool, RowDataPacket } from "mysql2/promise";
import { MEMBER_PROFILE_BY_ID } from "../queries/member-profile.js";

type MemberProfileRow = RowDataPacket & {
  id: number;
  M_fisrt_name: string | null;
  M_last_name: string | null;
  lang: string | null;
  countries_id: number | null;
};

export type MemberProfile = {
  id: number;
  M_fisrt_name: string | null;
  M_last_name: string | null;
  lang: string | null;
  countries_id: number | null;
};

export class MemberProfileService {
  constructor(private readonly database: Pool) {}

  async getById(id: string): Promise<MemberProfile | null> {
    const [rows] = await this.database.execute<MemberProfileRow[]>(MEMBER_PROFILE_BY_ID, [id]);
    const row = rows[0];
    if (row === undefined) return null;

    return {
      id: row.id,
      M_fisrt_name: row.M_fisrt_name,
      M_last_name: row.M_last_name,
      lang: row.lang,
      countries_id: row.countries_id,
    };
  }
}
