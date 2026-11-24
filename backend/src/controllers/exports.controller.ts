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
}
