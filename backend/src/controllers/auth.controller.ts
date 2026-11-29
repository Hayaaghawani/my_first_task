import type { RequestHandler } from "express";
import { AuthService, LOGIN_RATE_LIMITED } from "../services/index.js";

const INVALID_CREDENTIALS = { error: "invalid_credentials" } as const;

export class AuthController {
  constructor(private readonly authService: AuthService) {}

  readonly login: RequestHandler = async (request, response) => {
    try {
      const { phone, password } = request.body ?? {};
      const ip = request.ip || request.socket.remoteAddress || "unknown";
      if (typeof phone !== "string" || typeof password !== "string" || password.length === 0) {
        const result = await this.authService.recordFailedLogin(ip);
        if (result === LOGIN_RATE_LIMITED) {
          response.status(429).json({ error: "too_many_attempts" });
          return;
        }
        response.status(401).json(INVALID_CREDENTIALS);
        return;
      }

      const result = await this.authService.login({ phone, password, ip });
      if (result === LOGIN_RATE_LIMITED) {
        response.status(429).json({ error: "too_many_attempts" });
        return;
      }
      if (result === null) {
        response.status(401).json(INVALID_CREDENTIALS);
        return;
      }
      response.status(200).json(result);
    } catch {
      response.status(401).json(INVALID_CREDENTIALS);
    }
  };

  readonly refresh: RequestHandler = async (request, response) => {
    const refreshToken = request.body?.refresh_token;
    if (typeof refreshToken !== "string" || refreshToken.length === 0) {
      response.status(401).json({ error: "invalid_refresh_token" });
      return;
    }

    const result = await this.authService.refresh({ refreshToken });
    if (result === null) {
      response.status(401).json({ error: "invalid_refresh_token" });
      return;
    }
    response.status(200).json(result);
  };

  readonly logout: RequestHandler = async (request, response) => {
    const refreshToken = request.body?.refresh_token;
    if (typeof refreshToken === "string" && refreshToken.length > 0) {
      await this.authService.logout({ refreshToken });
    }
    response.status(204).end();
  };
}
