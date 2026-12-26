import type { ServerResponse } from "node:http";
import { HeldBackBody, isWaitedFor } from "./held-back-body.js";
import type { NodeRequest } from "./request.js";

/** What an attempt does with its places while its body takes its time. */
export interface Places {
  giveBack(): void;
  /** Answers whether the request may go on. When not, it has its answer, or nobody waits for one. */
  takeAgain(): Promise<boolean>;
}

/** While an attempt waits longer for its body, nobody can judge it, and its place would keep others out. */
const BODY_MAY_TAKE_MS = 1000;

/**
 * Gives the places of an attempt back while its body takes its time, or a few slow senders would keep out everybody who
 * shares their address. Whoever reads the body gets nothing more of it until the attempt has its places again, since a
 * parser or a hook may judge it by what it reads. Without that, an attacker begins a few slow bodies each second and lets
 * all of them end together, and every password in them is checked, however small the limit.
 */
export class SlowBody {
  readonly #request: NodeRequest;
  readonly #response: ServerResponse;
  readonly #bodyLimit: number;
  readonly #places: Places;
  #timer: NodeJS.Timeout | undefined;
  #heldBack: HeldBackBody | undefined;
  /** The places are asked for, or were refused. */
  #goingOn: Promise<boolean> | undefined;
  #isWatched = true;

  constructor(request: NodeRequest, response: ServerResponse, bodyLimit: number, places: Places) {
    this.#request = request;
    this.#response = response;
    this.#bodyLimit = bodyLimit;
    this.#places = places;
    this.#watch();
  }

  /** Its reader is through with it. May the request go on? */
  end(): boolean | Promise<boolean> {
    this.stopWatching();
    return this.#isHeldBack ? this.#goOn() : true;
  }

  /** From now on the places stay, however long the body takes. */
  stopWatching(): void {
    this.#isWatched = false;
    clearTimeout(this.#timer);
  }

  get #isHeldBack(): boolean {
    return this.#heldBack?.isClosed === true;
  }

  #watch(): void {
    this.#timer = setTimeout(() => {
      if (!isWaitedFor(this.#request)) {
        this.#watch();
        return;
      }
      this.#places.giveBack();
      this.#goingOn = undefined;
      this.#heldBack = new HeldBackBody(this.#request, this.#bodyLimit, () => void this.#goOn());
    }, BODY_MAY_TAKE_MS);
  }

  #goOn(): Promise<boolean> {
    this.#goingOn ??= this.#takeAgain();
    return this.#goingOn;
  }

  async #takeAgain(): Promise<boolean> {
    const mayGoOn = await this.#places.takeAgain();
    if (mayGoOn) {
      this.#heldBack?.handOn();
      if (this.#isWatched) this.#watch();
    } else this.#drop();
    return mayGoOn;
  }

  #drop(): void {
    this.#heldBack?.drop();
    // Whoever reads the body may hold a file open, and waits for an end that never comes.
    this.#response.once("close", () => this.#request.emit("close"));
  }
}
