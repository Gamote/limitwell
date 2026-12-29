import { once } from "node:events";
import { connect, type Http2ServerRequest } from "node:http2";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { addressKey, concurrency, failures, rate, skip } from "limitwell";
import { expect, it, vi } from "vitest";
import { beforeHandler, fastifyLimiter } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import {
  byAddress,
  describeEachConnection,
  describeEachFastify,
  describeEachWay,
  me,
  Protocol,
  sendBodyOn,
  TestApp,
  watchLimits,
} from "./test-app.ts";
import { Work } from "./work.ts";

moveTimeByHand();

const minute = { minutes: 1 } as const;
const ok = async () => "x";
const readEmail = beforeHandler(({ body }) => (body as { email: string }).email);

describeEachConnection("a request with a body, over $protocol with $version", (connection) => {
  it("counts at a rate before its body is there, and holds a place at open work only when all of it is", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), open: concurrency(1) });
    const left = async () => {
      const { perCaller, open } = await limits.inspect({ perCaller: me, open: me });
      return [perCaller?.left, open?.left];
    };
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { perCaller: byAddress, open: byAddress });
    app.app.post("/", work.run);
    await app.listen();
    const slow = await app.send("/", { method: "POST", type: "application/json" });
    slow.body.write('{"a":');
    await settle();
    expect(await left()).toEqual([4, 1]);
    slow.body.end("1}");
    await until(() => work.open === 1);
    expect(await left()).toEqual([4, 0]);
    work.end();
    expect((await slow.read()).status).toBe(200);
    await until(async () => (await left())[1] === 1);
  });

  it.each<{
    way: string;
    worksOn: 0 | 1;
    goOn: (reply: FastifyReply, work: Work) => Promise<unknown>;
  }>([
    { way: "gives its reply back", worksOn: 0, goOn: async (reply) => reply },
    {
      way: "works on behind its reply",
      worksOn: 1,
      goOn: async (reply, work) => {
        await reply;
        await work.run();
      },
    },
    {
      way: "works on in a callback of its reply",
      worksOn: 1,
      goOn: (reply, work) => new Promise((end) => reply.then(() => work.run().then(end), end)),
    },
    {
      way: "works while it waits for its reply",
      worksOn: 1,
      goOn: async (reply, work) => void (await Promise.all([reply, work.run()])),
    },
  ])(
    "that is answered before all of it was read holds its place until its handler has ended, which $way",
    async ({ way, worksOn, goOn }) => {
      const { limits } = watchLimits({ open: concurrency(1) });
      const left = async () => (await limits.inspect({ open: me })).open?.left;
      const work = new Work();
      const app = new TestApp(connection);
      app.app.addContentTypeParser("text/plain", (_request, _body, done) => done(null));
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      // Over HTTP/1.1, Node closes a connection whose body it can't read, and a large answer breaks off.
      const answer = connection.protocol === Protocol.HTTP_2 ? "no".repeat(4_000_000) : "no";
      app.app.post("/", async (request, reply) => {
        await once(request.raw, "data");
        sendBodyOn(request);
        setImmediate(() => reply.send(answer));
        return goOn(reply, work);
      });
      await app.listen();
      const sent = await app.send("/", { method: "POST", type: "text/plain" });
      sent.body.write("x".repeat(300_000));
      expect((await sent.answer)?.status).toBe(200);
      await settle();
      // Nobody has read the large one yet, so it isn't out.
      const isOut = connection.protocol === Protocol.HTTP_1;
      const worksBeside = way === "works while it waits for its reply" ? 1 : 0;
      expect(work.begun).toBe(isOut ? worksOn : worksBeside);
      expect(await left()).toBe(isOut ? 1 - worksOn : 0);
      expect((await sent.read()).body).toBe(answer);
      await until(() => work.open === worksOn);
      await settle();
      await until(async () => (await left()) === 1 - worksOn);
      work.end();
      await until(async () => (await left()) === 1);
      await app.stop();
      expect(work.begun).toBe(worksOn);
    },
  );

  it.each<{
    which: string;
    asking: { method: string; type?: string };
    body: string;
    touch: (request: FastifyRequest) => unknown;
  }>([
    {
      which: "that came whole, and was dropped at its first piece",
      asking: { method: "POST", type: "text/plain" },
      body: "x",
      touch: async (request) => {
        await once(request.raw, "data");
        sendBodyOn(request);
      },
    },
    {
      which: "that has none, and was paused",
      asking: { method: "GET" },
      body: "",
      touch: ({ raw }) => raw.pause(),
    },
  ])(
    "$which, lets the code behind its reply run when it does without the library",
    async ({ asking, body, touch }) => {
      const order = async (isLimited: boolean) => {
        const { limits } = watchLimits({ open: concurrency(1) });
        const app = new TestApp(connection);
        app.app.addContentTypeParser("text/plain", (_request, _body, done) => done(null));
        if (isLimited) await app.app.register(fastifyLimiter(limits), { open: byAddress });
        const ran: string[] = [];
        app.app.addHook("onResponse", async () => void ran.push("onResponse"));
        app.app.route({
          method: asking.method,
          url: "/",
          handler: async (request, reply) => {
            await touch(request);
            setImmediate(() => reply.send("no"));
            await reply;
            ran.push("handler");
          },
        });
        await app.listen();
        const sent = await app.send("/", asking);
        sent.body.end(body);
        await sent.answer;
        await until(() => ran.length === 2);
        return ran;
      };
      expect(await order(true)).toEqual(await order(false));
    },
  );

  it("that is a HEAD, and whose body never ends, gives its place back when its answer is out", async () => {
    const { limits } = watchLimits({ open: concurrency(1) });
    const app = new TestApp(connection);
    await app.app.register(fastifyLimiter(limits), { open: byAddress });
    app.app.get("/", async (_request, reply) => {
      setImmediate(() => reply.send("x"));
      return reply;
    });
    await app.listen();
    const headers = { "content-length": "2" };
    const sent = await app.send("/", { method: "HEAD", type: "text/plain", headers });
    sent.body.write("x");
    expect((await sent.answer)?.status).toBe(200);
    await until(async () => (await limits.inspect({ open: me })).open?.left === 1);
  });

  it("meets every limit that holds for it: of the app, of its scope, of its route and of another limiter", async () => {
    const { limits } = watchLimits({
      ofApp: rate(5, minute),
      ofScope: concurrency(5),
      signIns: failures(5, minute),
      ofRoute: rate(5, minute),
    });
    const others = watchLimits({ open: concurrency(5), more: rate(5, minute) });
    const left = async () => [
      ...Object.values(
        await limits.inspect({ ofApp: me, ofScope: me, signIns: me, ofRoute: "ada" }),
      ).map((state) => state?.left),
      ...Object.values(await others.limits.inspect({ open: me, more: me })).map(
        (state) => state?.left,
      ),
    ];
    const [limiter, anotherLimiter] = [
      fastifyLimiter(limits, { failed: (_request, reply) => reply.statusCode === 401 }),
      fastifyLimiter(others.limits),
    ];
    const work = new Work();
    const app = new TestApp(connection);
    await app.app.register(limiter, { ofApp: byAddress });
    await app.app.register(async (scope) => {
      await scope.register(limiter, { ofScope: byAddress, signIns: byAddress });
      await scope.register(anotherLimiter, { open: byAddress });
      const marks = {
        ...limiter.route({ ofRoute: readEmail }),
        ...anotherLimiter.route({ more: byAddress }),
      };
      scope.post("/", marks, work.run);
    });
    await app.listen();
    const slow = await app.send("/", { method: "POST", type: "application/json" });
    slow.body.write('{"email":');
    await settle();
    expect(await left()).toEqual([4, 5, 4, 5, 5, 4]);
    slow.body.end('"ada"}');
    await until(() => work.open === 1);
    expect(await left()).toEqual([4, 4, 4, 4, 4, 4]);
    work.end();
    await slow.read();
    await until(async () => (await left())[1] === 5);
    expect(await left()).toEqual([4, 5, 5, 4, 5, 4]);
  });
});

