import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";
import { addressKey, concurrency, rate } from "limitwell";
import { expect, it } from "vitest";
import { honoLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachHono,
  Listening,
  minute,
  ok,
  until,
  watchLimits,
} from "./test-app.ts";

const HOPWALK = "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/hono.md";

describeEachHono("the address of a caller with $version", ({ Hono }) => {
  /** What a log says after a request with these headers. */
  async function askBehind(
    headers: Readonly<Record<string, string>>,
    who: (c: Context) => string | undefined = byAddress,
  ) {
    const { limits, notices } = watchLimits({ perVisitor: rate(9, minute) });
    const limiter = honoLimiter(limits);
    const app = new Hono();
    app.get("/", limiter({ perVisitor: who as (c: Context) => string }), ok);
    const listening = await Listening.start(app);
    for (let i = 0; i < 2; i += 1) expect((await listening.ask("/", { headers })).status).toBe(200);
    return notices.map(({ code, message }) => ({ code, message }));
  }

  const forwarded = { "x-forwarded-for": "203.0.113.7" };
  const cloudflare = { "cf-connecting-ip": "203.0.113.7" };

  it("is right without a proxy, and the log stays empty", async () => {
    expect(await askBehind({})).toEqual([]);
  });

  it.each([
    {
      where: "a proxy",
      headers: forwarded,
      says: ["getConnInfo gives the address", "in the header that your proxy adds", HOPWALK],
    },
    { where: "Cloudflare", headers: cloudflare, says: ["Cloudflare", HOPWALK] },
  ])("is told to be that of $where, however the app writes it", async ({ headers, says }) => {
    const said = await askBehind(headers);
    expect(said.map(({ code }) => code)).toEqual(["PROXY_NOT_TRUSTED"]);
    for (const text of says) expect(said[0]?.message).toContain(text);
    const plain = (c: Context<{ Bindings: HttpBindings }>) => c.env.incoming.socket.remoteAddress;
    expect(await askBehind(headers, plain)).toEqual(said);
  });

  it("is of no interest to an app that reads it from a header, or counts somebody else", async () => {
    const all = { ...forwarded, ...cloudflare };
    const fromHeader = (c: Context) => addressKey(c.req.header("x-forwarded-for") ?? "");
    for (const who of [() => "ada", fromHeader]) expect(await askBehind(all, who)).toEqual([]);
  });

  it("is told to be none, when what an app reads from a header is something else", async () => {
    const fromHeader = (c: Context) => addressKey(c.req.header("x-forwarded-for"));
    const said = await askBehind({ "x-forwarded-for": "unknown" }, fromHeader);
    expect(said).toEqual([
      { code: "CALLER_MISSING", message: expect.stringContaining("Look at the header") },
    ]);
  });

  it.each([
    { on: "Bun", env: { requestIP: () => ({ address: "192.0.2.1" }) } },
    {
      on: "Bun, below the app's own",
      env: { server: { requestIP: () => ({ address: "192.0.2.1" }) } },
    },
    { on: "Deno", env: { remoteAddr: { hostname: "192.0.2.1" } } },
    { on: "Node", env: { incoming: { socket: { remoteAddress: "192.0.2.1" } } } },
  ])("is known on $on to count who names nobody", async ({ env }) => {
    const { limits, codes } = watchLimits({ perUser: rate(1, minute) });
    const app = new Hono();
    app.use(honoLimiter(limits)({ perUser: () => undefined as unknown as string }));
    app.get("/", ok);
    const ask = async (address: object) => (await app.request("/", {}, address)).status;
    expect([await ask(env), await ask(env)]).toEqual([200, 429]);
    expect((await limits.inspect({ perUser: addressKey("192.0.2.1") })).perUser?.left).toBe(0);
    expect(codes()).toEqual(["CALLER_MISSING"]);
  });

  it("is missing in a test without a server, and the log says so", async () => {
    const { limits, notices } = watchLimits({ perUser: rate(1, minute) });
    const app = new Hono();
    app.use(honoLimiter(limits)({ perUser: () => addressKey(undefined) }));
    app.get("/", ok);
    expect((await app.request("/")).status).toBe(200);
    expect(notices).toMatchObject([
      { code: "CALLER_MISSING", message: expect.stringContaining("Look at what getConnInfo says") },
    ]);
  });

  it("is no matter of the log for a caller who has gone before anybody looks, and nothing runs for them", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(9, minute), open: concurrency(1) });
    const limiter = honoLimiter(limits);
    let asked = 0;
    let ran = 0;
    const app = new Hono();
    app.use(async (c: Context<{ Bindings: HttpBindings }>, next) => {
      await new Promise((resolve) => c.env.incoming.socket.once("close", resolve));
      await next();
      asked += 1;
    });
    app.get("/", limiter({ perVisitor: byAddress, open: byAddress }), (c) => {
      ran += 1;
      return c.text("ok");
    });
    const listening = await Listening.start(app);
    const { sent, leave } = listening.begin("/");
    await until(() => sent.socket?.connecting === false);
    leave();
    await until(() => asked === 1);
    expect(ran).toBe(0);
    expect(codes()).toEqual([]);
  });
});
