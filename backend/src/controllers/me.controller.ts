import type { RequestHandler } from "express";
import { AppError, ErrorCode } from "../errors/app-error.js";
import { MemberProfileService } from "../services/index.js";

export class MeController {
  constructor(private readonly memberProfileService: MemberProfileService) {}

  readonly getProfile: RequestHandler = async (request, response) => {
    const memberId = request.user?.id;
    if (memberId === undefined) {
      response.set("WWW-Authenticate", "Bearer");
      response.status(401).json({ error: "invalid_token" });
      return;
    }
    const profile = await this.memberProfileService.getById(memberId);
    if (profile === null) {
      throw new AppError({
        status: 404,
        code: ErrorCode.NOT_FOUND,
        publicMessage: "The authenticated member profile was not found.",
      });
    }

    response.status(200).json(profile);
  };
}
