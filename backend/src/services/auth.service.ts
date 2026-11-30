import bcrypt from "bcryptjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { MemcachedCache } from "../cache/memcached-cache.js";
import type { AppConfig } from "../config/env.js";
import { LOGIN_MEMBER, MEMBER_ACTIVE, MEMBER_ROLES } from "../queries/auth.js";

type MemberLoginRow = RowDataPacket & { id: number; M_passw: string };
type MemberRoleRow = RowDataPacket & { item_name: string };
type StoredRefreshToken = { memberId: number; expiresAt: number };

const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_FAILURE_PREFIX = "auth:login-failures:";

export const LOGIN_RATE_LIMITED = "rate_limited" as const;
export type LoginAttemptResult = LoginResult | null | typeof LOGIN_RATE_LIMITED;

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
    private readonly cache: Pick<MemcachedCache, "delete" | "get" | "increment" | "set">,
    private readonly jwtConfig: AppConfig["jwt"],
    private readonly passwordSalt: string,
  ) {}

  async login(input: { phone: string; password: string; ip: string }): Promise<LoginAttemptResult> {
    const failureKey = this.loginFailureKey(input.ip);
    if (await this.getLoginFailureCount(failureKey) >= MAX_LOGIN_FAILURES) return LOGIN_RATE_LIMITED;

    const phone = normalizePhoneNumber(input.phone);
    if (phone === null) return this.recordLoginFailure(failureKey);

    const [members] = await this.database.execute<MemberLoginRow[]>(LOGIN_MEMBER, [phone]);
    if (members.length !== 1) return this.recordLoginFailure(failureKey);
    const member = members[0];
    if (member === undefined || !(await verifyPassword(input.password, member.M_passw, this.passwordSalt))) {
      return this.recordLoginFailure(failureKey);
    }

    const [roleRows] = await this.database.execute<MemberRoleRow[]>(MEMBER_ROLES, [member.id]);
    const roles = [...new Set(["member", ...roleRows.map((row) => row.item_name)])];
    await this.cache.delete(failureKey);
    return this.issueTokenPair(member.id, roles);
  }

  async recordFailedLogin(ip: string): Promise<typeof LOGIN_RATE_LIMITED | null> {
    const key = this.loginFailureKey(ip);
    if (await this.getLoginFailureCount(key) >= MAX_LOGIN_FAILURES) return LOGIN_RATE_LIMITED;
    return this.recordLoginFailure(key);
  }

  async refresh(input: { refreshToken: string }): Promise<LoginResult | null> {
    const key = this.refreshTokenKey(input.refreshToken);
    const stored = await this.cache.get<unknown>(key);
    if (!isStoredRefreshToken(stored) || stored.expiresAt <= Date.now()) return null;

    // DELETE is an atomic Memcached operation. Only the request that actually deletes
    // the key may rotate it; concurrent requests that read it first lose this race.
    const consumed = await this.cache.delete(key);
    if (!consumed) return null;

    const [activeMembers] = await this.database.execute<RowDataPacket[]>(MEMBER_ACTIVE, [stored.memberId]);
    if (activeMembers.length !== 1) return null;

    const [roleRows] = await this.database.execute<MemberRoleRow[]>(MEMBER_ROLES, [stored.memberId]);
    const roles = [...new Set(["member", ...roleRows.map((row) => row.item_name)])];
    return this.issueTokenPair(stored.memberId, roles);
  }

  async logout(input: { refreshToken: string }): Promise<void> {
    await this.cache.delete(this.refreshTokenKey(input.refreshToken));
  }

  private async issueTokenPair(memberId: number, roles: string[]): Promise<LoginResult> {
    const accessToken = jwt.sign(
      { sub: String(memberId), roles },
      this.jwtConfig.secret,
      {
        algorithm: "HS256",
        expiresIn: 900,
        issuer: this.jwtConfig.issuer,
        audience: this.jwtConfig.audience,
      },
    );

    const refreshToken = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000;
    await this.cache.set({
      key: this.refreshTokenKey(refreshToken),
      value: { memberId, expiresAt },
      ttlSeconds: REFRESH_TOKEN_TTL_SECONDS,
    });

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 900,
      refresh_token: refreshToken,
    };
  }

  private refreshTokenKey(token: string): string {
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    return `auth:refresh:${tokenHash}`;
  }

  private loginFailureKey(ip: string): string {
    const ipHash = createHash("sha256").update(ip, "utf8").digest("hex");
    return `${LOGIN_FAILURE_PREFIX}${ipHash}`;
  }

  private async getLoginFailureCount(key: string): Promise<number> {
    const count = await this.cache.get<unknown>(key);
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
  }

  private async recordLoginFailure(key: string): Promise<typeof LOGIN_RATE_LIMITED | null> {
    const count = await this.cache.increment(key, LOGIN_FAILURE_WINDOW_SECONDS);
    return count > MAX_LOGIN_FAILURES ? LOGIN_RATE_LIMITED : null;
  }
}

function isStoredRefreshToken(value: unknown): value is StoredRefreshToken {
  return typeof value === "object" && value !== null
    && "memberId" in value && typeof value.memberId === "number"
    && Number.isSafeInteger(value.memberId) && value.memberId > 0
    && "expiresAt" in value && typeof value.expiresAt === "number"
    && Number.isSafeInteger(value.expiresAt);
}

export async function verifyPassword(plain: string, stored: string, salt: string): Promise<boolean> {
  const legacy = createHash("md5").update(salt + plain, "utf8").digest("hex");
  if (/^[a-f0-9]{32}$/.test(stored)) {
    return timingSafeEqual(Buffer.from(legacy, "utf8"), Buffer.from(stored, "utf8"));
  }

  const bcryptHash = stored.replace(/^\$2y\$/, "$2b$");
  return bcrypt.compare(legacy, bcryptHash);
}
