import type { IncomingMessage } from "node:http";
import { StatusExchange } from "./status-exchange.js";

const { ServerResponse } = process.getBuiltinModule("node:http");

/** Where its headers go: into the answer that is sent for all parts together. */
type SetHeader = (name: string, value?: string | number) => void;

/**
 * Stands in for the answer of one part of a request, where all parts share an answer. It is never sent: the status says
 * how the part went, and its end that nothing of the part runs any more.
 */
export class UnsentResponse extends ServerResponse {
  readonly #setHeader: SetHeader | undefined;

  constructor(request: IncomingMessage, setHeader?: SetHeader) {
    super(request);
    this.#setHeader = setHeader;
  }

  override setHeader(name: string, value: string | number): this {
    this.#setHeader?.(name, value);
    return this;
  }

  override removeHeader(name: string): void {
    this.#setHeader?.(name);
  }

  finish(status: number): void {
    if (this.writableEnded) return;
    this.statusCode = status;
    this.end();
    // Node says so only when the last byte has left.
    this.emit("close");
  }
}

/** A part of a request with such an answer. It may have come over a WebSocket, and has a status all the same. */
export class PartExchange extends StatusExchange {
  override get isUpgrade(): boolean {
    return false;
  }

  /** An exception filter may make a refusal of an error, and only the error is known here. */
  override get mayHideRefusal(): boolean {
    return true;
  }
}
