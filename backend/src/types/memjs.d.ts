declare module "memjs" {
  type MemjsClient = {
    get(
      key: string,
      callback: (error: Error | null, value: Buffer | null) => void,
    ): void;
    set(
      key: string,
      value: string,
      options: { expires: number },
      callback: (error: Error | null) => void,
    ): void;
    add(
      key: string,
      value: string,
      options: { expires: number },
      callback: (error: Error | null, added: boolean | null) => void,
    ): void;
    delete(
      key: string,
      callback: (error: Error | null, deleted: boolean | null) => void,
    ): void;
    increment(
      key: string,
      amount: number,
      options: { initial: number; expires: number },
      callback: (error: Error | null, success: boolean | null, value: number | null) => void,
    ): void;
    close(): void;
  };

  const memjs: {
    Client: {
      create(server: string): MemjsClient;
    };
  };

  export = memjs;
}
