import type { RequestHandler, Response } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import type { AppConfig } from "../config/env.js";
import { AppError, ErrorCode } from "../errors/app-error.js";

const INVALID_TOKEN_BODY = { error: "invalid_token" } as const;
const EXPECTED_CLAIMS = ["aud", "exp", "iat", "iss", "roles", "sub"];

function rejectInvalidToken(response: Response): void {
  response.set("WWW-Authenticate", "Bearer"); // standard http response header indicating that the server expects a Bearer token for authentication
  response.status(401).json(INVALID_TOKEN_BODY);
}

function isExpectedPayload(
  payload: string | JwtPayload,
  issuer: string,
  audience: string,
): payload is JwtPayload & { sub: string; roles: string[]; iss: string; aud: string; iat: number; exp: number } {
  if (typeof payload !== "object" || payload === null) return false;
  if (Object.keys(payload).sort().join(",") !== EXPECTED_CLAIMS.join(",")) return false;
  return typeof payload.sub === "string"
    && /^[1-9]\d*$/.test(payload.sub)
    && Array.isArray(payload.roles)
    && payload.roles.length > 0
    && payload.roles.every((role) => typeof role === "string" && role.length > 0)
    && payload.iss === issuer
    && payload.aud === audience
    && Number.isSafeInteger(payload.iat)
    && Number.isSafeInteger(payload.exp);
}

export function requireAuth(jwtConfig: AppConfig["jwt"]): RequestHandler {
  return (request, response, next) => {
    const authorization = request.get("Authorization");
    const match = authorization?.match(/^Bearer\s+(\S+)$/i); // the regex describes a Bearer token with one or more non-whitespace characters after the "Bearer" prefix
    
    const token = match?.[1]; // index 1 of the match array contains the captured token value, if the regex matched successfully
    if (token === undefined) {
      rejectInvalidToken(response);
      return;
    }

    let payload: string | JwtPayload;
    try {
      payload = jwt.verify(token, jwtConfig.secret, {
        algorithms: ["HS256"],
        issuer: jwtConfig.issuer,
        audience: jwtConfig.audience,
      });
    } catch {
      rejectInvalidToken(response);
      return;
    }

    if (!isExpectedPayload(payload, jwtConfig.issuer, jwtConfig.audience)) {
      rejectInvalidToken(response);
      return;
    }

    request.user = { id: payload.sub, roles: payload.roles };
    next();
  };
}

export function requireRole(requiredRole: string): RequestHandler {
  return (request, response, next) => {
    if (request.user === undefined) {
      rejectInvalidToken(response);
      return;
    }

    if (!request.user.roles.includes(requiredRole)) {
      next(new AppError({
        status: 403,
        code: ErrorCode.FORBIDDEN,
        publicMessage: "You do not have permission to access this resource.",
      }));
      return;
    }

    next();
  };
}
