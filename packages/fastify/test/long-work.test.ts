import { once } from "node:events";
import { request as requestOver1 } from "node:http";
import { connect } from "node:net";
import { Readable } from "node:stream";
import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { concurrency, failures, rate } from "limitwell";
import { describe, expect, it } from "vitest";
import { fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import {
  byAddress,
  describeEachConnection,
  describeEachFastify,
  me,
  Protocol,
  type Sent,
  sendBodyOn,
  TestApp,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const LOOKS_EVERY = 10 * SECOND;
/** Three times `longestWork` of these tests, and longer than the longest a silent one can stay. */
const ROUNDS = 9;
const MOST_ROUNDS = 40;

/** So many at a time for each caller, and after 30 seconds without a byte the work counts as forgotten. */
function limitOpen(size: number) {
  const { limits, notices, codes } = watchLimits(
    { open: concurrency(size), perCaller: rate(100, { minutes: 1 }) },
    { longestWork: { seconds: 30 } },
  );
  const left = async () => (await limits.inspect({ open: me })).open?.left;
  return { limits, notices, codes, left };
}

/** An answer that never ends, sent as fast as its caller takes it. */
function* endless() {
  const piece = Buffer.alloc(65_536);
  while (true) yield piece;
}

/** Takes a megabyte of an answer, more than what waits on the way. */
async function readSome(sent: Sent): Promise<void> {
  const answer = await sent.answer;
  if (answer === undefined) throw new Error("There is no answer");
  for (let taken = 0; taken < 1_000_000; ) {
    const piece: Buffer | null = answer.stream.read();
    if (piece === null) await once(answer.stream, "readable");
    else taken += piece.length;
  }
}

/**
 * Lets time pass until this is true, while somebody reads on. How soon the last bytes on the way stand still depends on
 * how busy the computer is, so it has many more rounds than it needs.
 */
async function passUntil(isTrue: () => Promise<boolean>, reader?: Sent): Promise<void> {
  for (let round = 0; round < MOST_ROUNDS; round++) {
    if (reader !== undefined) await readSome(reader);
    await pass(LOOKS_EVERY);
    await settle();
    if (await isTrue()) return;
  }
  throw new Error(`It wasn't true after ${MOST_ROUNDS} rounds: ${isTrue}`);
}

describeEachConnection("work that takes long, over $protocol with $version", (connection) => {
  it("goes on while an upload arrives also when it holds no place, and its signal tells when nothing arrives any more", async () => {
    const { limits } = watchLimits(
      { perCaller: rate(5, { minutes: 1 }) },
      { longestWork: { seconds: 30 } },
    );
    const limiter = fastifyLimiter(limits);
    const app = new TestApp(connection);
    await app.app.register(limiter, { perCaller: byAddress });
    app.app.addContentTypeParser("application/octet-stream", (_request, body, done) => {
      done(null, body);
    });
    let arrived = 0;
    let signal: AbortSignal | undefined;
    app.app.post("/uploads", async (request) => {
      signal = limiter.held(request)?.signal as AbortSignal;
      for await (const piece of request.body as Readable) arrived += piece.length;
      return "stored";
    });
    await app.listen();
    const upload = await app.send("/uploads", { method: "POST", type: "application/octet-stream" });
    for (let round = 1; round <= ROUNDS; round++) {
      upload.body.write("a piece");
      await until(() => arrived === 7 * round);
      await pass(LOOKS_EVERY);
    }
    expect(signal?.aborted).toBe(false);
    for (let round = 0; round < ROUNDS; round++) await pass(LOOKS_EVERY);
    expect(signal?.aborted).toBe(true);
  });

  it.each([
    { beside: "nothing else", hasRate: false, hasOther: false },
    { beside: "a rate", hasRate: true, hasOther: false },
    { beside: "another limiter", hasRate: false, hasOther: true },
  ])(
    "beside $beside keeps its place while an upload arrives, and loses it when nothing arrives any more: its signal tells, and a notice",
    async ({ hasRate, hasOther }) => {
      const { limits, notices, left } = limitOpen(1);
      const limiter = fastifyLimiter(limits);
      const second = watchLimits({ more: concurrency(1) }, { longestWork: { seconds: 30 } });
      const app = new TestApp(connection);
      if (hasOther) await app.app.register(fastifyLimiter(second.limits), { more: byAddress });
      await app.app.register(limiter, hasRate ? { perCaller: byAddress } : {});
      app.app.addContentTypeParser("application/octet-stream", (_request, body, done) => {
        done(null, body);
      });
      let arrived = 0;
      let signal: AbortSignal | undefined;
      app.app.post("/uploads", limiter.route({ open: byAddress }), async (request) => {
        signal = limiter.held(request)?.signal as AbortSignal;
        for await (const piece of request.body as Readable) arrived += piece.length;
        return "stored";
      });
      await app.listen();
      const upload = await app.send("/uploads", {
        method: "POST",
        type: "application/octet-stream",
      });
      for (let round = 1; round <= ROUNDS; round++) {
        upload.body.write("a piece");
        await until(() => arrived === 7 * round);
        await pass(LOOKS_EVERY);
      }
      expect(await left()).toBe(0);
      expect(signal?.aborted).toBe(false);
      expect([...notices, ...second.notices]).toEqual([]);
      for (let round = 0; round < ROUNDS; round++) await pass(LOOKS_EVERY);
      expect(await left()).toBe(1);
      expect(signal?.aborted).toBe(true);
      expect(notices).toMatchObject([
        { code: "WORK_TOO_LONG", limit: "open", route: "POST /uploads" },
      ]);
    },
  );

  it("loses its place when the app writes on although nobody takes the bytes", async () => {
    const { limits, codes, left } = limitOpen(1);
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    const piece = Buffer.alloc(1_000_000);
    app.app.get("/", (_request, reply) => {
      reply.hijack();
      reply.raw.writeHead(200);
      const timer = setInterval(() => reply.raw.write(piece), SECOND);
      reply.raw.on("close", () => clearInterval(timer));
    });
    await app.listen();
    await app.send("/");
    await passUntil(async () => (await left()) === 1);
    expect(codes()).toEqual(["WORK_TOO_LONG"]);
  });
});

describeEachFastify("a sign-in whose body took its time, with $version", (version) => {
  it("is told by its signal when it hangs afterwards", async () => {
    const { limits, codes } = watchLimits(
      { signIns: failures(5, { minutes: 15 }), open: concurrency(5) },
      { longestWork: { seconds: 30 } },
    );
    const limiter = fastifyLimiter(limits, { failed: () => false });
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    await app.app.register(limiter, { signIns: byAddress, open: byAddress });
    const work = new Work();
    let signal: AbortSignal | undefined;
    app.app.post("/", (request) => {
      signal = limiter.held(request)?.signal as AbortSignal;
      return work.run();
    });
    await app.listen();
    const slow = await app.send("/", { method: "POST", type: "application/json" });
    slow.body.write('{"a":');
    await pass(2 * SECOND);
    slow.body.end("1}");
    await until(() => work.open === 1);
    for (let round = 0; round < ROUNDS; round++) await pass(LOOKS_EVERY);
    expect(signal?.aborted).toBe(true);
    expect(codes()).toContain("WORK_TOO_LONG");
    work.end();
  });
});

describeEachFastify("a long answer, with $version", (version) => {
  it.each(["its handler", "a hook above the limiter"])(
    "keeps its place as long as somebody reads it, also when %s has sent the body on to another server",
    async (place) => {
      const { limits, codes, left } = limitOpen(1);
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
      const isAbove = place !== "its handler";
      if (isAbove) app.app.addHook("onRequest", async (request) => sendBodyOn(request));
      await app.app.register(fastifyLimiter(limits), { open: () => me });
      app.app.get("/", async (request) => {
        if (!isAbove) sendBodyOn(request);
        return Readable.from(endless());
      });
      await app.listen();
      const slow = await app.send("/");
      await slow.answer;
      for (let round = 0; round < 2 * ROUNDS; round++) {
        await readSome(slow);
        await pass(LOOKS_EVERY);
      }
      expect(await left()).toBe(0);
      expect(codes()).toEqual([]);
    },
  );
});

describeEachFastify("two streams for one caller, with $version", (version) => {
  /** One whose caller reads slowly, and one that nobody reads. */
  async function streamTwo(protocol: Protocol) {
    const watched = limitOpen(2);
    const app = new TestApp({ ...version, protocol });
    await app.app.register(fastifyLimiter(watched.limits), { open: byAddress });
    app.app.get("/", async () => Readable.from(endless()));
    await app.listen();
    const [slow, silent] = [await app.send("/"), await app.send("/")];
    await Promise.all([slow.answer, silent.answer]);
    for (let round = 0; round < ROUNDS; round++) {
      await readSome(slow);
      await pass(LOOKS_EVERY);
    }
    return { ...watched, slow };
  }

  it("each on a connection of its own: the slow reader keeps its place, and the silent one loses it", async () => {
    const { left, codes, slow } = await streamTwo(Protocol.HTTP_1);
    await passUntil(async () => (await left()) === 1, slow);
    for (let round = 0; round < ROUNDS; round++) {
      await readSome(slow);
      await pass(LOOKS_EVERY);
    }
    expect(await left()).toBe(1);
    expect(codes()).toEqual(["WORK_TOO_LONG"]);
  });

  it("both on one connection of HTTP/2: the silent one stays as long as the other one moves, and no longer", async () => {
    const { left, codes } = await streamTwo(Protocol.HTTP_2);
    expect(await left()).toBe(0);
    expect(codes()).toEqual([]);
    await passUntil(async () => (await left()) === 2);
    expect(codes()).toEqual(["WORK_TOO_LONG"]);
  });
});

/** Builders of queries send them each time that somebody waits for one. */
class Query {
  sent = 0;
  // biome-ignore lint/suspicious/noThenProperty: whatever has it can be awaited, also without being a promise
  then(goOn: (rows: unknown) => unknown): void {
    this.sent += 1;
    setImmediate(goOn, [{ sent: this.sent }]);
  }
}

describeEachFastify("a query that a handler gives back, with $version", ({ fastify }) => {
  const minute = { minutes: 1 };
  it.each<{ behind: string; add: (app: FastifyInstance) => unknown }>([
    {
      behind: "a rate",
      add: (app) =>
        app.register(fastifyLimiter(watchLimits({ one: rate(5, minute) }).limits), {
          one: byAddress,
        }),
    },
    {
      behind: "a limit on open work",
      add: (app) =>
        app.register(fastifyLimiter(watchLimits({ one: concurrency(5) }).limits), {
          one: byAddress,
        }),
    },
    {
      behind: "a limit on failed attempts",
      add: (app) => {
        const { limits } = watchLimits({ one: failures(5, minute) });
        return app.register(fastifyLimiter(limits, { failed: () => false }), { one: byAddress });
      },
    },
  ])("is sent once behind $behind, and behind two of them", async ({ add }) => {
    for (const limiters of [1, 2]) {
      const app = fastify();
      for (let one = 0; one < limiters; one++) await add(app);
      app.get("/", () => new Query());
      expect((await app.inject("/")).json()).toEqual([{ sent: 1 }]);
    }
  });
});

describeEachFastify("an answer that fails while the app waits for it, with $version", (version) => {
  it("is left to the log of Fastify when the app gave no function for errors", async () => {
    const lines: string[] = [];
    const logger = { level: "warn", stream: { write: (line: string) => void lines.push(line) } };
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 }, { logger });
    const { limits, left } = limitOpen(1);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", (_request, reply) => {
      (reply.then as (goOn: () => void) => void)(() => undefined);
      reply.hijack();
      reply.raw.write("all ");
      reply.raw.end("of it");
      reply.raw.write("too late");
    });
    await app.listen();
    expect((await app.ask("/")).body).toBe("all of it");
    await until(() => lines.length > 0);
    expect(lines.join()).toContain("unhandled rejection on reply.then");
    expect(await left()).toBe(1);
  });
});

