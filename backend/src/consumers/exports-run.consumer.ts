import type { Channel, ConsumeMessage } from "amqplib";
import { ExportRowLimitError } from "../services/csv-export.service.js";
import { ExportJobProcessor, logWorkerFailure } from "../services/export-job-processor.js";
import { exportMessageSchema } from "../schemas/exports.schema.js";

export class ExportsRunConsumer {
  constructor(private readonly processor: ExportJobProcessor) {}

  async handle(input: {
    message: ConsumeMessage;
    channel: Channel;
    signal: AbortSignal;
  }): Promise<void> {
    const { message, channel, signal } = input;
    const parsedMessage = parseExportMessage(message);
    if (parsedMessage === null) {
      channel.reject(message, false);
      return;
    }

    try {
      await this.processor.process({
        message: parsedMessage,
        attempt: getAttemptNumber(message),
        signal,
      });
      if (!signal.aborted) channel.ack(message);
    } catch (error) {
      if (signal.aborted) return;
      logWorkerFailure({ id: parsedMessage.id, error });
      channel.reject(message, !(error instanceof ExportRowLimitError));
    }
  }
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

function getAttemptNumber(message: ConsumeMessage): number {
  const deliveryCount = message.properties.headers?.["x-delivery-count"];
  if (typeof deliveryCount === "number" && Number.isSafeInteger(deliveryCount)
    && deliveryCount >= 0) {
    return Math.min(deliveryCount + 1, 3);
  }
  return message.fields.redelivered ? 2 : 1;
}