describeEachFastify("code behind a reply over HTTP/2, with $version", (version) => {
  it.each([
    {
      when: "its caller has reset the request before the answer",
      limit: concurrency(1),
      resets: true,
    },
    { when: "only a rate is limited", limit: rate(5, minute), resets: false },
  ])(
    "goes on no earlier than without the library after a half-read body, when $when",
    async ({ limit, resets }) => {
      const { limits } = watchLimits({ limit });
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
      app.app.addContentTypeParser("text/plain", (_request, _body, done) => done(null));
      await app.app.register(fastifyLimiter(limits), { limit: byAddress });
      const work = new Work();
      let isBehind = false;
      app.app.post("/", async (request, reply) => {
        await once(request.raw, "data");
        sendBodyOn(request);
        void work.run().then(() => reply.send("x"));
        await reply;
        isBehind = true;
      });
      await app.listen();
      const sent = await app.send("/", { method: "POST", type: "text/plain" });
      sent.body.write("x".repeat(300_000));
      await until(() => work.open === 1);
      if (resets) sent.body.destroy();
      else {
        work.end();
        await sent.answer;
      }
      await settle();
      await pass(61 * SECOND);
      expect(isBehind).toBe(false);
    },
  );
});

describeEachFastify(
  "a HEAD over HTTP/2, on a connection that is busy with another answer, with $version",
  ({ fastify }) => {
    it.each([
      { brings: "nothing", body: "" },
      { brings: "a body", body: "x" },
    ])(
      "lets the code behind its reply run when it does without the library, when it brings $brings",
      async ({ body }) => {
        const order = async (isLimited: boolean) => {
          const { limits } = watchLimits({ open: concurrency(10) });
          const app = new TestApp({ fastify, protocol: Protocol.HTTP_2 });
          if (isLimited) await app.app.register(fastifyLimiter(limits), { open: byAddress });
          const ran: string[] = [];
          app.app.get("/large", (_request, reply) => {
            reply.hijack();
            reply.raw.end(Buffer.alloc(20_000_000));
          });
          app.app.route({
            method: "HEAD",
            url: "/",
            onResponse: async () => void ran.push("onResponse"),
            handler: async (_request, reply) => {
              setImmediate(() => reply.send("x"));
              await reply;
              ran.push("handler");
            },
          });
          await app.listen();
          const session = connect(`http://127.0.0.1:${app.port}`, {
            settings: { initialWindowSize: 2 ** 31 - 1 },
          });
          await once(session, "connect");
          session.setLocalWindowSize(2 ** 31 - 1);
          const large = session.request({ ":path": "/large" });
          await once(large, "response");
          const head = session.request(
            { ":path": "/", ":method": "HEAD" },
            { endStream: body === "" },
          );
          if (body !== "") head.end(body);
          large.resume();
          await until(() => ran.length === 2);
          session.destroy();
          return ran;
        };
        expect(await order(true)).toEqual(await order(false));
      },
    );
  },
);

