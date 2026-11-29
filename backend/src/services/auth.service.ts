import bcrypt from "bcryptjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { MemcachedCache } from "../cache/memcached-cache.js";
import type { AppConfig } from "../config/env.js";
import { LOGIN_MEMBER, MEMBER_ROLES } from "../queries/auth.js";

type MemberLoginRow = RowDataPacket & { id: number; M_passw: string };
type MemberRoleRow = RowDataPacket & { item_name: string };

const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export type LoginResult = {
  access_token: string;
  token_type: "Bearer";
  expires_in: 900;
  refresh_token: string;
};

export function normalizePhoneNumber(value: string): string | null {
  const englishDigits = value.replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
  let normalized = englishDigits.replace(/[\s\-()[\]]/g, "");
  if (normalized.startsWith("+")) normalized = normalized.slice(1);
  else if (normalized.startsWith("00")) normalized = normalized.slice(2);
  return /^\d{8,15}$/.test(normalized) ? normalized : null;
}

export class AuthService {
  constructor(
    private readonly database: Pool,
    private readonly cache: Pick<MemcachedCache, "set">,
    private readonly jwtConfig: AppConfig["jwt"],
    private readonly passwordSalt: string,
  ) {}

  async login(input: { phone: string; password: string }): Promise<LoginResult | null> {
    const phone = normalizePhoneNumber(input.phone);
    if (phone === null) return null;

    const [members] = await this.database.execute<MemberLoginRow[]>(LOGIN_MEMBER, [phone]);
    if (members.length !== 1) return null;
    const member = members[0];
    if (member === undefined || !(await verifyPassword(input.password, member.M_passw, this.passwordSalt))) {
      return null;
    }

    const [roleRows] = await this.database.execute<MemberRoleRow[]>(MEMBER_ROLES, [member.id]);
    const roles = [...new Set(["member", ...roleRows.map((row) => row.item_name)])];
    const accessToken = jwt.sign(
      { sub: String(member.id), roles },
      this.jwtConfig.secret,
      {
        algorithm: "HS256",
        expiresIn: 900,
        issuer: this.jwtConfig.issuer,
        audience: this.jwtConfig.audience,
      },
    );

    const refreshToken = randomBytes(32).toString("base64url");
    const refreshTokenHash = createHash("sha256").update(refreshToken).digest("hex");
    await this.cache.set({
      key: `auth:refresh:${refreshTokenHash}`,
      value: { memberId: member.id },
      ttlSeconds: REFRESH_TOKEN_TTL_SECONDS,
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 900,
      refresh_token: refreshToken,
    };
  }
}

export async function verifyPassword(plain: string, stored: string, salt: string): Promise<boolean> {
  const legacy = createHash("md5").update(salt + plain, "utf8").digest("hex");
  if (/^[a-f0-9]{32}$/.test(stored)) {
    return timingSafeEqual(Buffer.from(legacy, "utf8"), Buffer.from(stored, "utf8"));
  }

  const bcryptHash = stored.replace(/^\$2y\$/, "$2b$");
  return bcrypt.compare(legacy, bcryptHash);
}
