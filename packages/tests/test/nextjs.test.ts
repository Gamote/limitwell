import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, it } from "vitest";

/** Built packages run in an app that is built too. Their source runs in development, with the other bundler. */
const isBuilt = process.env["PACKAGE_ENTRY"] === "dist/index.js";
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const app = path.join(import.meta.dirname, "next-app");
const { NODE_ENV: _ofVitest, ...rest } = process.env;
const env = { ...rest, NEXT_TELEMETRY_DISABLED: "1" } as NodeJS.ProcessEnv;

let at = "";
let program: ChildProcess | undefined;
let log = "";

beforeAll(async () => {
  if (isBuilt) execFileSync(process.execPath, [next, "build", app], { env, stdio: "pipe" });
  const args = isBuilt ? ["start", app] : ["dev", app, "--webpack"];
  program = spawn(process.execPath, [next, ...args, "-p", "0"], { env });
  program.stderr?.on("data", (piece) => {
    log += piece;
  });
  for await (const line of createInterface({ input: program.stdout as NodeJS.ReadableStream })) {
    const port = /localhost:(\d+)/.exec(line)?.[1];
    if (port === undefined) continue;
    at = `http://127.0.0.1:${port}`;
    return;
  }
  throw new Error(`Next.js ended before it served the app: ${log}`);
});

afterAll(() => {
  program?.kill();
});

interface Asking extends Omit<RequestInit, "headers"> {
  readonly headers?: Readonly<Record<string, string>>;
}

/** Each test has visitors of its own. */
const ask = (where: string, visitor: string, { headers, ...more }: Asking = {}) =>
  fetch(`${at}${where}`, {
    redirect: "manual",
    ...more,
    headers: { "x-forwarded-for": visitor, ...headers },
  });

async function askTimes(times: number, where: string, visitor: string, asking?: Asking) {
  const statuses: number[] = [];
  for (let asked = 0; asked < times; asked += 1) {
    const answer = await ask(where, visitor, asking);
    await answer.arrayBuffer();
    statuses.push(answer.status);
  }
  return statuses;
}

it("limits a route, which still knows its parameters", async () => {
  const first = await ask("/api/things/7", "192.0.2.1");
  expect(await first.json()).toEqual({ id: "7", left: 2 });
  expect(first.headers.get("x-ratelimit-remaining")).toBe("2");
  expect(await askTimes(3, "/api/things/8", "192.0.2.1")).toEqual([200, 200, 429]);
});

it("counts a user whom a route finds with `await`, and sends everybody else to the sign-in", async () => {
  const signedIn = { headers: { cookie: "user=ada" } };
  expect(await askTimes(3, "/api/mine", "192.0.2.2", signedIn)).toEqual([200, 200, 429]);
  const nobody = await ask("/api/mine", "192.0.2.2");
  expect([nobody.status, nobody.headers.get("location")]).toEqual([307, "/login"]);
});

it("counts also where a route reads nothing of its request", async () => {
  expect(await askTimes(3, "/api/everybody", "192.0.2.3")).toEqual([200, 200, 429]);
});

it("refuses to run where Next.js would answer once for everybody, and says why", async () => {
  expect(await askTimes(1, "/api/ahead/1", "192.0.2.4")).toEqual([500]);
  await expect.poll(() => log).toContain('`dynamic = "force-static"` lets Next.js answer it once');
});

it("limits what stands behind `proxy.ts`, and lets the rest of the page through", async () => {
  const page = await ask("/things/7", "192.0.2.5");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("thing 7");
  expect(await askTimes(3, "/things/7", "192.0.2.5")).toEqual([200, 200, 429]);
});

it("refuses a server action in `proxy.ts` with a sentence that the page can show", async () => {
  await askTimes(3, "/login", "192.0.2.6");
  const action = { method: "POST", body: "[]", headers: { "next-action": "7f" } };
  const refused = await ask("/login", "192.0.2.6", action);
  expect([refused.status, refused.headers.get("content-type")]).toEqual([429, "text/plain"]);
  expect(await refused.text()).toMatch(/^Too many requests\. Try again in \d+ seconds$/);
});

it("sends a redirect as without a limit, with its cookie", async () => {
  const { status, headers } = await ask("/api/moved", "192.0.2.7");
  expect([status, headers.get("location")]).toEqual([307, "/api/things?page=1;2"]);
  expect(headers.get("set-cookie")).toContain("seen=yes");
});

it("counts sign-ins that `unauthorized()` refuses", async () => {
  const statuses: number[] = [];
  for (const password of ["wrong", "right", "wrong", "right"]) {
    const asking = { method: "POST", body: JSON.stringify({ password }) };
    statuses.push(...(await askTimes(1, "/api/sign-in", "192.0.2.8", asking)));
  }
  expect(statuses).toEqual([401, 200, 401, 429]);
});

it("holds the place of a stream until its caller leaves", async () => {
  const leaving = new AbortController();
  const open = await ask("/api/export", "192.0.2.9", { signal: leaving.signal });
  await open.body?.getReader().read();
  expect(await askTimes(1, "/api/export?is=short", "192.0.2.9")).toEqual([429]);
  leaving.abort();
  await expect.poll(() => askTimes(1, "/api/export?is=short", "192.0.2.9")).toEqual([200]);
});

const readAwake = async () => Number(await (await ask("/api/awake", "192.0.2.10")).text());

it("keeps the host awake until the store has the place back", async () => {
  await expect.poll(readAwake).toBe(0);
  expect(await askTimes(1, "/api/slow-store", "192.0.2.11")).toEqual([200]);
  // What Next.js waits for by itself ends with the request.
  await expect.poll(readAwake).toBe(1);
  await ask("/api/slow-store", "192.0.2.11", { method: "POST" });
  await expect.poll(readAwake).toBe(0);
});

it("keeps the host awake while work that goes on without its caller has a place", async () => {
  await expect.poll(readAwake).toBe(0);
  const leaving = new AbortController();
  const open = await ask("/api/export?is=deaf", "192.0.2.10", { signal: leaving.signal });
  await open.body?.getReader().read();
  leaving.abort();
  await expect.poll(readAwake).toBe(1);
  expect(await askTimes(1, "/api/export", "192.0.2.10")).toEqual([429]);
});
