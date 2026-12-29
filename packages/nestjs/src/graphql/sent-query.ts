import type { IncomingMessage } from "node:http";
import { type NodeExchange, RequestField } from "@limitwell/http";
import type { ExecutionContext } from "@nestjs/common";
import type { HttpAdapterHost } from "@nestjs/core";
import { LimitError } from "limitwell";
import { findRaw, openExchange } from "../requests/nest-exchange.js";

/** What a field of GraphQL knows of the request that asks for it. */
export interface SentQuery {
  /** What the guards of the app get too. */
  readonly request: object;
  /** What Node has given for it. */
  readonly raw: IncomingMessage;
  /** Absent for a query over a WebSocket, whose request is that of the connection. */
  readonly answer: { readonly reply: object; readonly exchange: NodeExchange } | undefined;
  /** Of this field. */
  readonly info: object;
  /** The same object for all fields of one operation, and never for two. */
  readonly operation: object;
  /** The fields of a mutation run one after the other, so everything before this one is over. */
  readonly isNextInTurn: boolean;
}

/** What the driver of GraphQL puts into the context, and what an app often adds. */
interface GraphqlContext {
  /** Over a WebSocket this is what `graphql-ws` knows of the connection. */
  readonly req?: { readonly res?: object; readonly extra?: { readonly request?: IncomingMessage } };
  readonly request?: object;
  readonly res?: object;
  readonly reply?: { readonly request?: object };
}

interface FieldInfo {
  readonly variableValues: object;
  readonly operation?: { readonly operation?: string };
  readonly path?: { readonly prev?: object | undefined };
}

const allReplies = new RequestField<object>("limitwell.reply");

export function readQuery(context: ExecutionContext): SentQuery {
  const { req, res, ...more } = context.getArgByIndex<GraphqlContext | undefined>(2) ?? {};
  const request = req ?? more.request ?? more.reply?.request;
  if (request === undefined)
    throw new LimitError(
      "The context of GraphQL holds no request, so nobody can be counted. Add it: `context: ({ req }) => ({ req })`",
    );
  const reply = allReplies.get(request) ?? more.reply ?? res ?? req?.res;
  const info = context.getArgByIndex<FieldInfo>(3);
  return {
    request,
    raw: req?.extra?.request ?? findRaw(request),
    answer: reply && { reply, exchange: openExchange(request, reply) },
    info,
    operation: info.variableValues,
    isNextInTurn: info.operation?.operation === "mutation" && info.path?.prev === undefined,
  };
}

const linked = new WeakSet<object>();

/** A request of Fastify doesn't lead to its answer, and GraphQL gives only the request. */
export function linkReplies({ httpAdapter }: HttpAdapterHost): void {
  if (httpAdapter?.getType() !== "fastify") return;
  const app = httpAdapter.getInstance<Fastify>();
  if (linked.has(app)) return;
  linked.add(app);
  app.addHook("onRequest", (request, reply, done) => {
    allReplies.set(request, reply);
    done();
  });
}

interface Fastify {
  addHook(
    name: "onRequest",
    hook: (request: object, reply: object, done: () => void) => void,
  ): unknown;
}
