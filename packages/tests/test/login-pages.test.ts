import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { readExamples } from "../../../scripts/read-examples.ts";

type SignIn = (
  ip: string,
  email: string,
  password: string,
) => Promise<{ readonly ok: boolean; readonly value?: boolean }>;

const guides = path.resolve(import.meta.dirname, "../../../docs/guides");
const folder = mkdtempSync(path.join(tmpdir(), "limitwell-pages-"));
afterAll(() => rmSync(folder, { recursive: true }));

/** Copies the example with this function into the app, as a reader does, and loads it. */
async function load<T>(page: string, has: string): Promise<T> {
  const examples = readExamples(page, readFileSync(path.join(guides, page), "utf8"));
  const example = examples.find(({ code }) => code.includes(`function ${has}(`));
  if (example === undefined) throw new Error(`${page} has no example with ${has}()`);
  const file = path.join(folder, example.name ?? `${page}.ts`);
  writeFileSync(file, example.code);
  return import(file);
}

vi.stubEnv("BROWSER_SECRET", "a long random text");
writeFileSync(
  path.join(folder, "users.ts"),
  'export const isRightPassword = async (_: string, password: string) => password === "right";',
);
const login = await load<{ signIn: SignIn }>("protect-a-login.md", "signIn");
const { letBackIn } = await load<{ letBackIn: (ip: string, email: string) => Promise<boolean> }>(
  "let-someone-back-in.md",
  "letBackIn",
);
await load("recognize-a-browser.md", "knownBrowser");
const withBrowsers = await load<{ signIn: SignIn }>("recognize-a-browser.md", "signIn");

symlinkSync(
  path.resolve(import.meta.dirname, "../node_modules"),
  path.join(folder, "node_modules"),
);
writeFileSync(
  path.join(folder, "auth.ts"),
  `import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
export const auth = betterAuth({
  baseURL: "http://localhost",
  secret: "a long random text, at least 32 characters",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
  logger: { disabled: true },
  emailAndPassword: {
    enabled: true,
    password: { hash: async (password) => password, verify: async (d) => d.password === d.hash },
  },
});`,
);
const betterAuth = await load<{ handler: (request: Request) => Promise<Response> }>(
  "protect-sign-ins-with-better-auth.md",
  "handler",
);

/** An address in one of the 256 networks of a home with IPv6. */
const atHome = (network: number) => `2001:db8:1:${network}::1`;
const nextHome = "2001:db8:1:100::1";
const isIn = { ok: true, value: true };

/** Answers for each of six guesses whether the password was looked at. */
async function guessFromSixNetworks(signIn: SignIn, email: string): Promise<boolean[]> {
  const looked: boolean[] = [];
  for (let network = 1; network <= 6; network++)
    looked.push((await signIn(atHome(network), email, "a guess")).ok);
  return looked;
}

it.each([
  { page: "protect-a-login.md", signIn: login.signIn },
  { page: "recognize-a-browser.md", signIn: withBrowsers.signIn },
])("gives a home five guesses, and not each of its networks: $page", async ({ signIn }) => {
  const looked = await guessFromSixNetworks(signIn, "ada@example.com");
  expect(looked).toEqual([true, true, true, true, true, false]);
  expect(await signIn(nextHome, "ada@example.com", "right")).toMatchObject(isIn);
  expect(await signIn(atHome(7), "bob@example.com", "right")).toMatchObject(isIn);
});

it("lets somebody back in from another network of their home", async () => {
  await guessFromSixNetworks(login.signIn, "eve@example.com");
  expect((await login.signIn(atHome(7), "eve@example.com", "right")).ok).toBe(false);
  await letBackIn(atHome(8), "eve@example.com");
  expect(await login.signIn(atHome(7), "eve@example.com", "right")).toMatchObject(isIn);
});

it("counts each password that better-auth looks at, and lets no other form in", async () => {
  const send = async (way: string, body: string | URLSearchParams, ip = atHome(1)) => {
    const headers = { "X-Forwarded-For": ip, Origin: "http://localhost" };
    const type = typeof body === "string" ? { "Content-Type": "application/json" } : {};
    const request = new Request(`http://localhost/api/auth/${way}`, {
      method: "POST",
      headers: { ...headers, ...type },
      body,
    });
    return (await betterAuth.handler(request)).status;
  };
  const ada = { email: "ada@example.com", password: "the right one" };
  const right = JSON.stringify(ada);
  expect(await send("sign-up/email", JSON.stringify({ ...ada, name: "Ada" }))).toBe(200);

  const guess = { ...ada, password: "a guess" };
  expect(await send("sign-in/email", new URLSearchParams(guess))).toBe(400);
  const guesses: number[] = [];
  for (let network = 1; network <= 6; network++)
    guesses.push(await send("sign-in/email", JSON.stringify(guess), atHome(network)));
  expect(guesses).toEqual([401, 401, 401, 401, 401, 429]);
  expect(await send("sign-in/email", right)).toBe(429);
  expect(await send("sign-in/email", right, nextHome)).toBe(200);
});
