import type { FastifyInstance } from "fastify";

/** Whom an app believes about the address of a caller. All its scopes share this. */
interface Trust {
  readonly isEverybody: boolean;
}

const trust = Symbol("limitwell.trust");

interface WithTrust {
  [trust]?: Trust;
}

/** Fastify lets every inner scope inherit from its outer one. */
export function findTrust(app: FastifyInstance): Trust | undefined {
  return (app as WithTrust)[trust];
}

/**
 * Looks at `trustProxy` once, so that a request only finds what was seen here. Fastify leaves it out of `initialConfig`,
 * and keeps its options at the outermost scope under a symbol. Without that, nothing is known and nothing is said.
 */
export function lookAtTrust(app: FastifyInstance): void {
  for (let scope: object | null = app; scope !== null; scope = Object.getPrototypeOf(scope)) {
    const all = Object.getOwnPropertySymbols(scope);
    const options = all.find(({ description }) => description === "fastify.options");
    if (options === undefined) continue;
    const { trustProxy } = Object(Reflect.get(scope, options));
    (scope as WithTrust)[trust] = { isEverybody: trustProxy === true };
  }
}