/** Node tells nothing of a caller who does this without an error, once the answer was handed over. */
describeEachFastify(
  "a request over HTTP/2 that was answered before all of its body was read, with $version",
  (version) => {
    /** Answers with more than its caller takes at once. */
    async function start(
      handle: (request: FastifyRequest, reply: FastifyReply) => unknown,
      send = (reply: FastifyReply, all: string): unknown => reply.send(Readable.from([all])),
    ) {
      const { limits } = watchLimits({ open: concurrency(1) });
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
      app.app.addContentTypeParser("text/plain", (_request, _body, done) => done(null));
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      app.app.post("/", async (request, reply) => {
        await once(request.raw, "data");
        sendBodyOn(request);
        setImmediate(() => send(reply, "no".repeat(4_000_000)));
        return handle(request, reply);
      });
      await app.listen();
      const sent = await app.send("/", { method: "POST", type: "text/plain" });
      sent.body.write("x".repeat(300_000));
      await sent.answer;
      const left = async () => (await limits.inspect({ open: me })).open?.left;
      return { sent, left };
    }

    it.each<{ what: string; send: (reply: FastifyReply, all: string) => unknown }>([
      { what: "a text", send: (reply, all) => reply.send(all) },
      { what: "a stream", send: (reply, all) => reply.send(Readable.from([all])) },
    ])(
      "with $what gives its place back when its caller resets it without an error",
      async ({ send }) => {
        const { sent, left } = await start((_request, reply) => reply, send);
        await pass(61 * SECOND);
        expect(await left()).toBe(0);
        sent.body.destroy();
        await settle();
        await pass(30 * SECOND);
        await until(async () => (await left()) === 1);
      },
    );

    it("holds its place after such a reset for as long as its handler works beside the reply", async () => {
      const work = new Work();
      const { sent, left } = await start(async (_request, reply) => {
        await Promise.all([reply, work.run()]);
      });
      sent.body.destroy();
      await settle();
      await pass(61 * SECOND);
      expect(await left()).toBe(0);
      work.end();
      await until(async () => (await left()) === 1);
    });

    it.each<{
      does: string;
      whileConnected: number;
      handle: (reply: FastifyReply, work: Work) => unknown;
    }>([
      {
        does: "waits for the reply",
        whileConnected: 0,
        handle: (reply, work) => {
          void work.run().then(() => reply.send(Readable.from(["x", "y"])));
          return reply;
        },
      },
      {
        does: "has taken the answer over and waits for the reply",
        whileConnected: 0,
        handle: (reply, work) => {
          reply.hijack();
          void work.run().then(() => reply.raw.end("x"));
          return reply;
        },
      },
      {
        does: "is never told that its answer has met an error",
        whileConnected: 1,
        handle: async (reply, work) => {
          void reply.then(() => undefined, undefined as never);
          await work.run();
          reply.send("no".repeat(4_000_000));
          reply.raw.emit("error", new Error("odd"));
        },
      },
    ])("leaves no timer behind when its handler $does", async ({ whileConnected, handle }) => {
      const { limits } = watchLimits({ open: concurrency(1) });
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_2 });
      app.app.addContentTypeParser("text/plain", (_request, _body, done) => done(null));
      await app.app.register(fastifyLimiter(limits), { open: byAddress });
      const work = new Work();
      app.app.get("/first", ok);
      app.app.post("/", async (request, reply) => {
        await once(request.raw, "data");
        sendBodyOn(request);
        return handle(reply, work);
      });
      await app.listen();
      await app.ask("/first");
      await pass(31 * SECOND);
      const timers = vi.getTimerCount();
      for (const error of [undefined, new Error("The caller hangs up")]) {
        const sent = await app.send("/", { method: "POST", type: "text/plain" });
        sent.body.write("x".repeat(300_000));
        await until(() => work.open === 1);
        work.end();
        await sent.answer;
        await settle();
        expect(vi.getTimerCount() - timers).toBeLessThanOrEqual(whileConnected);
        sent.body.destroy(error);
        await settle();
        await pass(31 * SECOND);
        expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
      }
    });

    it("holds its place while its caller takes the answer, also when the app has ended the upload", async () => {
      const work = new Work();
      const { sent, left } = await start(async (request, reply) => {
        const { stream } = request.raw as unknown as Http2ServerRequest;
        setTimeout(() => stream.close(), SECOND);
        await reply;
        await work.run();
      });
      await pass(61 * SECOND);
      expect(work.begun).toBe(0);
      // Not `read`, whose loop Node breaks off for a stream that the app has closed, although all of it arrives.
      (await sent.answer)?.stream.resume();
      await until(() => work.open === 1);
      expect(await left()).toBe(0);
      work.end();
      await until(async () => (await left()) === 1);
    });
  },
);

