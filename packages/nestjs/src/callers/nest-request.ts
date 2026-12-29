import type { HttpServer } from "@nestjs/common";

/**
 * What a request of any {@link HttpServer} has, such as that of Express or Fastify. A query over a WebSocket has only what
 * the app gives it.
 */
export interface NestRequest {
  readonly ip?: string | undefined;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>> | undefined;
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly params?: unknown;
  readonly query?: unknown;
  readonly body?: unknown;
  /** Whoever has signed in, when a guard puts it here. Write its type at the parameter: `{ user?: { id: string } }`. */
  readonly user?: unknown;
  readonly session?: unknown;
  readonly cookies?: unknown;
  /** What an interceptor for uploads has read. */
  readonly file?: unknown;
  readonly files?: unknown;
}

/** A function of a request. An app may write its own type at the parameter, such as the `Request` of Express. */
export type OfRequest<Answer> = { of(request: NestRequest): Answer }["of"];
