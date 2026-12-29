import { IncomingMessage, ServerResponse } from "node:http";
import { type AddressInfo, connect, Socket } from "node:net";
import type { Request, Response } from "express";
import { addressKey, rate } from "limitwell";
import { expect, it } from "vitest";
import { expressLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachExpress,
  Listening,
  minute,
  ok,
  until,
  watchLimits,
} from "./test-app.ts";

const HOPWALK = "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/express.md";

describeEachExpress("the address of a caller with $version", ({ express }) => {
  /** What a log says after a request with these headers, and who was counted. */
  async function askBehind(
    trust: boolean | number | string | undefined,
    headers: Readonly<Record<string, string>>,
    who: (req: Request) => string = byAddress,
  ) {
    const { limits, notices } = watchLimits({ perVisitor: rate(9, minute) });
    const limiter = expressLimiter(limits);
    const app = express();
    if (trust !== undefined) app.set("trust proxy", trust);
    let counted = "";
    app.get("/", limiter({ perVisitor: (req) => (counted = who(req)) }), ok);
    const listening = await Listening.start(app);
    for (let i = 0; i < 2; i += 1) expect((await listening.ask("/", { headers })).status).toBe(200);
    return { counted, said: notices.map(({ code, message }) => ({ code, message })) };
  }

  const forwarded = { "x-forwarded-for": "203.0.113.7" };
  const cloudflare = { "cf-connecting-ip": "203.0.113.7" };
  const visitor = addressKey("203.0.113.7");

  it.each([
    { how: "without a proxy", trust: undefined, headers: {}, counted: addressKey("127.0.0.1") },
    { how: "behind one that is named", trust: "127.0.0.1", headers: forwarded, counted: visitor },
    { how: "behind one that is counted", trust: 1, headers: forwarded, counted: visitor },
    {
      how: "behind Cloudflare and a proxy that are both named",
      trust: "127.0.0.1",
      headers: { ...forwarded, ...cloudflare },
      counted: visitor,
    },
  ])("is right $how, and the log stays empty", async ({ trust, headers, counted }) => {
    expect(await askBehind(trust, headers)).toEqual({ counted, said: [] });
  });

  it.each([
    {
      when: "nothing is said about a proxy",
      trust: undefined,
      headers: forwarded,
      code: "PROXY_NOT_TRUSTED",
      says: ["trust proxy is off", 'app.set("trust proxy", "10.0.0.5")'],
    },
    {
      when: "another proxy is named",
      trust: "10.0.0.5",
      headers: forwarded,
      code: "PROXY_NOT_TRUSTED",
      says: ["trust proxy doesn't name the address", "req.socket.remoteAddress"],
    },
    {
      when: "everybody is trusted",
      trust: true,
      headers: forwarded,
      code: "FRAMEWORK_TRUSTS_EVERY_PROXY",
      says: ["trust proxy is true", 'app.set("trust proxy", "10.0.0.5")'],
    },
    {
      when: "only the proxy behind Cloudflare is named",
      trust: "127.0.0.1",
      headers: { "x-forwarded-for": "162.158.1.1", ...cloudflare },
      code: "PROXY_NOT_TRUSTED",
      says: ["Cloudflare", HOPWALK],
    },
  ])("is told to be wrong when $when", async ({ trust, headers, code, says }) => {
    const { said } = await askBehind(trust, headers);
    expect(said.map((one) => one.code)).toEqual([code]);
    for (const text of says) expect(said[0]?.message).toContain(text);
    const plain = await askBehind(trust, headers, (req) => String(req.ip));
    expect(plain.said).toEqual(said);
  });

  it("is of no interest to an app that counts somebody else, or finds it in another way", async () => {
    for (const who of [() => "ada", () => visitor])
      expect((await askBehind(undefined, { ...forwarded, ...cloudflare }, who)).said).toEqual([]);
  });

  it("is gone once the body was sent on to another server, and the log says where the limit belongs", async () => {
    const { limits, notices } = watchLimits({ perVisitor: rate(1, minute) });
    const limiter = expressLimiter(limits);
    const app = express();
    app.use((req, _res, next) => {
      // As `undici` does it, also inside of a proxy, when it is through with a body.
      Object.assign(req, { socket: null });
      req.destroy();
      next();
    });
    app.post("/", limiter({ perVisitor: byAddress }), ok);
    const listening = await Listening.start(app);
    expect(await listening.askTimes(2, "/", { method: "POST", body: "{}" })).toEqual([200, 429]);
    expect(notices[0]).toMatchObject({
      code: "CALLER_MISSING",
      message: expect.stringContaining("Let the limit stand above whatever sends it on"),
    });
  });

  it("can't be read of a request that isn't from Express, and the error names the right package", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(9, minute) });
    const middleware = expressLimiter(limits)({ perVisitor: byAddress });
    // What Fastify gives to a middleware.
    const request = Object.assign(new IncomingMessage(new Socket()), { url: "/", method: "GET" });
    const response = new ServerResponse(request);
    const ask = () => middleware(request as Request, response as Response, () => undefined);
    expect(ask).toThrow("use @limitwell/fastify");
    expect(codes()).toEqual([]);
  });

  it("is no reason to end for a caller who has gone before anybody looks", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(9, minute) });
    const limiter = expressLimiter(limits);
    const asked: boolean[] = [];
    const app = express();
    app.use((req, _res, next) => {
      req.socket.once("close", () => {
        next();
        asked.push(true);
      });
    });
    app.get("/", limiter({ perVisitor: byAddress }), () => {
      throw new Error("must not run");
    });
    const listening = await Listening.start(app);
    const socket = connect((listening.server.address() as AddressInfo).port, "127.0.0.1");
    socket.write("GET / HTTP/1.1\r\nhost: a\r\n\r\n", () => socket.resetAndDestroy());
    await until(() => asked.length === 1);
    expect(codes()).toEqual([]);
  });
});
