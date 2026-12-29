import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import {
  isStream,
  type NodeExchange,
  RequestField,
  StatusExchange,
  watchCalls,
} from "@limitwell/http";
import { StreamableFile } from "@nestjs/common";

const allExchanges = new RequestField<NestExchange>("limitwell.exchange");

/** Of Express and of Fastify. With all but the first, an app answers now and something is sent later. */
const ANSWERS = ["send", "sendFile", "render", "view", "hijack"];

class NestExchange extends StatusExchange {
  readonly #reply: object;
  /** What a method gave that NestJS sends piece by piece. */
  #sentInPieces: unknown;

  constructor(request: object, reply: object) {
    // NestJS has read the body before it asks any guard, but for files, which no limit waits for.
    super(findRaw(request) as IncomingMessage, findRaw(reply), false);
    this.#reply = reply;
  }

  override watchAnswers(): () => boolean {
    const hasAnswered = super.watchAnswers();
    const isToCome = watchCalls(this.#reply, ANSWERS);
    return () => isToCome() || hasAnswered();
  }

  override watchSent(payload: unknown): void {
    const sent = payload instanceof StreamableFile ? payload.getStream() : payload;
    if (sent !== payload || isInPieces(payload)) this.#sentInPieces = sent;
    super.watchSent(sent);
  }

  /** NestJS puts streams of its own between these and the answer, and leaves them open when the caller has left. */
  protected override watchPiped(stream: Readable): void {
    if (this.#sentInPieces === undefined || this.#sentInPieces === stream) super.watchPiped(stream);
  }
}

/** NestJS 12 sends what an async generator gives piece by piece, and GraphQL what a subscription tells. */
export function isInPieces(given: unknown): given is AsyncIterable<unknown> {
  if (typeof given !== "object" || given === null || isStream(given)) return false;
  return Symbol.asyncIterator in given && Object.isExtensible(given);
}

/** All limiters of an app look at the same exchange. */
export function openExchange(request: object, reply: object): NodeExchange {
  const known = allExchanges.get(request);
  if (known !== undefined) return known;
  const exchange = new NestExchange(request, reply);
  allExchanges.set(request, exchange);
  return exchange;
}

/** What Node has given to the platform. Fastify puts objects of its own around it. */
export function findRaw(ofPlatform: object): ServerResponse & IncomingMessage {
  const { raw = ofPlatform } = ofPlatform as { readonly raw?: object };
  return raw as ServerResponse & IncomingMessage;
}
