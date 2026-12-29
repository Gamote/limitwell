import { once } from "node:events";
import { Agent, type IncomingHttpHeaders, type Server, request as send } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { createAdaptorServer } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { type Context, Hono as Hono5 } from "hono";
import { Hono as Hono4 } from "hono-4";
import { Hono as HonoOldest } from "hono-oldest";
import {
  addressKey,
  defineLimits,
  type LimitMap,
  type LimitsOptions,
  type Notice,
} from "limitwell";
import { afterEach, describe, vi } from "vitest";

/** Each Hono that the package runs on. The types are those of the newest, and an app writes the same for all. */
const VERSIONS = [
  { version: "Hono 5", Hono: Hono5 },
  { version: "Hono 4", Hono: Hono4 as unknown as typeof Hono5 },
  { version: "the oldest Hono", Hono: HonoOldest as unknown as typeof Hono5 },
];

export type AnyHono = (typeof VERSIONS)[number];

export function describeEachHono(what: string, define: (version: AnyHono) => void): void {
  describe.each(VERSIONS)(what, define);
}

export const byAddress = (c: Context): string => addressKey(getConnInfo(c).remote.address);
export const me = addressKey("127.0.0.1");
export const minute = { minutes: 1 } as const;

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
  readonly body?: string;
}

const open = new Set<Listening>();
afterEach(async () => {
  for (const one of open) await one.stop();
});

type App = Pick<Parameters<typeof createAdaptorServer>[0], "fetch">;

/** An app behind a real connection. */
export class Listening {
  readonly server: Server;
  readonly #agent = new Agent({ keepAlive: true });
  /** How many connections have closed. */
  closed = 0;

  private constructor(app: App) {
    this.server = createAdaptorServer({ fetch: app.fetch }) as Server;
    this.server.on("connection", (socket) => {
      socket.once("close", () => {
        this.closed += 1;
      });
    });
    open.add(this);
  }

  static async start(app: App): Promise<Listening> {
    const listening = new Listening(app);
    listening.server.listen(0, "127.0.0.1");
    await once(listening.server, "listening");
    return listening;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    open.delete(this);
    this.#agent.destroy();
    this.server.closeAllConnections();
    this.server.close();
    await once(this.server, "close");
  }

  /** Sends a request, and leaves it open. */
  begin(path: string, { method = "GET", headers = {}, body }: Asking = {}) {
    const type = body === undefined ? {} : { "content-type": "application/json" };
    const sent = send({
      host: "127.0.0.1",
      port: this.port,
      path,
      method,
      agent: this.#agent,
      headers: { ...type, ...headers },
    });
    const answer = once(sent, "response").then(async ([response]): Promise<Answer> => {
      const { statusCode: status = 0, headers } = response;
      return { status, headers, body: await text(response) };
    });
    // Whoever leaves gets none.
    answer.catch(() => undefined);
    sent.end(body);
    return { sent, answer, leave: () => void sent.destroy() };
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
  readonly #whenEnded: (() => void)[] = [];

  run = async (): Promise<void> => {
    this.begun += 1;
    await new Promise<void>((resolve) => this.#whenEnded.push(resolve));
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

export const ok = (c: Context): Response => c.text("ok");
