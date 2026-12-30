import { request as requestOver1 } from "node:http";
import {
  type ClientHttp2Session,
  connect,
  type Http2Server,
  type ServerHttp2Session,
} from "node:http2";
import { type AddressInfo, connect as connectOverTcp } from "node:net";
import type { Readable, Writable } from "node:stream";
import fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import {
  addressKey,
  defineLimits,
  type LimitMap,
  type LimitsOptions,
  type Notice,
  rate,
} from "limitwell";
import { type Adapter, adapterOf } from "limitwell/adapter";
import { afterEach, describe } from "vitest";
import { closeCallers, watchCaller, watchServer } from "./connections.ts";
import { settle, until } from "./moved-time.ts";

export const Protocol = { HTTP_1: "HTTP_1", HTTP_2: "HTTP_2" } as const;
export type Protocol = (typeof Protocol)[keyof typeof Protocol];

export interface FastifyVersion {
  readonly version: string;
  readonly fastify: typeof fastify;
  /**
   * Before 5.12.9, Fastify answers a second time when a handler ends, or its caller leaves, while a hook behind the answer
   * is busy. The second answer then fails where nobody can catch it.
   */
  readonly answersTwice: boolean;
  /** Fastify's own `handlerTimeout`. */
  readonly hasTimeLimit: boolean;
  /** The options of the router, where this version reads them. */
  readonly routing: (
    options: NonNullable<FastifyServerOptions["routerOptions"]>,
  ) => FastifyServerOptions;
}

export interface Connection extends FastifyVersion {
  readonly protocol: Protocol;
}

const NEWEST: FastifyVersion = {
  version: "the newest Fastify",
  fastify,
  answersTwice: false,
  hasTimeLimit: true,
  routing: (routerOptions) => ({ routerOptions }),
};

const OLDEST: FastifyVersion = {
  version: "the oldest Fastify",
  fastify,
  answersTwice: true,
  hasTimeLimit: false,
  routing: (options) => options as FastifyServerOptions,
};

/** The one that is installed. On GitHub, a job of its own installs the oldest that the package supports. */
const VERSIONS = [fastify().version === "5.0.0" ? OLDEST : NEWEST];

export const describeEachFastify = describe.each(VERSIONS);
export const describeFastifyWithTimeLimit = describe.each(
  VERSIONS.filter(({ hasTimeLimit }) => hasTimeLimit),
);

const alwaysHeld = new WeakSet<object>();

/** The same limit, but `watchLimits` has every request of its routes held from the beginning. */
export function holdAlways<L extends object>(limit: L): L {
  alwaysHeld.add(limit);
  return limit;
}

/** A request at a rate holds nothing until its app asks what it holds. All else of a rate has to be the same on both ways. */
export const WAYS = [
  { way: "the short way", rate },
  {
    way: "the normal way",
    rate: ((size: number, per: Parameters<typeof rate>[1], options?: object) =>
      holdAlways(rate(size, per, options))) as typeof rate,
  },
] as const;

/** Both ways of a request past its limits, for everything that a rate can show. */
export const describeEachWay = describe.each(
  VERSIONS.flatMap((version) => WAYS.map((way) => ({ ...version, ...way }))),
);

/** The same over each protocol, for everything that has to do with connections. */
export const describeEachConnection = describe.each(
  VERSIONS.flatMap((one) => Object.values(Protocol).map((protocol) => ({ ...one, protocol }))),
);

/** Whoever calls from this computer. */
export const me = addressKey("127.0.0.1");

/** As an app writes it that counts by address. */
export const byAddress = (request: Pick<FastifyRequest, "ip">): string => addressKey(request.ip);

/** What `undici` does to a request, also inside of a proxy, when it is through with its body or gives up. */
export function sendBodyOn({ raw }: FastifyRequest): void {
  if (!("stream" in raw)) Object.assign(raw, { socket: null });
  raw.destroy();
}

/** Limits whose notices a test can read. */
export function watchLimits<const L extends LimitMap>(all: L, options?: LimitsOptions) {
  const notices: Notice[] = [];
  const limits = defineLimits(all, { log: (notice) => void notices.push(notice), ...options });
  const adapter = adapterOf(limits);
  const { needsHold } = adapter;
  Object.assign(adapter, {
    needsHold: (name) => alwaysHeld.has(all[name] ?? {}) || needsHold(name),
  } satisfies Partial<Adapter>);
  return { limits, notices, codes: () => notices.map(({ code }) => code) };
}

export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly body: string;
}

export interface Asking {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent as JSON. */
  readonly body?: unknown;
  /** Of a body that the test then writes by itself. */
  readonly type?: string;
}

/** What a protocol gives to a caller. */
interface Wire {
  /** The body, piece by piece. */
  readonly body: Writable;
  /** Absent when the connection closed before. */
  readonly answer: Promise<
    { status: number; headers: Answer["headers"]; stream: Readable } | undefined
  >;
  hangUp(): void;
  /** Why the connection broke, or this request on it. */
  readonly failure: () => Error | undefined;
}

/** A request on its way. */
export interface Sent extends Pick<Wire, "body" | "answer"> {
  /** The whole answer. Whoever doesn't call this is a caller who doesn't read. */
  read(): Promise<Answer>;
  /** Hangs up, and is through when the app has seen it. */
  leave(): Promise<void>;
}

const NUMBER = "x-number";
const running = new Set<TestApp>();

