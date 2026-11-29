import type { Channel, ConsumeMessage } from "amqplib";
import type { ExportStore } from "../exports/index.js";
import { exportIdSchema, exportMessageSchema, type ExportStatusRecord } from "../schemas/index.js";
import { logWorkerFailure } from "../services/index.js";

export class ExportsFailedConsumer {
  constructor(private readonly store: Pick<ExportStore, "get" | "save">) {}

  async handle(input: { message: ConsumeMessage; channel: Channel }): Promise<void> {
    const { message, channel } = input;
    const id = extractExportId(message);
    if (id === null) {
      channel.ack(message);
      return;
    }

    const messageIsInvalid = parseExportMessage(message) === null;
    try {
      const record = await this.store.get(id);
      if (record === null || record.status === "completed" || record.status === "failed") {
        channel.ack(message);
        return;
      }

      const attempts = record.status === "active" ? record.attempts : 0;
      const lastError = failedMessage({ record, messageIsInvalid });
      await this.store.save({
        id: record.id,
        filterKey: record.filterKey,
        createdAt: record.createdAt,
        ...(record.member_id === undefined ? {} : { member_id: record.member_id }),
        status: "failed",
        attempts,
        lastError,
      });
      channel.ack(message);
    } catch (error) {
      logWorkerFailure({ id, error });
      channel.reject(message, true);
    }
  }
}

function failedMessage(input: {
  record: Exclude<ExportStatusRecord, { status: "completed" | "failed" }>;
  messageIsInvalid: boolean;
}): string {
  if (input.messageIsInvalid) return "The export request message was invalid.";
  if (input.record.status === "active" && input.record.lastError) {
    return input.record.lastError;
  }
  return "The export could not be completed after its allowed attempts.";
}

function parseExportMessage(message: ConsumeMessage) {
  let value: unknown;
  try {
    value = JSON.parse(message.content.toString("utf8"));
  } catch {
    return null;
  }
  const result = exportMessageSchema.safeParse(value);
  return result.success ? result.data : null;
}

function extractExportId(message: ConsumeMessage): string | null {
  let value: unknown;
  try {
    value = JSON.parse(message.content.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !("id" in value)) return null;
  const result = exportIdSchema.safeParse(value.id);
  return result.success ? result.data : null;
}
