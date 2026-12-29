// A Hono app that runs on Node, Bun and Deno alike. `runtimes.test.ts` asks it.
import { honoLimiter } from "@limitwell/hono";
import { type Context, Hono } from "hono";
import { streamText } from "hono/streaming";
import {
  addressKey,
  concurrency,
  defineLimits,
  failures,
  memory,
  type Notice,
  rate,
  type Store,
} from "limitwell";

const minute = { minutes: 1 } as const;

/** What each server does in its own way, as Hono's helpers for it do. */
interface Platform {
  /** Tells the address of whoever is connected. */
  readAddress(c: Context): string | undefined;
  /** Takes a connection over as a WebSocket, and answers for that. */
  openSocket(c: Context): Response;
}

export function makeApp({ readAddress, openSocket }: Platform, store: Store = memory()): Hono {
  const notices: Notice[] = [];
  const limits = defineLimits(
    {
      perVisitor: rate(3, minute),
      logins: failures(2, minute),
      exports: concurrency(1),
      line: concurrency(1, { overLimit: { waitUpTo: minute } }),
    },
    { store, log: (notice) => void notices.push(notice) },
  );
  const limiter = honoLimiter(limits, { headers: true, failed: (c) => c.res.status === 401 });

  /** Each test names a caller of its own. */
  const byName = (c: Context) => c.req.query("caller") ?? "nobody";
  /** Work that goes on until somebody asks for `/end`. */
  const working = new Map<string, () => void>();
  const work = (c: Context) =>
    new Promise<void>((resolve) => {
      working.set(byName(c), resolve);
    });
  let ended = 0;

  const app = new Hono();
  app.get("/end", (c) => {
    working.get(byName(c))?.();
    return c.text("ok");
  });
  app.get("/seen", async (c) => {
    const { exports: open } = await limits.inspect({ exports: byName(c) });
    const { logins } = await limits.inspect({ logins: byName(c) });
    const codes = notices.map(({ code }) => code);
    const isWorking = working.has(byName(c));
    return c.json({ open: open?.left, logins: logins?.left, codes, ended, isWorking });
  });

  app.get("/", limiter({ perVisitor: byName }), (c) => c.text("hello"));
  app.get("/by-address", limiter({ perVisitor: (c) => addressKey(readAddress(c)) }), (c) =>
    c.text(addressKey(readAddress(c))),
  );
  const text = (c: Context) => c.text("a".repeat(Number(c.req.query("size"))));
  app.get("/bare-text", text);
  app.get("/text", limiter({ exports: byName }), text);
  app.post("/login", limiter({ logins: byName }), async (c) => {
    const { password } = await c.req.json<{ password: string }>();
    return password === "right" ? c.text("welcome") : c.text("wrong", 401);
  });
  app.get("/export", limiter({ exports: byName }), async (c) => {
    const signal = limiter.held(c)?.signal;
    signal?.addEventListener("abort", () => {
      ended += 1;
      working.get(byName(c))?.();
    });
    await work(c);
    return c.text("done");
  });
  app.post("/webhook", limiter({ exports: byName }, { runWhenCallerLeft: true }), async (c) => {
    await work(c);
    return c.text("done");
  });
  app.get("/stream", limiter({ exports: byName }), (c) => {
    const signal = limiter.held(c)?.signal;
    return streamText(c, async (stream) => {
      signal?.addEventListener("abort", () => working.get(byName(c))?.());
      await stream.write("a");
      await work(c);
      if (!signal?.aborted) await stream.write("b");
    });
  });
  app.get("/chat", limiter({ exports: byName }), openSocket);
  app.get("/line", limiter({ line: byName }), async (c) => {
    await work(c);
    return c.text("done");
  });
  return app;
}
