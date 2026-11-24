import type { RequestHandler } from "express";
import type { ExportRequestFilters } from "../schemas/exports.schema.js";
import { ExportService } from "../services/export.service.js";

export class ExportsController {
  constructor(private readonly exportService: ExportService) {}

  readonly create: RequestHandler = async (request, response) => {
    const filters = response.locals.validatedBody as ExportRequestFilters;
    const { id } = await this.exportService.create({ filters });
    response.status(202).json({
      id,
      status_url: `${request.baseUrl}/${id}`,
    });
  };

  readonly getStatus: RequestHandler = async (_request, response) => {
    const id = response.locals.validatedParams as string;
    const status = await this.exportService.getStatus({ id });
    response.status(200).json(status);
  };

  readonly download: RequestHandler = async (_request, response, next) => {
    const id = response.locals.validatedParams as string;
    const file = await this.exportService.getDownload({ id });
    response.download(file.path, file.fileName, (error) => {
      if (error) next(error);
    });
  };
}
