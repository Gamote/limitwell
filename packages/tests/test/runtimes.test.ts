import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makeApp } from "./runtimes/app.ts";

/**
 * Node serves the app, unless `RUNTIME` names another program: `bun`, or `deno`. Those run the built packages, and keep
 * their counts in the Redis at `REDIS_URL`.
 */
const runtime = process.env["RUNTIME"];
/** Only the client of Redis needs more than the network. */
const MAY_ON_DENO = ["--allow-net", "--allow-env=REDIS_*"];
const COMMANDS: Readonly<Record<string, readonly string[]>> = {
  bun: ["run"],
  deno: ["run", "--no-prompt", ...MAY_ON_DENO, "--node-modules-dir=manual"],
};

let at = "";
let server: Server | undefined;
let program: ChildProcess | undefined;

beforeAll(async () => {
  if (runtime === undefined) {
    const { fetch } = makeApp({
      readAddress: (c) => getConnInfo(c).remote.address,
      openSocket: () => new Response(null),
    });
    server = serve({ fetch, port: 0 }) as Server;
    await once(server, "listening");
    at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return;
  }
  const app = path.join(import.meta.dirname, "runtimes", "serve.ts");
  const args = [...(COMMANDS[runtime] ?? []), app, process.env["REDIS_URL"] ?? ""].filter(Boolean);
  program = spawn(runtime, args, { stdio: ["ignore", "pipe", "inherit"] });
  for await (const line of createInterface({ input: program.stdout as NodeJS.ReadableStream })) {
    const port = /^port (\d+)$/.exec(line)?.[1];
    if (port === undefined) continue;
    at = `http://127.0.0.1:${port}`;
    return;
  }
  throw new Error(`${runtime} ended before it served the app`);
});

afterAll(() => {
  server?.close();
  program?.kill();
});

interface Seen {
  readonly open: number;
  readonly logins: number;
  readonly codes: readonly string[];
  readonly ended: number;
  readonly isWorking: boolean;
}

const see = async (caller: string): Promise<Seen> =>
  (await (await fetch(`${at}/seen?caller=${caller}`)).json()) as Seen;
const end = async (caller: string) =>
  void (await (await fetch(`${at}/end?caller=${caller}`)).text());

async function until(caller: string, isTrue: (seen: Seen) => boolean): Promise<void> {
  const since = performance.now();
  for (;;) {
    const seen = await see(caller);
    if (isTrue(seen)) return;
    if (performance.now() - since > 10_000)
      throw new Error(`It never came true: ${isTrue}, but ${JSON.stringify(seen)}`);
  }
}

async function readWhole(where: string) {
  const answer = await fetch(`${at}${where}`);
  return { headers: answer.headers, text: await answer.text() };
}

async function askTimes(times: number, where: string, init?: RequestInit) {
  const all: number[] = [];
  for (let asked = 0; asked < times; asked += 1) {
    const answer = await fetch(`${at}${where}`, init);
    await answer.arrayBuffer();
    all.push(answer.status);
  }
  return all;
}

it("counts requests, and tells when to come back", async () => {
  const first = await fetch(`${at}/?caller=rate`);
  expect([await first.text(), first.headers.get("x-ratelimit-remaining")]).toEqual(["hello", "2"]);
  expect(await askTimes(3, "/?caller=rate")).toEqual([200, 200, 429]);
  const refused = await fetch(`${at}/?caller=rate`);
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await refused.json()).toMatchObject({ limit: "perVisitor", reason: "OVER_LIMIT" });
});

it.each([5, 3_000_000])(
  "sends a text of %i letters as without a limit on slow work",
  async (size) => {
    const [limited, bare] = await Promise.all(
      [`/text?caller=text${size}&size=${size}`, `/bare-text?size=${size}`].map(async (where) => {
        const { headers, text } = await readWhole(where);
        return [headers.get("content-type"), headers.get("content-length"), text.length];
      }),
    );
    expect(limited).toEqual(bare);
    expect(limited?.[0]).toMatch(/^text\/plain/);
  },
);

it("counts wrong passwords, and no right ones", async () => {
  const send = (password: string) => ({ method: "POST", body: JSON.stringify({ password }) });
  const tries = ["right", "wrong", "right", "wrong", "right"];
  const all: number[] = [];
  for (const password of tries)
    all.push(...(await askTimes(1, "/login?caller=logins", send(password))));
  expect(all).toEqual([200, 401, 200, 401, 429]);
});

it.each(["/export", "/stream"])("lets one %s run at a time, until it is whole", async (where) => {
  const caller = `whole${where.slice(1)}`;
  const first = fetch(`${at}${where}?caller=${caller}`).then((answer) => answer.text());
  await until(caller, ({ isWorking }) => isWorking);
  expect(await askTimes(1, `${where}?caller=${caller}`)).toEqual([429]);
  await end(caller);
  expect(await first).toBe(where === "/stream" ? "ab" : "done");
  await until(caller, ({ open }) => open === 1);
});

it.each(["/export", "/stream"])("frees the place of %s when its caller leaves", async (where) => {
  const caller = `leaves${where.slice(1)}`;
  const leaving = new AbortController();
  const answer = fetch(`${at}${where}?caller=${caller}`, { signal: leaving.signal });
  answer.catch(() => undefined);
  await until(caller, ({ isWorking }) => isWorking);
  if (where === "/stream") await (await answer).body?.getReader().read();
  expect((await see(caller)).open).toBe(0);
  leaving.abort();
  await until(caller, ({ open }) => open === 1);
});

it("goes on without its caller where the route says so", async () => {
  const caller = "webhook";
  const leaving = new AbortController();
  const { signal } = leaving;
  fetch(`${at}/webhook?caller=${caller}`, { method: "POST", signal }).catch(() => undefined);
  await until(caller, ({ isWorking }) => isWorking);
  leaving.abort();
  // Long enough for the server to notice.
  const { ended } = await see(caller);
  await askTimes(20, "/seen");
  expect(await see(caller)).toMatchObject({ open: 0, ended });
  await end(caller);
  await until(caller, ({ open }) => open === 1);
});

it("lets a second one wait for the first", async () => {
  const where = "/line?caller=line";
  const both = [fetch(`${at}${where}`), fetch(`${at}${where}`)];
  await until("line", ({ isWorking }) => isWorking);
  await end("line");
  await Promise.race(both);
  let isDone = false;
  const all = Promise.all(both).then((answers) => {
    isDone = true;
    return answers.map(({ status }) => status);
  });
  while (!isDone) await end("line");
  expect(await all).toEqual([200, 200]);
});

it("knows the address of a caller, and warns about a proxy that the app doesn't look behind", async () => {
  const plain = await fetch(`${at}/by-address`);
  expect(await plain.text()).toBe("ip:127.0.0.1");
  expect((await see("nobody")).codes).toEqual([]);
  await fetch(`${at}/by-address`, { headers: { "x-forwarded-for": "203.0.113.7" } });
  expect((await see("nobody")).codes).toEqual(["PROXY_NOT_TRUSTED"]);
});

it("says that nobody sees a WebSocket end, and frees its place", async () => {
  const headers = {
    connection: "upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "bGltaXR3ZWxsLWxpbWl0dw==",
  };
  const sent = request(`${at}/chat?caller=chat`, { headers });
  sent.on("upgrade", (_answer, socket) => socket.destroy());
  sent.on("response", (answer) => answer.resume());
  sent.end();
  await until("chat", ({ codes, open }) => codes.includes("WORK_END_NOT_SEEN") && open === 1);
});
