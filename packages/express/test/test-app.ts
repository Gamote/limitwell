import { once } from "node:events";
import {
  Agent,
  createServer,
  type IncomingHttpHeaders,
  type Server,
  request as send,
} from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import express5, { type Express, type Request, type Response } from "express";
import express4 from "express-4";
import expressOldest from "express-oldest";
import {
  addressKey,
  defineLimits,
  type LimitMap,
  type LimitsOptions,
  type Notice,
} from "limitwell";
import { afterEach, describe, vi } from "vitest";

/** Each Express that the package runs on. The types are those of the newest, and an app writes the same for all. */
const VERSIONS = [
  { version: "Express 5", express: express5 },
  { version: "Express 4", express: express4 as unknown as typeof express5 },
  { version: "the oldest Express", express: expressOldest as unknown as typeof express5 },
];

export type AnyExpress = (typeof VERSIONS)[number];

export function describeEachExpress(what: string, define: (version: AnyExpress) => void): void {
  describe.each(VERSIONS)(what, define);
}

export const byAddress = (req: Pick<Request, "ip">): string => addressKey(req.ip);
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

/** An app behind a real connection. */
export class Listening {
  readonly server: Server;
  readonly #agent = new Agent({ keepAlive: true });

  private constructor(app: Express) {
    this.server = createServer(app);
    open.add(this);
  }

  static async start(app: Express): Promise<Listening> {
    const listening = new Listening(app);
    listening.server.listen(0, "127.0.0.1");
    await once(listening.server, "listening");
    return listening;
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
    const { port } = this.server.address() as AddressInfo;
    const type = body === undefined ? {} : { "content-type": "application/json" };
    const sent = send({
      host: "127.0.0.1",
      port,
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

/** An answer of the app, with what this limiter let in. */
export const ok = (_req: Request, res: Response): void => {
  res.send("ok");
};