describeEachFastify("a handler that hangs, with $version", (version) => {
  it("loses its place although other requests move bytes on the same connection of HTTP/2", async () => {
    const { limits, codes, left } = limitOpen(1);
    const limiter = fastifyLimiter(limits);
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
    await app.app.register(limiter);
    const work = new Work();
    app.app.get("/hangs", limiter.route({ open: byAddress }), work.run);
    app.app.get("/other", async () => "x");
    await app.listen();
    await app.send("/hangs");
    await until(() => work.open === 1);
    for (let round = 0; round < ROUNDS; round++) {
      await app.ask("/other");
      await pass(LOOKS_EVERY);
    }
    expect(await left()).toBe(1);
    expect(codes()).toEqual(["WORK_TOO_LONG"]);
    work.end();
  });
});

describeEachFastify("work behind an answer, with $version", (version) => {
  it("loses its place although later requests move bytes on the same connection", async () => {
    const { limits, codes, left } = limitOpen(1);
    const limiter = fastifyLimiter(limits);
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    await app.app.register(limiter);
    const work = new Work();
    app.app.get("/works-on", limiter.route({ open: byAddress }), async (_request, reply) => {
      reply.send("x");
      await work.run();
    });
    let others = 0;
    app.app.get("/other", async () => {
      others += 1;
      return "x";
    });
    await app.listen();
    const caller = connect(app.port, "127.0.0.1");
    caller.resume();
    caller.write("GET /works-on HTTP/1.1\r\nHost: x\r\n\r\n");
    await until(() => work.open === 1);
    for (let round = 1; round <= ROUNDS; round++) {
      caller.write("GET /other HTTP/1.1\r\nHost: x\r\n\r\n");
      await until(() => others === round);
      await pass(LOOKS_EVERY);
    }
    expect(await left()).toBe(1);
    expect(codes()).toEqual(["WORK_TOO_LONG"]);
    caller.destroy();
    work.end();
  });
});