describeEachWay("a request whose body nobody has to wait for, on $way with $version", (version) => {
  it.each([
    {
      what: "a POST without one over HTTP/2",
      protocol: Protocol.HTTP_2,
      asking: { method: "POST" },
    },
    { what: "a GET with one", protocol: Protocol.HTTP_1, asking: { body: { a: 1 } } },
    { what: "a GET with one over HTTP/2", protocol: Protocol.HTTP_2, asking: { body: { a: 1 } } },
  ])(
    "is one decision, as $what: a refusal by open work costs nothing at a rate",
    async ({ protocol, asking }) => {
      const { limits } = watchLimits({ perCaller: rate(5, minute), open: concurrency(1) });
      const app = new TestApp({ ...version, protocol });
      await app.app.register(fastifyLimiter(limits), { perCaller: byAddress, open: byAddress });
      const work = new Work();
      app.app.route({ method: ["GET", "POST"], url: "/", handler: work.run });
      await app.listen();
      const first = await app.send("/", asking);
      await until(() => work.open === 1);
      expect((await app.ask("/", asking)).status).toBe(429);
      expect((await limits.inspect({ perCaller: me })).perCaller?.left).toBe(4);
      work.end();
      await first.read();
    },
  );
});

describeEachWay("what a request says in its body, on $way with $version", ({ fastify, rate }) => {
  const post = (payload: object) => ({ method: "POST", url: "/", payload }) as const;

  it("names the caller after the body was validated, and an invalid one costs nothing there", async () => {
    const { limits } = watchLimits({ perEmail: rate(1, minute), perCaller: rate(10, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter, { perCaller: byAddress });
    const schema = {
      body: {
        type: "object",
        required: ["email"],
        properties: { email: { type: "string" }, name: { type: "string" } },
      },
    };
    app.post("/", { ...limiter.route({ perEmail: readEmail }), schema }, ok);
    const all: number[] = [];
    for (const body of [{ name: "ada" }, { email: "ada" }, { email: "ada" }, { email: "bob" }])
      all.push((await app.inject(post(body))).statusCode);
    expect(all).toEqual([400, 200, 429, 200]);
    // The refusal by the later limit took nothing back from the one that was asked on arrival.
    expect((await limits.inspect({ perCaller: me })).perCaller?.left).toBe(6);
  });

  it("says what it costs: thirty sign-ins in one GraphQL request cost thirty, and a request with none costs one", async () => {
    const { limits } = watchLimits({ signIns: rate(40, minute, { counts: "signIns" }) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter);
    const cost = beforeHandler(({ body }) => ({
      signIns: (body as { query: string }).query.split("signIn(").length - 1,
    }));
    app.post("/", limiter.route({ signIns: byAddress }, { cost }), ok);
    const all: number[] = [];
    for (const times of [30, 0, 9, 1])
      all.push((await app.inject(post({ query: `{ ${"signIn(a) ".repeat(times)}}` }))).statusCode);
    expect(all).toEqual([200, 200, 200, 429]);
  });

  it("says what it costs, and a limit beside that one that counts requests counts it before the body is read", async () => {
    const { limits } = watchLimits({
      perCaller: rate(5, minute),
      tokens: rate(100, minute, { counts: "tokens" }),
    });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter);
    const cost = beforeHandler(({ body }) => ({ tokens: (body as { max: number }).max }));
    app.post("/", limiter.route({ perCaller: byAddress, tokens: byAddress }, { cost }), ok);
    const broken = { method: "POST", url: "/", headers: { "content-type": "application/json" } };
    expect((await app.inject({ ...broken, payload: "{" } as object)).statusCode).toBe(400);
    expect((await app.inject(post({ max: 30 }))).statusCode).toBe(200);
    expect(await limits.inspect({ perCaller: me, tokens: me })).toMatchObject({
      perCaller: { left: 3 },
      tokens: { left: 70 },
    });
  });

  it("costs nothing at a rate with `beforeHandler` when open work beside it refuses", async () => {
    const { limits } = watchLimits({
      open: concurrency(1),
      tokens: rate(100, minute, { counts: "tokens" }),
    });
    const limiter = fastifyLimiter(limits);
    const work = new Work();
    const app = fastify();
    await app.register(limiter);
    const mark = limiter.route(
      { open: byAddress, tokens: beforeHandler(byAddress) },
      { cost: { tokens: 40 } },
    );
    app.post("/", mark, work.run);
    const first = app.inject(post({}));
    await until(() => work.open === 1);
    expect((await app.inject(post({}))).statusCode).toBe(429);
    work.end();
    expect((await first).statusCode).toBe(200);
    expect((await limits.inspect({ tokens: me })).tokens?.left).toBe(60);
  });

  it("holds no place at one limit on open work while it waits at another that is asked before the handler", async () => {
    const { limits } = watchLimits({
      open: concurrency(5),
      perUser: concurrency(1, { overLimit: { waitUpTo: { seconds: 30 } } }),
    });
    const limiter = fastifyLimiter(limits);
    const work = new Work();
    const app = fastify();
    await app.register(limiter, { open: byAddress });
    app.get("/", limiter.route({ perUser: beforeHandler(byAddress) }), work.run);
    const both = [app.inject("/"), app.inject("/")];
    await until(() => work.open === 1);
    await settle();
    expect((await limits.inspect({ open: me })).open?.left).toBe(4);
    work.end();
    await until(() => work.begun === 2);
    work.end();
    expect((await Promise.all(both)).map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  });
});

describeEachFastify("a cost, with $version", ({ fastify }) => {
  const limitTokens = () => watchLimits({ tokens: rate(100, minute, { counts: "tokens" }) });

  it.each<{
    what: string;
    says: readonly string[];
    cost?: { tokens: number };
    skips?: boolean;
    isForAll?: boolean;
  }>([
    { what: "forgotten at the route that names its limit", says: ["COST_UNUSABLE"] },
    { what: "written as 1", cost: { tokens: 1 }, says: [] },
    { what: "forgotten where the limit is skipped", skips: true, says: [] },
    { what: "forgotten for a limit that holds for all routes", isForAll: true, says: [] },
  ])("is reported or not when it is $what", async ({ says, cost, skips, isForAll }) => {
    const { limits, codes } = limitTokens();
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    const who = { tokens: skips ? () => skip : byAddress };
    await app.register(limiter, isForAll ? who : {});
    app.get("/", isForAll ? {} : limiter.route(who, cost && { cost }), ok);
    await app.inject("/");
    expect((await limits.inspect({ tokens: me })).tokens?.left).toBe(skips ? 100 : 99);
    expect(codes()).toEqual(says);
  });

  it.each<{ way: string; cost: () => { tokens: number }; says: RegExp }>([
    {
      way: "the body, without `beforeHandler`",
      cost: ((request: FastifyRequest) => ({
        tokens: (request.body as { max: number }).max,
      })) as never,
      says: /reading 'max'.*If it reads the body, write beforeHandler\(/,
    },
    {
      way: "nothing, since it throws undefined",
      cost: () => {
        throw undefined;
      },
      says: /It threw nothing/,
    },
    {
      way: "a promise, here one that rejects",
      cost: (async () => {
        throw new Error("no database");
      }) as never,
      says: /a promise/,
    },
  ])(
    "that is read from $way refuses the request, and that is reported with what to do",
    async ({ cost, says }) => {
      const { limits, notices } = limitTokens();
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter);
      app.post("/", limiter.route({ tokens: byAddress }, { cost }), ok);
      const answer = await app.inject({ method: "POST", url: "/", payload: { max: 7 } });
      expect(answer.statusCode).toBe(400);
      expect(notices).toMatchObject([
        { code: "COST_UNUSABLE", message: expect.stringMatching(says) },
      ]);
    },
  );

  it("is corrected by the handler through `held`, which also says what is left", async () => {
    const { limits } = limitTokens();
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter);
    let left: number | undefined;
    app.get(
      "/",
      limiter.route({ tokens: byAddress }, { cost: { tokens: 50 } }),
      async (request) => {
        const held = limiter.held(request);
        left = held?.limits.tokens?.left;
        held?.setCost({ tokens: 7 });
        return "x";
      },
    );
    await app.inject("/");
    expect(left).toBe(50);
    expect((await limits.inspect({ tokens: me })).tokens?.left).toBe(93);
  });

  it.each(["a hook", "the handler"])(
    "that %s tells, one unit after the other, holds for limits that were asked before and for later ones",
    async (place) => {
      const { limits } = watchLimits({
        early: rate(100, minute, { counts: "tokens" }),
        late: rate(100, minute, { counts: "tokens" }),
        images: rate(100, minute, { counts: "images" }),
      });
      const limiter = fastifyLimiter(limits);
      const app = fastify();
      await app.register(limiter, {
        early: byAddress,
        late: beforeHandler(byAddress),
        images: beforeHandler(byAddress),
      });
      const tell = async (request: FastifyRequest) => {
        limiter.held(request)?.setCost({ tokens: 30 });
        limiter.held(request)?.setCost({ images: 20 });
      };
      if (place === "a hook") app.addHook("preHandler", tell);
      const mark = limiter.route({}, { cost: { tokens: 50, images: 50 } });
      app.get("/", mark, place === "a hook" ? ok : tell);
      await app.inject("/");
      expect(await limits.inspect({ early: me, late: me, images: me })).toMatchObject({
        early: { left: 70 },
        late: { left: 70 },
        images: { left: 80 },
      });
    },
  );
});

describeEachWay("what a request holds, on $way with $version", ({ fastify, rate }) => {
  it("is told about all its limits together, and is absent before the first and on a route without any", async () => {
    const { limits } = watchLimits({ perCaller: rate(5, minute), late: rate(3, minute) });
    const limiter = fastifyLimiter(limits);
    const app = fastify();
    await app.register(limiter);
    const told: unknown[] = [];
    const tell = async (request: FastifyRequest) => {
      const held = limiter.held(request);
      told.push(held && [held.limits.perCaller?.left, held.limits.late?.left]);
    };
    app.addHook("onRequest", tell);
    const late = beforeHandler(byAddress);
    app.get("/", limiter.route({ perCaller: byAddress, late }), tell);
    app.get("/late", limiter.route({ late }), tell);
    app.get("/none", limiter.skip, tell);
    for (const url of ["/", "/late", "/none"]) await app.inject(url);
    expect(told).toEqual([[4, undefined], [4, 2], undefined, [undefined, 1], undefined, undefined]);
  });
});

describeEachWay(
  "a request whose body went on to another server, on $way with $version",
  (version) => {
    async function* breakOff() {
      yield "x";
      await settle();
      throw new Error("The other server is gone");
    }

    async function parseAndSendOn(request: FastifyRequest) {
      const body = await text(request.raw);
      sendBodyOn(request);
      return body;
    }

    async function start(perCaller = byAddress, above?: (app: FastifyInstance) => unknown) {
      const { limits, codes } = watchLimits({
        perCaller: version.rate(5, minute),
        open: concurrency(1),
      });
      const limiter = fastifyLimiter(limits);
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
      above?.(app.app);
      await app.app.register(limiter, { perCaller });
      return { app, limits, limiter, codes };
    }

    it.each<{ what: string; answer: () => unknown; status: number }>([
      { what: "a text", answer: () => "x", status: 200 },
      { what: "a stream", answer: () => Readable.from(["x"]), status: 200 },
      { what: "a stream that breaks off", answer: () => Readable.from(breakOff()), status: 200 },
      {
        what: "an error",
        answer: () => {
          throw new Error("The other server is down");
        },
        status: 500,
      },
    ])("is answered with $what, and leaves no place taken", async ({ answer, status }) => {
      const { app, limits, limiter } = await start();
      const handler = async (request: FastifyRequest) => {
        sendBodyOn(request);
        return answer();
      };
      app.app.post("/", handler);
      app.app.post("/open", limiter.route({ open: byAddress }), handler);
      await app.listen();
      for (const url of ["/", "/open", "/open"]) {
        const sent = await app.send(url, { method: "POST", body: {} });
        expect((await sent.answer)?.status).toBe(status);
        await sent.read().catch(() => undefined);
      }
      const { perCaller, open } = await limits.inspect({ perCaller: me, open: me });
      expect([perCaller?.left, open?.left]).toEqual([2, 1]);
    });

    it("by a hook above the limiter is limited all the same", async () => {
      const { app, limits, limiter } = await start(
        () => me,
        (app) =>
          app.addHook("onRequest", async (request) => {
            await text(request.raw);
            sendBodyOn(request);
          }),
      );
      app.app.removeAllContentTypeParsers();
      app.app.addContentTypeParser("*", (_request, _body, done) => done(null));
      app.app.post("/", limiter.route({ open: () => me }), ok);
      await app.listen();
      for (let i = 0; i < 2; i++)
        expect((await app.ask("/", { method: "POST", body: {} })).status).toBe(200);
      const { perCaller, open } = await limits.inspect({ perCaller: me, open: me });
      expect([perCaller?.left, open?.left]).toEqual([3, 1]);
    });

    it.each([false, "127.0.0.1"])(
      "by a parser counts by the address that it had, also at open work, with trustProxy as %s",
      async (trustProxy) => {
        const { limits, codes } = watchLimits({ open: concurrency(1) });
        const work = new Work();
        const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 }, { trustProxy });
        app.app.addContentTypeParser("application/json", parseAndSendOn);
        await app.app.register(fastifyLimiter(limits), { open: byAddress });
        app.app.post("/", work.run);
        await app.listen();
        const sent = await app.send("/", { method: "POST", body: {} });
        await until(() => work.open === 1);
        expect((await limits.inspect({ open: me })).open?.left).toBe(0);
        work.end();
        expect((await sent.read()).status).toBe(200);
        expect(codes()).toEqual([]);
      },
    );

    it("by a parser counts by the address that it had, also when nobody is named again later", async () => {
      const { limits } = watchLimits({
        first: version.rate(5, minute),
        later: version.rate(5, minute),
      });
      const app = new TestApp({ ...version, protocol: Protocol.HTTP_1 });
      app.app.addContentTypeParser("application/json", parseAndSendOn);
      const nobody = () => "";
      await app.app.register(fastifyLimiter(limits), {
        first: nobody,
        later: beforeHandler(nobody),
      });
      app.app.post("/", async () => "ok");
      await app.listen();
      expect((await app.ask("/", { method: "POST", body: {} })).status).toBe(200);
      const left = await limits.inspect({ first: me, later: me });
      expect([left.first?.left, left.later?.left]).toEqual([4, 4]);
    });

    it("is told when its caller leaves, and not before, also when it asks only then", async () => {
      const { app, limiter } = await start();
      let signal: AbortSignal | undefined;
      app.app.post("/", async (request) => {
        sendBodyOn(request);
        signal = limiter.held(request)?.signal as AbortSignal;
        await once(signal, "abort");
      });
      await app.listen();
      const sent = await app.send("/", { method: "POST", body: {} });
      await until(() => signal !== undefined);
      await settle();
      expect(signal?.aborted).toBe(false);
      await sent.leave();
      expect(signal?.reason).toMatchObject({ message: "The caller left" });
    });

    it("still says what it holds, also without an address", async () => {
      const { app, limiter, codes } = await start();
      app.app.post("/", async (request) => {
        sendBodyOn(request);
        return [limiter.held(request)?.limits.perCaller?.left, byAddress(request)];
      });
      await app.listen();
      const { body } = await app.ask("/", { method: "POST", body: {} });
      expect(JSON.parse(body)).toEqual([4, addressKey("")]);
      expect(codes()).toEqual([]);
    });
  },
);
