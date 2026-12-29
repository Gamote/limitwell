import {
  addressKey,
  defineLimits,
  type LimitMap,
  type LimitsOptions,
  type Notice,
} from "limitwell";
import { NextRequest } from "next/server.js";
import { vi } from "vitest";

export const minute = { minutes: 1 } as const;
const ADDRESS = "203.0.113.7";
export const visitor = addressKey(ADDRESS);
export const byAddress = ({ headers }: { readonly headers: Headers }): string =>
  addressKey(headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "");

/** Limits whose notices a test can read. */
export function watchLimits<const L extends LimitMap>(all: L, options?: LimitsOptions) {
  const notices: Notice[] = [];
  const limits = defineLimits(all, { log: (notice) => void notices.push(notice), ...options });
  return { limits, notices, codes: () => notices.map(({ code }) => code) };
}

type Asking = Omit<NonNullable<ConstructorParameters<typeof NextRequest>[1]>, "headers"> & {
  readonly headers?: Readonly<Record<string, string>>;
};

/** What Next.js gives to a route, here without Next.js around it. */
export function makeRequest(path = "/", { headers = {}, ...more }: Asking = {}): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    ...more,
    headers: { "x-forwarded-for": ADDRESS, ...headers },
  });
}

type Route = (request: NextRequest, context: unknown) => Promise<Response | undefined>;

export async function askTimes(times: number, route: Route, asking?: Asking) {
  const statuses: (number | undefined)[] = [];
  for (let asked = 0; asked < times; asked += 1) {
    const answer = await route(makeRequest("/", asking), {});
    await answer?.text();
    statuses.push(answer?.status);
  }
  return statuses;
}

/** Work that goes on until the test ends it. */
export class Work {
  begun = 0;
  readonly #whenEnded: (() => void)[] = [];

  run = async (): Promise<void> => {
    this.begun += 1;
    await new Promise<void>((resolve) => this.#whenEnded.push(resolve));
  };

  end(): void {
    for (const end of this.#whenEnded.splice(0)) end();
  }
}

/** What promises have to say by now is said. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 50; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Time stands still until the test moves it. */
export function stopTime(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
}

export const ok = (): Response => new Response("ok");
