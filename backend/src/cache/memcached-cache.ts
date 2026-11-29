import memjs = require("memjs");
import type { AppConfig } from "../config/env.js";

export class MemcachedCache {
  private readonly client: ReturnType<typeof memjs.Client.create>;

  constructor(config: AppConfig["memcached"]) {
    this.client = memjs.Client.create(`${config.host}:${config.port}`);
  }

  get<TValue>(key: string): Promise<TValue | null> {
    return new Promise((resolve, reject) => {
      this.client.get(key, (error, value) => {
        if (error) {
          reject(error);
          return;
        }
        if (value === null) {
          resolve(null);
          return;
        }

        try {
          resolve(JSON.parse(value.toString()) as TValue);
        } catch (parseError) {
          reject(parseError);
        }
      });
    });
  }

  set<TValue>(input: { key: string; value: TValue; ttlSeconds: number }): Promise<void> {
    return new Promise((resolve, reject) => {
      this.client.set(input.key, JSON.stringify(input.value), { expires: input.ttlSeconds }, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  add<TValue>(input: { key: string; value: TValue; ttlSeconds: number }): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.client.add(
        input.key,
        JSON.stringify(input.value),
        { expires: input.ttlSeconds },
        (error, added) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(added === true);
        },
      );
    });
  }

  delete(key: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.client.delete(key, (error, deleted) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(deleted === true);
      });
    });
  }

  increment(key: string, ttlSeconds = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      this.client.increment(key, 1, { initial: 1, expires: ttlSeconds }, (error, success, value) => {
        if (error) {
          reject(error);
          return;
        }
        if (!success || value === null) {
          reject(new Error("Memcached could not increment a counter."));
          return;
        }
        resolve(value);
      });
    });
  }

  close(): void {
    this.client.close();
  }
}
