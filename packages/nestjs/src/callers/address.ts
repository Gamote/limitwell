import { type AddressSource, BODY_SENT_ON, type ProxySetting, wasReset } from "@limitwell/http";
import type { HttpServer } from "@nestjs/common";

/** What is read of a request, from whatever {@link HttpServer} it comes. */
interface WithAddress {
  readonly ip?: string | undefined;
  readonly ips?: readonly string[] | undefined;
  /** Not there for a query over a WebSocket, when the app says nothing of its request. */
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly raw?: WithSocket;
  readonly socket?: WithSocket["socket"];
  /** On Express, and on the platform of NestJS itself, where it is no function. */
  readonly app?: { get(setting: "trust proxy"): unknown };
  /** On Fastify. */
  readonly server?: object;
  /** What `graphql-ws` knows of a WebSocket. */
  readonly extra?: object;
}

interface WithSocket {
  readonly socket: {
    readonly destroyed: boolean;
    readonly remoteAddress?: string | undefined;
    readonly localAddress?: string | undefined;
  } | null;
}

const hopwalk = "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nestjs.md";

const ON_EXPRESS: ProxySetting = {
  name: "trust proxy",
  example: 'app.set("trust proxy", "10.0.0.5")',
  hopwalk,
};
const ON_FASTIFY: ProxySetting = {
  name: "trustProxy",
  example: 'new FastifyAdapter({ trustProxy: "10.0.0.5" })',
  hopwalk,
};
const ON_NODE: ProxySetting = {
  name: "trustProxy",
  example: 'new NodeAdapter({ trustProxy: "10.0.0.5" })',
  hopwalk,
};

/** Without a connection some platforms have none, and throw where they trust a proxy. An app may name one by itself. */
export function readAddress(request: object): string | undefined {
  try {
    return (request as WithAddress).ip;
  } catch {
    return undefined;
  }
}

export function readAddressSource(request: object): AddressSource {
  const { headers = {}, app, server, raw, socket = raw?.socket ?? null } = request as WithAddress;
  const isForwarded = headers["x-forwarded-for"] !== undefined;
  return {
    app: server ?? app ?? request,
    headers,
    text: String(readAddress(request)),
    trustsEverybody:
      server === undefined ? app?.get("trust proxy") === true : trustsEverybody(server),
    distrust: isForwarded && socket !== null ? readDistrust(request as WithAddress) : undefined,
    isClosed: socket !== null && (socket.destroyed || wasReset(socket)),
    whyDetached: socket === null ? readWhyDetached(request as WithAddress) : undefined,
    setting: findSetting(request as WithAddress),
  };
}

function readWhyDetached({ extra }: WithAddress): string {
  if (extra === undefined) return BODY_SENT_ON;
  return "a GraphQL query over a WebSocket has no `ip`, so all callers like this one count together. Name the user, or read the address of the connection, which behind a proxy is that of the proxy: `request.ip ?? request.extra?.request.socket.remoteAddress`";
}

function findSetting({ app, server }: WithAddress): ProxySetting {
  if (server !== undefined) return ON_FASTIFY;
  return typeof app === "function" ? ON_EXPRESS : ON_NODE;
}

/** All of them list the addresses that the proxies in front have named, and Fastify that of the connection too. */
function readDistrust(request: WithAddress): string | undefined {
  const { app, server, ips } = request;
  if (app === undefined && server === undefined) return undefined;
  const { name } = findSetting(request);
  const isOff = server === undefined ? app?.get("trust proxy") === false : ips === undefined;
  if (isOff) return `${name} is off`;
  if (ips !== undefined && ips.length > (server === undefined ? 0 : 1)) return undefined;
  return `${name} doesn't name the address that they come from, which is request.socket.remoteAddress`;
}

const allTrust = new WeakMap<object, boolean>();

/**
 * Fastify tells nobody what `trustProxy` is, and keeps its options under a symbol. Without that, nothing is known and
 * nothing is said.
 */
function trustsEverybody(server: object): boolean {
  const known = allTrust.get(server);
  if (known !== undefined) return known;
  let found = false;
  for (let scope: object | null = server; scope !== null; scope = Object.getPrototypeOf(scope)) {
    const all = Object.getOwnPropertySymbols(scope);
    const options = all.find(({ description }) => description === "fastify.options");
    if (options === undefined) continue;
    found = Object(Reflect.get(scope, options)).trustProxy === true;
    break;
  }
  allTrust.set(server, found);
  return found;
}