afterEach(async () => {
  const all = [...running];
  running.clear();
  await Promise.all(all.map((app) => app.stop()));
  closeCallers();
});

/** An app on a port of its own, with callers that can leave at any moment. */
export class TestApp {
  readonly app: FastifyInstance;
  readonly #protocol: Protocol;
  readonly #arrived = new Set<string>();
  readonly #closed = new Set<string>();
  readonly #serverSessions = new Set<ServerHttp2Session>();
  #sent = 0;
  #session: ClientHttp2Session | undefined;

  constructor(
    { fastify, protocol }: Pick<Connection, "fastify" | "protocol">,
    options: FastifyServerOptions = {},
  ) {
    this.#protocol = protocol;
    const http2 = protocol === Protocol.HTTP_2 ? { http2: true } : {};
    this.app = fastify({ ...options, ...http2 } as FastifyServerOptions);
    watchServer(this.app.server);
    this.app.addHook("onRequest", (request, reply, done) => {
      const number = String(request.headers[NUMBER]);
      this.#arrived.add(number);
      // Of a HEAD over HTTP/2, only the stream tells it before the answer.
      const { stream = reply.raw } = request.raw as { readonly stream?: Writable };
      stream.once("close", () => this.#closed.add(number));
      done();
    });
    if (protocol === Protocol.HTTP_2)
      (this.app.server as unknown as Http2Server).on("session", (session) =>
        this.#serverSessions.add(session),
      );
    running.add(this);
  }

  get port(): number {
    return (this.app.server.address() as AddressInfo).port;
  }

  async listen(): Promise<this> {
    await this.app.listen({ port: 0, host: "127.0.0.1" });
    return this;
  }

  /** Is through when the request has arrived. */
  async send(path: string, asking: Asking = {}): Promise<Sent> {
    const number = String(this.#sent++);
    const { method = "GET", body, type } = asking;
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers = {
      [NUMBER]: number,
      ...(body === undefined
        ? {}
        : { "content-type": "application/json", "content-length": `${text.length}` }),
      ...(type === undefined ? {} : { "content-type": type }),
      ...asking.headers,
    };
    const wire = this.#open(path, method, headers, type === undefined && body === undefined);
    if (body !== undefined) wire.body.end(text);
    await until(() => {
      const hasArrived = this.#arrived.has(number);
      const cause = wire.failure();
      if (!hasArrived && cause) throw new Error("The request never arrived", { cause });
      return hasArrived;
    });
    return {
      body: wire.body,
      answer: wire.answer,
      read: () => read(wire.answer),
      leave: async () => {
        wire.hangUp();
        await until(() => this.#closed.has(number));
        await settle();
      },
    };
  }

  /** Sends a request and reads its answer. */
  async ask(path: string, asking?: Asking): Promise<Answer> {
    const sent = await this.send(path, asking);
    return sent.read();
  }

  async stop(): Promise<void> {
    this.#session?.destroy();
    if ("closeAllConnections" in this.app.server) this.app.server.closeAllConnections();
    // Before Node 26, a session never closes by itself after a stream that was reset just as its answer went out.
    for (const session of this.#serverSessions) session.destroy();
    await this.app.close();
  }

  #open(
    path: string,
    method: string,
    headers: Readonly<Record<string, string>>,
    isWhole: boolean,
  ): Wire {
    if (this.#protocol === Protocol.HTTP_1)
      return openOver1(this.port, path, method, headers, isWhole);
    this.#session ??= connect(`http://127.0.0.1:${this.port}`, {
      createConnection: () => watchCaller(connectOverTcp(this.port, "127.0.0.1")),
    });
    return openOver2(this.#session, path, method, headers, isWhole);
  }
}

function openOver1(
  port: number,
  path: string,
  method: string,
  headers: Readonly<Record<string, string>>,
  isWhole: boolean,
): Wire {
  const request = requestOver1({ port, host: "127.0.0.1", path, method, headers, agent: false });
  let failure: Error | undefined;
  request.on("error", (error) => {
    failure = error;
  });
  request.once("socket", watchCaller);
  if (isWhole) request.end();
  else request.flushHeaders();
  return {
    body: request,
    answer: new Promise((resolve) => {
      request.once("response", (stream) =>
        resolve({ status: stream.statusCode ?? 0, headers: stream.headers, stream }),
      );
      request.once("close", () => resolve(undefined));
    }),
    hangUp: () => request.destroy(),
    failure: () => failure,
  };
}

function openOver2(
  session: ClientHttp2Session,
  path: string,
  method: string,
  headers: Readonly<Record<string, string>>,
  isWhole: boolean,
): Wire {
  const stream = session.request(
    { ":path": path, ":method": method, ...headers },
    { endStream: isWhole },
  );
  let failure: Error | undefined;
  stream.on("error", (error) => {
    failure = error;
  });
  return {
    body: stream,
    answer: new Promise((resolve) => {
      stream.once("response", (given) =>
        resolve({ status: Number(given[":status"]), headers: given, stream }),
      );
      stream.once("close", () => resolve(undefined));
    }),
    // Not `close`, which first ends the body as if all of it had been sent.
    hangUp: () => stream.destroy(),
    failure: () => failure,
  };
}

async function read(answer: Wire["answer"]): Promise<Answer> {
  const given = await answer;
  if (given === undefined) throw new Error("The connection closed without an answer");
  const { status, headers, stream } = given;
  let body = "";
  for await (const piece of stream) body += piece;
  return { status, headers, body };
}
