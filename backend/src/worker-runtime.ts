import type { Channel, ChannelModel, ConfirmChannel } from "amqplib";
import { EXPORTS_FAILED_QUEUE, EXPORTS_RUN_QUEUE } from "./rabbit.js";
import { ExportsFailedConsumer } from "./consumers/exports-failed.consumer.js";
import { ExportsRunConsumer } from "./consumers/exports-run.consumer.js";

type WorkerRuntimeDependencies = {
  runChannel: Channel;
  failedChannel: Channel;
  topologyChannel: ConfirmChannel;
  connection: ChannelModel;
  runConsumer: ExportsRunConsumer;
  failedConsumer: ExportsFailedConsumer;
};

export class ExportWorkerRuntime {
  private readonly runChannel: Channel;
  private readonly failedChannel: Channel;
  private readonly topologyChannel: ConfirmChannel;
  private readonly connection: ChannelModel;
  private readonly runConsumer: ExportsRunConsumer;
  private readonly failedConsumer: ExportsFailedConsumer;
  private readonly runAbortController = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();
  private runConsumerTag: string | null = null;
  private failedConsumerTag: string | null = null;
  private shutdownPromise: Promise<void> | null = null;

  constructor(dependencies: WorkerRuntimeDependencies) {
    this.runChannel = dependencies.runChannel;
    this.failedChannel = dependencies.failedChannel;
    this.topologyChannel = dependencies.topologyChannel;
    this.connection = dependencies.connection;
    this.runConsumer = dependencies.runConsumer;
    this.failedConsumer = dependencies.failedConsumer;
  }

  async start(): Promise<void> {
    await this.runChannel.prefetch(2);
    await this.failedChannel.prefetch(1);

    const runConsumer = await this.runChannel.consume(EXPORTS_RUN_QUEUE, (message) => {
      if (message !== null) {
        this.track(this.runConsumer.handle({
          message,
          channel: this.runChannel,
          signal: this.runAbortController.signal,
        }));
      }
    });
    this.runConsumerTag = runConsumer.consumerTag;

    const failedConsumer = await this.failedChannel.consume(EXPORTS_FAILED_QUEUE, (message) => {
      if (message !== null) {
        this.track(this.failedConsumer.handle({ message, channel: this.failedChannel }));
      }
    });
    this.failedConsumerTag = failedConsumer.consumerTag;
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise;

    this.shutdownPromise = (async () => {
      console.log("Worker shutting down; returning active exports to RabbitMQ.");
      const cancellations: Promise<unknown>[] = [];
      if (this.runConsumerTag !== null) {
        cancellations.push(this.runChannel.cancel(this.runConsumerTag));
      }
      if (this.failedConsumerTag !== null) {
        cancellations.push(this.failedChannel.cancel(this.failedConsumerTag));
      }
      await Promise.allSettled(cancellations);

      this.runAbortController.abort(new Error("Worker is shutting down."));
      await Promise.allSettled([...this.inFlight]);
      await Promise.allSettled([
        this.runChannel.close(),
        this.failedChannel.close(),
        this.topologyChannel.close(),
        this.connection.close(),
      ]);
      console.log("Worker stopped.");
    })();
    return this.shutdownPromise;
  }

  private track(operation: Promise<void>): void {
    let tracked: Promise<void>;
    tracked = operation
      .catch((error: unknown) => {
        console.error("Worker message handler failed.", error);
      })
      .finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }
}
