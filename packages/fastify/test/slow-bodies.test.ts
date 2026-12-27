import { once } from "node:events";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { addressKey, failures, type LimitMap } from "limitwell";
import { describe, expect, it, vi } from "vitest";
import { beforeHandler, type FastifyOptions, fastifyLimits, ip } from "../src/index.ts";
import { moveTimeByHand, pass, SECOND, settle, until } from "./moved-time.ts";
import {
  type Connection,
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

const TYPE = "text/signed";
const slowly = { method: "POST", type: TYPE } as const;
const wrong = () => Object.assign(new Error("wrong signature"), { statusCode: 401 });

interface SignInLimits extends LimitMap {
  readonly signIns: ReturnType<typeof failures>;
}

/** An app where a body is an attempt, and so many may fail. */
async function limitBodies(
  connection: Connection,
  size: number,
  {
    bodyLimit = 1_000_000,
    above,
    signIns = ip,
    trustProxy = false,
    ...options
  }: Partial<FastifyOptions<SignInLimits>> & {
    /** What the app adds before the plugin. */
    readonly above?: (app: FastifyInstance) => void;
    readonly bodyLimit?: number;
    readonly signIns?: (request: FastifyRequest) => string;
    readonly trustProxy?: string | false;
  } = {},
) {
  const { limits, codes } = watchLimits({ signIns: failures(size, { minutes: 15 }) });
  const failed = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode === 401;
  const protect = fastifyLimits(limits, { failed, ...options });
  const app = new TestApp(connection, { trustProxy });
  above?.(app.app);
  await app.app.register(protect);
  app.app.post("/", { bodyLimit, ...protect.route({ signIns }) }, async () => "in");
  const left = async () => (await limits.inspect({ signIns: me })).signIns?.left;
  return { app, protect, left, codes };
}

/** Counts what an app judges. */
function createJudge() {
  const judge = Object.assign(
    (said: string) => {
      judge.judged += 1;
      if (said.trim() !== "right") throw wrong();
      return said;
    },
    { judged: 0 },
  );
  return judge;
}

interface WayToJudge {
  readonly way: string;
  add(app: FastifyInstance, judge: (said: string) => string): void;
}

/** Everything before a handler that can judge an attempt by its body. */
const WAYS_TO_JUDGE: readonly WayToJudge[] = [
  {
    way: "a parser that is given all of it",
    add: (app, judge) =>
      app.addContentTypeParser(
        TYPE,
        { parseAs: "string" },
        async (_request: FastifyRequest, body: string) => judge(body),
      ),
  },
  {
    way: "a parser that reads it to its end",
    add: (app, judge) =>
      app.addContentTypeParser(TYPE, async (_request: FastifyRequest, body: Readable) =>
        judge(await text(body)),
      ),
  },
  {
    way: "a parser that needs only its first line",
    add: (app, judge) =>
      app.addContentTypeParser(TYPE, (_request: FastifyRequest, body: Readable, done) => {
        let said = "";
        body.on("data", (piece) => {
          said += piece;
          if (!said.includes("\n")) return;
          try {
            done(null, judge(said));
          } catch (error) {
            done(error as Error);
          }
        });
      }),
  },
  {
    way: "a hook before the parser",
    add: (app, judge) => {
      app.addHook("preParsing", async (_request, _reply, body) =>
        Readable.from([Buffer.from(judge(await text(body as Readable)))]),
      );
      app.addContentTypeParser(TYPE, { parseAs: "string" }, async () => "read");
    },
  },
];

describeEachConnection("an attempt with a slow body over $protocol with $version", (connection) => {
  describe.each(WAYS_TO_JUDGE)("judged by $way", ({ add }) => {
    it("is judged only with a place, however many bodies end at the same moment", async () => {
      const { app, left, codes } = await limitBodies(connection, 5);
      const judge = createJudge();
      add(app.app, judge);
      await app.listen();
      const slow: Sent[] = [];
      for (let round = 0; round < 4; round++) {
        const more = await Promise.all(Array.from({ length: 5 }, () => app.send("/", slowly)));
        for (const { body } of more) body.write("wro");
        await settle();
        await pass(SECOND);
        expect(await left()).toBe(5);
        slow.push(...more);
      }
      for (const { body } of slow) body.end("ng\n");
      const answers = await Promise.all(slow.map((sent) => sent.read()));
      const all = answers.map(({ status }) => status).sort();
      expect(all).toEqual([...Array(5).fill(401), ...Array(15).fill(429)]);
      expect(judge.judged).toBe(5);
      expect(await left()).toBe(0);
      expect(codes()).toEqual([]);
    });

    it("costs nothing when it is right", async () => {
      const { app, left } = await limitBodies(connection, 1);
      const judge = createJudge();
      add(app.app, judge);
      await app.listen();
      const slow = await app.send("/", slowly);
      slow.body.write("ri");
      await settle();
      await pass(3 * SECOND);
      slow.body.write("gh");
      await settle();
      await pass(3 * SECOND);
      slow.body.end("t\n");
      expect((await slow.read()).status).toBe(200);
      expect(judge.judged).toBe(1);
      await until(async () => (await left()) === 1);
    });
  });

  it("is judged only with a place also by a hook above the plugin, however many bodies end at the same moment", async () => {
    const judge = createJudge();
    const { app } = await limitBodies(connection, 5, {
      above: (above) => {
        above.addContentTypeParser(
          TYPE,
          { parseAs: "string" },
          async (_: unknown, body: string) => body,
        );
        above.addHook("preValidation", async ({ body }) => void judge(body as string));
      },
    });
    await app.listen();
    const slow: Sent[] = [];
    for (let round = 0; round < 3; round++) {
      slow.push(...(await Promise.all(Array.from({ length: 5 }, () => app.send("/", slowly)))));
      await settle();
      await pass(SECOND);
    }
    for (const { body } of slow) body.end("wrong");
    await Promise.all(slow.map((sent) => sent.read()));
    expect(judge.judged).toBe(5);
  });

  it("keeps nobody else out, also when a byte comes now and then", async () => {
    const { app, left } = await limitBodies(connection, 5);
    app.app.addContentTypeParser(TYPE, { parseAs: "string" }, async () => "read");
    await app.listen();
    const all = await Promise.all(Array.from({ length: 5 }, () => app.send("/", slowly)));
    await settle();
    expect(await left()).toBe(0);
    for (let round = 0; round < 3; round++) {
      await pass(SECOND);
      for (const { body } of all) body.write("x");
      await settle();
      expect(await left()).toBe(5);
    }
    expect((await app.ask("/", { method: "POST" })).status).toBe(200);
  });

  it.each<{ busy: string; isWhole: boolean; add(app: FastifyInstance, check: Work): void }>([
    {
      busy: "a parser with a body that is there",
      isWhole: true,
      add: (app, check) =>
        app.addContentTypeParser(TYPE, { parseAs: "string" }, async () => {
          await check.run();
          throw wrong();
        }),
    },
    {
      busy: "a parser that has more to read",
      isWhole: false,
      add: (app, check) =>
        app.addContentTypeParser(TYPE, (_request: FastifyRequest, body: Readable, done) => {
          body.once("data", async () => {
            body.pause();
            body.unshift("more");
            await check.run();
            done(wrong());
          });
        }),
    },
    {
      busy: "a hook that hasn't looked at the body",
      isWhole: false,
      add: (app, check) =>
        app.addHook("preParsing", async () => {
          await check.run();
          throw wrong();
        }),
    },
  ])("keeps its place while the app works on it: $busy", async ({ add, isWhole }) => {
    const { app, left } = await limitBodies(connection, 5);
    const check = new Work();
    add(app.app, check);
    await app.listen();
    const all = await Promise.all(Array.from({ length: 6 }, () => app.send("/", slowly)));
    const answered = Promise.all(all.map((sent) => sent.read()));
    for (const { body } of all) {
      body.write("wrong");
      if (isWhole) body.end();
    }
    await until(() => check.open === 5);
    for (let round = 0; round < 3; round++) await pass(SECOND);
    await settle();
    expect(check.begun).toBe(5);
    check.end();
    const answers = await answered;
    expect(answers.map(({ status }) => status).sort()).toEqual([401, 401, 401, 401, 401, 429]);
    expect(await left()).toBe(0);
  });

  it("gives its place back when a hook that was slow is through and the body isn't there", async () => {
    const { app, left } = await limitBodies(connection, 5);
    const check = new Work();
    app.app.addHook("preParsing", async () => void (await check.run()));
    app.app.addContentTypeParser(TYPE, { parseAs: "string" }, async () => "read");
    await app.listen();
    const slow = await app.send("/", slowly);
    await until(() => check.open === 1);
    await pass(SECOND);
    expect(await left()).toBe(4);
    check.end();
    await settle();
    await pass(SECOND);
    expect(await left()).toBe(5);
    slow.body.end("x");
    expect((await slow.read()).status).toBe(200);
  });

  it("has its place again before its handler, which keeps it, when its reader was through early", async () => {
    const { app, protect, left } = await limitBodies(connection, 1);
    const check = new Work();
    app.app.addContentTypeParser(TYPE, (_request: FastifyRequest, body: Readable, done) => {
      body.once("data", async () => {
        await check.run();
        done(null, body);
      });
    });
    app.app.post("/rest", protect.route({ signIns: ip }), ({ body }) => text(body as Readable));
    await app.listen();
    const slow = await app.send("/rest", slowly);
    slow.body.write("first");
    await until(() => check.open === 1);
    await pass(SECOND);
    expect(await left()).toBe(1);
    check.end();
    await until(async () => (await left()) === 0);
    for (let round = 0; round < 3; round++) await pass(SECOND);
    await settle();
    expect(await left()).toBe(0);
    slow.body.end("rest");
    expect(await slow.read()).toMatchObject({ status: 200, body: "rest" });
    await until(async () => (await left()) === 1);
  });

  it("asks for its place once, also when its reader is through while it waits", async () => {
    const { app, left } = await limitBodies(connection, 1);
    const checks = [new Work(), new Work()] as const;
    app.app.addContentTypeParser(TYPE, (request: FastifyRequest, body: Readable, done) => {
      body.once("data", async () => {
        await checks[request.headers["x-other"] === undefined ? 0 : 1].run();
        done(null, "read");
      });
      body.resume();
    });
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("x");
    await until(() => checks[0].open === 1);
    await pass(SECOND);
    const other = await app.send("/", { ...slowly, headers: { "x-other": "yes" } });
    other.body.end("x");
    await until(() => checks[1].open === 1);
    slow.body.end("x");
    await settle();
    checks[0].end();
    await settle();
    checks[1].end();
    const answers = await Promise.all([other.read(), slow.read()]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    await until(async () => (await left()) === 1);
  });

  it("leaves no timer behind when it was refused before anybody read its body", async () => {
    const { app } = await limitBodies(connection, 5);
    app.app.addHook("preParsing", async () => {
      throw wrong();
    });
    await app.listen();
    await app.ask("/", { method: "POST", body: "x" });
    await settle();
    const before = vi.getTimerCount();
    const slow = await app.send("/", slowly);
    expect((await slow.read()).status).toBe(401);
    await until(() => vi.getTimerCount() <= before);
  });

  it("isn't read any further while it waits for its place with as much as a body may have", async () => {
    const { app } = await limitBodies(connection, 1, { bodyLimit: 1000 });
    const check = new Work();
    let readFrom = () => 0;
    app.app.addHook("onRequest", async ({ raw }) => {
      const { socket } = raw;
      readFrom = () => socket.bytesRead;
    });
    let size = 0;
    app.app.addContentTypeParser("text/other", { parseAs: "string" }, check.run);
    app.app.addContentTypeParser(TYPE, async (_request: FastifyRequest, body: Readable) => {
      size = (await text(body)).length;
    });
    await app.listen();
    const slow = await app.send("/", slowly);
    const read = readFrom;
    slow.body.write("x");
    await settle();
    await pass(SECOND);
    const other = await app.send("/", { method: "POST", type: "text/other" });
    other.body.end("x");
    await until(() => check.open === 1);
    slow.body.end("x".repeat(9_999_999));
    await settle();
    await settle();
    expect(read()).toBeLessThan(3_000_000);
    check.end();
    expect((await other.read()).status).toBe(200);
    expect((await slow.read()).status).toBe(200);
    expect(size).toBe(10_000_000);
  });

  it("reaches its reader whole and in order, also in more pieces and longer than a body may be", async () => {
    const { app, left } = await limitBodies(connection, 1, { bodyLimit: 1000 });
    let given = "";
    app.app.addContentTypeParser(TYPE, async (_request: FastifyRequest, body: Readable) => {
      body.setEncoding("utf8");
      for await (const piece of body) given += piece;
    });
    await app.listen();
    const pieces = Array.from({ length: 3000 }, (_, i) => `${i},`);
    const slow = await app.send("/", slowly);
    slow.body.write(pieces.slice(0, 10).join(""));
    await settle();
    await pass(SECOND);
    for (const piece of pieces.slice(10, 2500)) slow.body.write(piece);
    await until(() => given.includes("2499,"));
    expect(await left()).toBe(0);
    await pass(SECOND);
    expect(await left()).toBe(1);
    for (const piece of pieces.slice(2500)) slow.body.write(piece);
    slow.body.end();
    expect((await slow.read()).status).toBe(200);
    expect(given).toBe(pieces.join(""));
  });

  it("is refused before anybody has judged it, and whoever reads it is told that no more comes", async () => {
    const { app } = await limitBodies(connection, 1);
    const judge = createJudge();
    let wasTold = false;
    app.app.addContentTypeParser(TYPE, async (_request: FastifyRequest, body: Readable) => {
      body.resume();
      await finished(body).catch((error) => {
        wasTold = true;
        throw error;
      });
      return judge("wrong");
    });
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("wro");
    await settle();
    await pass(SECOND);
    const other = await app.send("/", slowly);
    other.body.end("wrong");
    expect((await other.read()).status).toBe(401);
    slow.body.end("ng");
    expect((await slow.read()).status).toBe(429);
    await until(() => wasTold);
    expect(judge.judged).toBe(1);
  });

  it.each([
    { when: "before its end", end: undefined },
    { when: "after its end, while it waits for a place", end: "ng" },
  ])("takes nothing and is judged by nobody when its sender leaves $when", async ({ end }) => {
    const { app, left } = await limitBodies(connection, 1);
    const check = new Work();
    app.app.addContentTypeParser(TYPE, { parseAs: "string" }, check.run);
    let answers = 0;
    app.app.addHook("onSend", async () => {
      answers += 1;
      await settle();
    });
    app.app.addHook("onError", async () => settle());
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("wro");
    await settle();
    await pass(SECOND);
    const other = await app.send("/", slowly);
    other.body.end("right");
    await until(() => check.open === 1);
    if (end !== undefined) slow.body.end(end);
    await settle();
    await slow.leave();
    await settle();
    expect(answers).toBe(1);
    expect(check.begun).toBe(1);
    check.end();
    expect((await other.read()).status).toBe(200);
    await until(async () => (await left()) === 1);
    expect(check.begun).toBe(1);
  });

  it("ends once when its sender leaves while it waits for a place, and its reader was through early", async () => {
    const { app, left } = await limitBodies(connection, 1);
    const checks = [new Work(), new Work()] as const;
    app.app.addContentTypeParser(TYPE, (request: FastifyRequest, body: Readable, done) => {
      body.once("data", async () => {
        await checks[request.headers["x-other"] === undefined ? 0 : 1].run();
        done(null, "read");
      });
      body.resume();
    });
    let answers = 0;
    app.app.addHook("onSend", async () => {
      answers += 1;
    });
    app.app.addHook("onError", async () => settle());
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("x");
    await until(() => checks[0].open === 1);
    await pass(SECOND);
    const other = await app.send("/", { ...slowly, headers: { "x-other": "yes" } });
    other.body.end("x");
    await until(() => checks[1].open === 1);
    checks[0].end();
    await settle();
    await slow.leave();
    await until(() => answers === 1);
    await settle();
    expect(answers).toBe(1);
    checks[1].end();
    expect((await other.read()).status).toBe(200);
    await until(async () => (await left()) === 1);
  });

  it("ends when its sender leaves and whoever reads its body keeps that to itself", async () => {
    const { app, left } = await limitBodies(connection, 5);
    let began = 0;
    app.app.addHook("preParsing", async (_request, _reply, body) => {
      began += 1;
      await text(body as Readable).catch(() => undefined);
      return Readable.from(["right"]);
    });
    let answers = 0;
    app.app.addHook("onSend", async () => {
      answers += 1;
    });
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("wro");
    await until(() => began === 1);
    await settle();
    await pass(SECOND);
    expect(await left()).toBe(5);
    await slow.leave();
    await until(() => answers === 1);
    expect(await left()).toBe(5);
  });

  it("counts when a check that began with its first bytes fails later", async () => {
    const { app, left } = await limitBodies(connection, 5);
    const check = new Work();
    app.app.addContentTypeParser(TYPE, (_request: FastifyRequest, body: Readable, done) => {
      body.once("data", async () => {
        await check.run();
        done(wrong());
      });
      body.resume();
    });
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("wro");
    await until(() => check.open === 1);
    await pass(SECOND);
    expect(await left()).toBe(5);
    check.end();
    expect((await slow.read()).status).toBe(401);
    await until(async () => (await left()) === 4);
  });

  it("goes to the error handler of the app, once, when `refuse` throws", async () => {
    const { app } = await limitBodies(connection, 1, {
      refuse: () => {
        throw Object.assign(new Error("refuse is broken"), { statusCode: 418 });
      },
    });
    const errors: string[] = [];
    app.app.setErrorHandler((error: Error, _request, reply) => {
      errors.push(error.message);
      reply.send(error);
    });
    app.app.addContentTypeParser(TYPE, { parseAs: "string" }, async () => {
      throw wrong();
    });
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("wro");
    await settle();
    await pass(SECOND);
    const other = await app.send("/", slowly);
    other.body.end("wrong");
    expect((await other.read()).status).toBe(401);
    slow.body.end("ng");
    expect((await slow.read()).status).toBe(418);
    expect(errors).toEqual(["wrong signature", "refuse is broken"]);
  });

  describe("whose place others have taken meanwhile", () => {
    /** The slow one came first and has given its place back, one is at work there, and one waits. */
    async function sendThree(perCaller: number) {
      const overLimit = { waitUpTo: { seconds: 30 }, maxWaiting: { perCaller } };
      const signIns = failures(1, { minutes: 15 }, { overLimit });
      const { limits } = watchLimits({ signIns });
      const protect = fastifyLimits(limits, { failed: () => false });
      const app = new TestApp(connection);
      await app.app.register(protect);
      const work = new Work();
      const begun: unknown[] = [];
      app.app.post("/", protect.route({ signIns: ip }), async ({ body }) => {
        begun.push(body);
        return work.run();
      });
      await app.listen();
      const slow = await app.send("/", { method: "POST", type: "application/json" });
      slow.body.write('"came ');
      const answers = [slow.read()];
      await settle();
      await pass(SECOND);
      answers.push(app.ask("/", { method: "POST", body: "came second" }));
      await until(() => work.open === 1);
      answers.push(app.ask("/", { method: "POST", body: "came third" }));
      await settle();
      slow.body.end('first"');
      await settle();
      return { answers, work, begun };
    }

    it("goes before those who came later", async () => {
      const { answers, work, begun } = await sendThree(5);
      for (const round of [1, 2, 3]) {
        await until(() => work.begun === round);
        work.end();
      }
      const all = await Promise.all(answers);
      expect(all.map(({ status }) => status)).toEqual([200, 200, 200]);
      expect(begun).toEqual(["came second", "came first", "came third"]);
    });

    it("is refused like everybody when as many wait as may", async () => {
      const { answers, work } = await sendThree(1);
      expect(await answers[0]).toMatchObject({
        status: 429,
        body: expect.stringContaining("TOO_MANY_WAITING"),
      });
      work.end();
      await until(() => work.begun === 2);
      work.end();
      const all = await Promise.all(answers);
      expect(all.map(({ status }) => status)).toEqual([429, 200, 200]);
    });
  });

  it("gives its place back again while it waits at a limit that needs the body, and counts once at each", async () => {
    const quarter = { minutes: 15 } as const;
    const { limits } = watchLimits({
      perAddress: failures(2, quarter),
      perAccount: failures(1, quarter),
    });
    const failed = (_request: FastifyRequest, reply: FastifyReply) => reply.statusCode === 401;
    const protect = fastifyLimits(limits, { failed });
    const app = new TestApp(connection);
    await app.app.register(protect);
    const check = new Work();
    const perAddress = ({ headers }: FastifyRequest) => String(headers["x-from"]);
    const perAccount = beforeHandler(({ body }) => String(body));
    app.app.post("/", protect.route({ perAddress, perAccount }), async (request, reply) => {
      await check.run();
      return perAddress(request) === "office" ? reply.code(401).send("no") : "in";
    });
    await app.listen();
    const left = async () => {
      const now = await limits.inspect({ perAddress: "office", perAccount: "ada" });
      return [now.perAddress?.left, now.perAccount?.left];
    };
    const first = await app.send("/", {
      method: "POST",
      headers: { "x-from": "home" },
      body: "ada",
    });
    await until(() => check.open === 1);
    const slow = await app.send("/", {
      method: "POST",
      headers: { "x-from": "office" },
      type: "application/json",
    });
    slow.body.write('"a');
    await until(async () => (await left())[0] === 1);
    await pass(SECOND);
    expect(await left()).toEqual([2, 0]);
    slow.body.end('da"');
    await settle();
    expect(await left()).toEqual([2, 0]);
    check.end();
    await until(() => check.begun === 2);
    expect(await left()).toEqual([1, 0]);
    check.end();
    expect((await first.read()).status).toBe(200);
    expect((await slow.read()).status).toBe(401);
    await settle();
    expect(await left()).toEqual([1, 0]);
    expect((await app.ask("/", { method: "POST", body: "ada" })).status).toBe(429);
  });

  it("passes two limiters, and is judged once", async () => {
    const { app, left } = await limitBodies(connection, 1);
    const second = watchLimits({ attempts: failures(1, { minutes: 15 }) });
    const failed = () => false;
    await app.app.register(fastifyLimits(second.limits, { failed }), { attempts: ip });
    const judge = createJudge();
    app.app.addContentTypeParser(
      TYPE,
      { parseAs: "string" },
      async (_request: FastifyRequest, body: string) => judge(body),
    );
    app.app.post("/both", async () => "in");
    await app.listen();
    const slow = await app.send("/", slowly);
    slow.body.write("ri");
    await settle();
    await pass(SECOND);
    expect(await left()).toBe(1);
    slow.body.end("ght");
    expect((await slow.read()).status).toBe(200);
    expect(judge.judged).toBe(1);
    await until(async () => (await left()) === 1);
    expect((await second.limits.inspect({ attempts: me })).attempts?.left).toBe(1);
  });
});

describeEachFastify("a refused body on a connection that stays, with $version", (version) => {
  it("is read to its end, so the next request gets its answer", async () => {
    const { app } = await limitBodies({ ...version, protocol: Protocol.HTTP_1 }, 1);
    let began = 0;
    app.app.addContentTypeParser(TYPE, async (_request: FastifyRequest, body: Readable) => {
      began += 1;
      if ((await text(body)) !== "right") throw wrong();
    });
    app.app.post("/next", async () => "next");
    await app.listen();
    const socket = connect(app.port, "127.0.0.1");
    let said = "";
    socket.on("data", (piece) => {
      said += piece;
    });
    const long = "x".repeat(5_000_000);
    socket.write(
      `POST / HTTP/1.1\r\nHost: a\r\nContent-Type: ${TYPE}\r\nContent-Length: ${long.length + 1}\r\n\r\nx`,
    );
    await until(() => began === 1);
    await settle();
    await pass(SECOND);
    const other = await app.send("/", slowly);
    other.body.end("wrong");
    expect((await other.read()).status).toBe(401);
    socket.write(long);
    socket.write("POST /next HTTP/1.1\r\nHost: a\r\nContent-Length: 0\r\n\r\n");
    await until(() => said.includes("next"));
    expect(said).toContain("429 Too Many Requests");
    socket.destroy();
  });
});

describeEachFastify("a slow body that goes on to another server, with $version", (version) => {
  const connection = { ...version, protocol: Protocol.HTTP_1 };
  const proxy = "127.0.0.1";

  it.each<{
    named: string;
    signIns: (request: FastifyRequest) => string;
    trustProxy: string | false;
  }>([
    { named: "by `ip`", signIns: ip, trustProxy: false },
    { named: "by `ip` behind a proxy", signIns: ip, trustProxy: proxy },
    {
      named: "by the app from its address",
      signIns: ({ ip }) => addressKey(ip),
      trustProxy: false,
    },
    {
      named: "by nobody yet behind a proxy",
      signIns: ({ raw }) => (raw.destroyed ? "somebody" : undefined) as string,
      trustProxy: proxy,
    },
  ])(
    "is a failed attempt of whoever was named on arrival, $named, also when that server answers before its end",
    async ({ signIns, trustProxy }) => {
      const { app, left } = await limitBodies(connection, 5, { signIns, trustProxy });
      const check = new Work();
      app.app.addContentTypeParser(TYPE, async (request: FastifyRequest, body: Readable) => {
        await once(body, "data");
        sendBodyOn(request);
        await check.run();
        if (request.headers["judged-by"] === "parser") throw wrong();
      });
      app.app.addHook("preHandler", async () => {
        throw wrong();
      });
      await app.listen();
      const all = await Promise.all(
        ["parser", "handler"].map((by) =>
          app.send("/", { ...slowly, headers: { "judged-by": by } }),
        ),
      );
      for (const { body } of all) body.write("wro");
      await until(() => check.open === 2);
      await pass(SECOND);
      expect(await left()).toBe(5);
      check.end();
      for (const sent of all) expect((await sent.read()).status).toBe(401);
      await until(async () => (await left()) === 3);
    },
  );
});