describeEachFastify("a WebSocket, with $version", (version) => {
  /** The status of an answer to somebody who wants to open one. */
  async function askToOpen(port: number): Promise<number | undefined> {
    const headers = {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": Buffer.alloc(16).toString("base64"),
    };
    const request = requestOver1({ port, host: "127.0.0.1", path: "/chat", headers, agent: false });
    request.end();
    const [answer, opened = request] = await Promise.race([
      once(request, "response"),
      once(request, "upgrade"),
    ]);
    opened.destroy();
    return answer.statusCode;
  }

  const countConnections = (app: TestApp) =>
    new Promise<number>((resolve) =>
      app.app.server.getConnections((_error, count) => resolve(count)),
    );

  it("that was opened is no failed attempt, whatever its status is taken for", async () => {
    const { limits, codes } = watchLimits({ signIns: failures(2, { minutes: 1 }) });
    const limiter = fastifyLimiter(limits, { failed: () => false });
    const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
    await app.app.register(websocket);
    await app.app.register(limiter);
    let closed = 0;
    await app.app.register(async (scope) => {
      scope.get(
        "/chat",
        { websocket: true, ...limiter.route({ signIns: byAddress }) },
        (socket) => {
          socket.on("close", () => {
            closed += 1;
          });
        },
      );
    });
    await app.listen();
    const left = async () => (await limits.inspect({ signIns: me })).signIns?.left;
    const socket = new WebSocket(`ws://127.0.0.1:${app.port}/chat`);
    await once(socket, "open");
    expect(await left()).toBe(1);
    socket.close();
    await until(() => closed === 1);
    await settle();
    expect(await left()).toBe(2);
    expect(codes()).toEqual([]);
  });

  describe.each(["before", "after"])("with the limits registered %s its package", (when) => {
    it("holds its place until it closes, one too many is refused before it opens and leaves no connection, and a silent one is let go", async () => {
      const { limits, codes, left } = limitOpen(2);
      const limiter = fastifyLimiter(limits);
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
      if (when === "before") await app.app.register(limiter, { perCaller: byAddress });
      await app.app.register(websocket);
      if (when === "after") await app.app.register(limiter, { perCaller: byAddress });
      await app.app.register(async (scope) => {
        scope.get("/chat", { websocket: true, ...limiter.route({ open: byAddress }) }, (socket) => {
          socket.on("message", (said: Buffer) => socket.send(`echo ${said}`));
        });
      });
      await app.listen();
      const open = async () => {
        const socket = new WebSocket(`ws://127.0.0.1:${app.port}/chat`);
        await once(socket, "open");
        return socket;
      };
      const [talks, silent] = [await open(), await open()];
      let heard = 0;
      talks.addEventListener("message", () => {
        heard += 1;
      });
      expect(await left()).toBe(0);
      expect(await askToOpen(app.port)).toBe(429);
      await until(async () => (await countConnections(app)) === 2);
      for (let round = 1; round <= ROUNDS; round++) {
        talks.send("hi");
        await until(() => heard === round);
        await pass(LOOKS_EVERY);
      }
      expect(await left()).toBe(1);
      expect(codes()).toEqual(["WORK_TOO_LONG"]);
      talks.close();
      await until(async () => (await left()) === 2);
      expect(await askToOpen(app.port)).toBe(101);
      silent.close();
      await until(async () => (await left()) === 2);
      expect(codes()).toEqual(["WORK_TOO_LONG"]);
    });
  });
});
