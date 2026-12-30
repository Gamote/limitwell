import "reflect-metadata";
import { once } from "node:events";
import {
  Agent,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  request as send,
} from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import {
  type INestApplication,
  type LoggerService,
  Module,
  type ModuleMetadata,
  type Type,
} from "@nestjs/common";
import { type AbstractHttpAdapter, NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import {
  addressKey,
  defineLimits,
  type LimitMap,
  type LimitsOptions,
  memory,
  type Notice,
  type Store,
} from "limitwell";
import { afterEach, describe, vi } from "vitest";
import type { NestRequest } from "../src/index.ts";

/** The tests run on NestJS 12, and on GitHub once more on NestJS 11. */
export const isNest11 = process.env["NESTJS"] === "11";

type MakeAdapter = (options?: { readonly trustProxy?: string | boolean }) => AbstractHttpAdapter;

const onExpress: MakeAdapter = ({ trustProxy } = {}) => {
  const adapter = new ExpressAdapter();
  if (trustProxy !== undefined) adapter.set("trust proxy", trustProxy);
  return adapter;
};
const onFastify: MakeAdapter = (options = {}) => new FastifyAdapter(options);

export interface Platform {
  readonly platform: "Express" | "Fastify" | "its own platform";
  readonly makeAdapter: MakeAdapter;
}

const PLATFORMS: readonly Platform[] = [
  { platform: "Express", makeAdapter: onExpress },
  { platform: "Fastify", makeAdapter: onFastify },
  ...(isNest11 ? [] : [await findOwnPlatform()]),
];

/** NestJS 11 has none. */
async function findOwnPlatform(): Promise<Platform> {
  const { NodeAdapter } = await import("@nestjs/platform-node");
  return { platform: "its own platform", makeAdapter: (options = {}) => new NodeAdapter(options) };
}

export function describeEachPlatform(what: string, define: (platform: Platform) => void): void {
  describe.each(PLATFORMS)(what, define);
}

export const byAddress = (request: Pick<NestRequest, "ip">): string => addressKey(request.ip);
export const me = addressKey("127.0.0.1");
export const minute = { minutes: 1 } as const;

/** Answers later, as a database does. */
export function slowStore(): Store {
  const counts = memory();
  const later =
    <Asked extends readonly unknown[], Answer>(ask: (...all: Asked) => Promise<Answer>) =>
    async (...all: Asked): Promise<Answer> => {
      await new Promise((resolve) => setImmediate(resolve));
      return ask(...all);
    };
  return {
    name: "Database",
    check: later((...all) => counts.check(...all)),
    finish: later((...all) => counts.finish(...all)),
    renew: later((...all) => counts.renew(...all)),
    pause: later((...all) => counts.pause(...all)),
    inspect: later((...all) => counts.inspect(...all)),
    reset: later((...all) => counts.reset(...all)),
  };
}

/** Limits whose notices a test can read. */
export function watchLimits<const L extends LimitMap>(all: L, options?: LimitsOptions) {
  const notices: Notice[] = [];
  const limits = defineLimits(all, { log: (notice) => void notices.push(notice), ...options });
  return { limits, notices, codes: () => notices.map(({ code }) => code) };
}

export interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface Asking {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

const open = new Set<Listening>();
afterEach(async () => {
  for (const one of open) await one.stop();
});

export function makeModule(content: ModuleMetadata): Type {
  class AppModule {}
  Module(content)(AppModule);
  return AppModule;
}

interface StartOptions {
  readonly logger?: LoggerService;
  readonly trustProxy?: string | boolean;
  /** What `main.ts` does before the app listens. */
  readonly prepare?: (app: INestApplication) => void;
}

/** An app behind a real connection. */
export class Listening {
  readonly app: INestApplication;
  readonly #agent = new Agent({ keepAlive: true });
  /** The ports of those who are connected. */
  readonly #callers = new Set<number | undefined>();

  private constructor(app: INestApplication) {
    this.app = app;
    this.server.on("connection", (socket) => {
      const { remotePort } = socket;
      this.#callers.add(remotePort);
      socket.once("close", () => this.#callers.delete(remotePort));
    });
    open.add(this);
  }

  static async start(
    { makeAdapter }: Platform,
    module: ModuleMetadata | Type,
    { logger, trustProxy, prepare }: StartOptions = {},
  ): Promise<Listening> {
    const adapter = makeAdapter(trustProxy === undefined ? {} : { trustProxy });
    const app = await NestFactory.create<INestApplication>(
      typeof module === "function" ? module : makeModule(module),
      adapter,
      { logger: logger ?? false, abortOnError: false, forceCloseConnections: true },
    );
    prepare?.(app);
    await app.listen(0, "127.0.0.1");
    return new Listening(app);
  }

  get server(): Server {
    return this.app.getHttpServer();
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    open.delete(this);
    this.#agent.destroy();
    this.server.closeAllConnections();
    await this.app.close();
  }

  /** Sends a request, and leaves it open. */
  begin(path: string, { method, headers = {}, body }: Asking = {}) {
    const type = body === undefined ? {} : { "content-type": "application/json" };
    const sent = send({
      host: "127.0.0.1",
      port: this.port,
      path,
      method: method ?? (body === undefined ? "GET" : "POST"),
      agent: this.#agent,
      headers: { ...type, ...headers },
    });
    const response = once(sent, "response").then(([given]) => given as IncomingMessage);
    const answer = response.then(async (given): Promise<Answer> => {
      const { statusCode: status = 0, headers } = given;
      return { status, headers, body: await text(given) };
    });
    // Whoever leaves gets none.
    answer.catch(() => undefined);
    sent.end(typeof body === "string" || body === undefined ? body : JSON.stringify(body));
    /** Hangs up, and is through when the server has seen it. */
    const leave = async () => {
      const { socket } = sent;
      const port = socket?.localPort;
      sent.destroy();
      // After its answer, a request lets go of its connection.
      socket?.destroy();
      await until(() => !this.#callers.has(port));
    };
    return { sent, response, answer, leave };
  }

  ask(path: string, asking?: Asking): Promise<Answer> {
    return this.begin(path, asking).answer;
  }

  async askTimes(times: number, path: string, asking?: Asking): Promise<readonly number[]> {
    const all: number[] = [];
    for (let asked = 0; asked < times; asked += 1) all.push((await this.ask(path, asking)).status);
    return all;
  }
}

/** Work that goes on until the test ends it. */
export class Work {
  begun = 0;
  ended = 0;
  readonly #whenEnded: (() => void)[] = [];

  run = async (): Promise<string> => {
    this.begun += 1;
    await new Promise<void>((resolve) => this.#whenEnded.push(resolve));
    this.ended += 1;
    return "done";
  };

  end(): void {
    for (const end of this.#whenEnded.splice(0)) end();
  }
}

const NEVER_MS = 4000;

/** Waits for something that a connection brings about. */
export async function until(isTrue: () => boolean | Promise<boolean>): Promise<void> {
  const from = process.hrtime.bigint();
  while (!(await isTrue())) {
    if (process.hrtime.bigint() - from > BigInt(NEVER_MS) * 1_000_000n)
      throw new Error(`It never came true: ${isTrue}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** What connections and promises have to say by now is said. For something that must not happen. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 50; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Time stands still until the test moves it. Connections go on by themselves. */
export function stopTime(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
}
