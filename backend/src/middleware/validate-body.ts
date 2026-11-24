import type { RequestHandler } from "express";
import type { ZodType } from "zod";
import { AppError, ErrorCode } from "../errors/app-error.js";

export function validateBody<TOutput>(schema: ZodType<TOutput>): RequestHandler {
  return (request, response, next) => {
    const result = schema.safeParse(request.body);
    if (!result.success) {
      const issue = result.error.issues[0];
      const field = issue && typeof issue.path[0] === "string"
        ? issue.path[0]
        : undefined;

      next(new AppError({
        status: 400,
        code: ErrorCode.INVALID_INPUT,
        publicMessage: issue?.message ?? "The request body is invalid.",
        ...(field === undefined ? {} : { field }),
        cause: result.error,
      }));
      return;
    }

    response.locals.validatedBody = result.data;
    next();
  };
}
