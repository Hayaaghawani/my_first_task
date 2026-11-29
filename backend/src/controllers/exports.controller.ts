import type { RequestHandler } from "express";
import type { ExportRequestFilters } from "../schemas/index.js";
import { ExportService } from "../services/index.js";

export class ExportsController {
  constructor(private readonly exportService: ExportService) {}

  readonly create: RequestHandler = async (request, response) => {
    const filters = response.locals.validatedBody as ExportRequestFilters;
    const memberId = request.user?.id;
    if (memberId === undefined) throw new Error("Authenticated export request is missing a user.");
    const { id } = await this.exportService.create({ filters, memberId });
    response.status(202).json({
      id,
      status_url: `${request.baseUrl}/${id}`,
    });
  };

  readonly getStatus: RequestHandler = async (request, response) => {
    const id = response.locals.validatedParams as string;
    const memberId = request.user?.id;
    if (memberId === undefined) throw new Error("Authenticated export request is missing a user.");
    const status = await this.exportService.getStatus({ id, memberId });
    response.status(200).json(status);
  };

  readonly download: RequestHandler = async (request, response, next) => {
    const id = response.locals.validatedParams as string;
    const memberId = request.user?.id;
    if (memberId === undefined) throw new Error("Authenticated export request is missing a user.");
    const file = await this.exportService.getDownload({ id, memberId });
    response.download(file.path, file.fileName, (error) => {
      if (error) next(error);
    });
  };

  readonly listAll: RequestHandler = async (_request, response) => {
    const exports = await this.exportService.listAll();
    response.status(200).json({ exports });
  };
}
