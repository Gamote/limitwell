import { addressKey, NoticeCode } from "limitwell";
import type { Adapter } from "limitwell/adapter";
import { readId } from "./same-caller.js";

/** What `addressKey` makes of everything that is no address. */
export const NO_ADDRESS = addressKey("");

/** Can this caller be an address, or nobody? Its name alone says so, without a look at the connection. */
export function mayBeAddress(who: unknown): boolean {
  const id = readId(who);
  if (typeof id !== "string") return id === undefined;
  return id.startsWith("ip:") || addressKey(id) !== NO_ADDRESS;
}

/** Is this caller the address, by however many bits of IPv6 the app counts? */
export function isAddress(who: unknown, address: string | undefined): boolean {
  const id = readId(who);
  const bits = Number(/^ip:.+\/(\d+)$/.exec(String(id))?.[1]);
  return id === addressKey(address, { ipv6Prefix: bits >= 1 && bits <= 128 ? bits : undefined });
}

/** What a framework says about the address that it has for a request. */
export interface AddressSource {
  /** One for each app, which is told only once that it trusts everybody. */
  readonly app: object;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The address as the framework has it, for a notice. */
  readonly text: string;
  /** Does the app take the address of a caller from anybody? */
  readonly trustsEverybody: boolean;
  /** Why the address isn't taken from the header `X-Forwarded-For`. Absent where it is. */
  readonly distrust?: string | undefined;
  /** The connection has closed, so the request may have no address any more. That says nothing about the settings. */
  readonly isClosed: boolean;
  /** Why the request has no connection, and what to do. Absent where it has one. */
  readonly whyDetached?: string | undefined;
  /** What to change when the address is wrong. */
  readonly setting: ProxySetting;
}

/** The words of a framework for its setting. */
export interface ProxySetting {
  /** Such as `trustProxy`. */
  readonly name: string;
  /** How an app names the address of its proxy. Absent where the framework always gives whoever is connected. */
  readonly example?: string;
  /** Where Hopwalk explains itself for this framework. */
  readonly hopwalk: string;
}

/** `undici` takes the connection off a request when it sends its body on. */
export const BODY_SENT_ON =
  "the request has no address any more, since its body was sent on to another server before, so all callers like this one count together. Let the limit stand above whatever sends it on";

const told = new WeakSet<object>();

/**
 * Some of the limits count by the address that the framework has, however the app has written that. Is it the visitor's?
 * With a wrong setting it isn't, and nobody would notice. Whoever finds the address in another way is never asked.
 */
export function watchAddress(adapter: Adapter, key: string, source: AddressSource): void {
  const { app, headers, text, trustsEverybody, distrust, isClosed, whyDetached } = source;
  const { name, example, hopwalk } = source.setting;
  if (trustsEverybody && !told.has(app)) {
    told.add(app);
    adapter.notice({
      code: NoticeCode.FRAMEWORK_TRUSTS_EVERY_PROXY,
      message: `${name} is true, so visitors can make up their address and get around your limits, unless your proxy replaces X-Forwarded-For. Name the address of your proxy: ${example}`,
    });
  }
  if (whyDetached !== undefined && key === NO_ADDRESS)
    adapter.notice({ code: NoticeCode.CALLER_MISSING, message: whyDetached });
  if (whyDetached !== undefined || isClosed) return;
  if (headers["x-forwarded-for"] !== undefined && distrust !== undefined)
    adapter.notice({
      code: NoticeCode.PROXY_NOT_TRUSTED,
      message: `requests carry X-Forwarded-For, but ${distrust}, so everybody behind the proxy counts as one caller. ${example === undefined ? `Count by the address in the header that your proxy adds, or let Hopwalk find it: ${hopwalk}` : `Name its address: ${example}. With true, callers could choose their own`}`,
    });
  else if (!trustsEverybody && comesFromElsewhere(headers["cf-connecting-ip"], key))
    adapter.notice({
      code: NoticeCode.PROXY_NOT_TRUSTED,
      message: `visitors come through Cloudflare, but the address that is counted isn't theirs, so many of them count as one caller. Hopwalk finds the right one: ${hopwalk}. If you don't use Cloudflare, somebody has made its header up, and you can ignore this`,
    });
  if (key === NO_ADDRESS)
    adapter.notice({
      code: NoticeCode.CALLER_MISSING,
      message: `the address "${text.slice(0, 60)}" can't be read, so all callers like this one count together. Look at what ${name} says`,
    });
}

/** Behind a proxy, an app may read the address by itself, from a header that isn't always what it takes it for. */
export function reportUnreadable(adapter: Adapter): void {
  adapter.notice({
    code: NoticeCode.CALLER_MISSING,
    message:
      "what your function gives to `addressKey` is no address, so all callers like this one count together. Look at the header that it comes from",
  });
}

/** Does Cloudflare name another visitor than the one that is counted? */
function comesFromElsewhere(named: string | readonly string[] | undefined, key: string): boolean {
  if (typeof named !== "string") return false;
  const visitor = addressKey(named);
  return visitor !== NO_ADDRESS && visitor !== key;
}
