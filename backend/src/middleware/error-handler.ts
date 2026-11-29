import type { ErrorRequestHandler } from "express";
import { AppError, ErrorCode } from "../errors/app-error.js";

type ErrorBody = {
  code: ErrorCode;
  message: string;
  field?: string;
};

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }

  if (isMalformedJson(error)) {
    return new AppError({
      status: 400,
      code: ErrorCode.INVALID_INPUT,
      publicMessage: "The request body must contain valid JSON.",
      cause: error,
    });
  }

  return new AppError({
    status: 500,
    code: ErrorCode.INTERNAL,
    publicMessage: "Something went wrong",
    cause: error,
  });
}

function isMalformedJson(error: unknown): error is { type: "entity.parse.failed" } {
  return typeof error === "object" && error !== null
    && "type" in error && error.type === "entity.parse.failed";
}

function errorBody(error: AppError): ErrorBody {
  const body: ErrorBody = {
    code: error.code,
    message: error.publicMessage,
  };

  if (error.field !== undefined) {
    body.field = error.field;
  }

  return body;
}

function logError(input: { error: AppError; method: string }): void {
  const { error, method } = input;
  const line = `${error.status} ${error.code} ${method}`;
  const write = error.status >= 500 ? console.error : console.warn;
  write(line);
}

export const errorHandler: ErrorRequestHandler = (err, request, response, next) => {
  if (response.headersSent) {
    next(err);
    return;
  }

  const error = toAppError(err);
  logError({ error, method: request.method });
  response.status(error.status).json({ error: errorBody(error) });
};
