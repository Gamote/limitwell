interface Listener {
  readonly tell: () => void;
  next: Listener | undefined;
}

/** What an attempt does with its places while its body takes its time. */
export interface Places {
  giveBack(): void;
  /** Answers whether the request may go on. When not, it has its answer, or nobody waits for one. */
  takeAgain(): Promise<boolean>;
}

/** Gives places back while a body takes its time. */
export interface BodyWatch {
  /** The body is there. May the request go on? */
  end(): boolean | Promise<boolean>;
  /** From now on the places stay, however long the body takes. */
  stopWatching(): void;
}

/** How the handler of a route has ended. */
interface HandlerEnd {
  readonly hasThrown: boolean;
}

/** What an answer is made of, as far as it comes piece by piece. */
export interface AnswerInPieces {
  /** More of it comes, and its end will be seen. */
  readonly areToEnd: boolean;
  /** Something may still be at work for it, and nobody can see that. */
  readonly mayGoOn: boolean;
}

/**
 * A request and its answer: how far they are, and whether somebody still waits. All limiters of an app look at the same
 * one.
 *
 * What a server doesn't say, or what can't happen there, keeps the answer that stands here.
 */
export abstract class Exchange {
  /** One of the limiters has refused the request, so nothing was tried. */
  wasRefused = false;
  /** The route is for attempts, such as a sign-in, and counts who fails. */
  isForAttempts = false;
  /** The route runs also when its caller has left. */
  runsWhenCallerLeft = false;
  /** Does the framework read a body of this request before the handler runs? */
  abstract readonly readsBody: boolean;
  /** Not a list. V8 may keep a list past its request, and with it everything that the list leads to. */
  #firstListener: Listener | undefined;
  #lastListener: Listener | undefined;
  #isAbandoned = false;

  abstract get streams(): AnswerInPieces;

  abstract get status(): number;

  /** The connection closed before the answer had been handed over to it. */
  abstract get callerLeft(): boolean;

  /** The answer was handed over to the connection, or nobody is there any more to take it. */
  abstract get isOver(): boolean;

  /** The app has answered. Hooks behind the answer may still change it. */
  abstract get isAnswered(): boolean;

  /** The status of the answer stands. Its body may still be on its way. */
  abstract get isWorkedOut(): boolean;

  /** The app ended with an error after the caller had left, perhaps because its signal said so. */
  abstract get wasStopped(): boolean;

  /** Such as a WebSocket. Its answer is the connection, and whoever has that was let in. */
  get isUpgrade(): boolean {
    return false;
  }

  /** The framework has nothing to do with the answer any more: the app writes it by itself, or it is written already. */
  get isTakenOver(): boolean {
    return false;
  }

  /** Nobody waited for an answer any more, so no later hook and no handler runs. */
  get isAbandoned(): boolean {
    return this.#isAbandoned;
  }

  /** Does a status of 500 stand for any error, also for one of which the app makes a refusal later? */
  get mayHideRefusal(): boolean {
    return false;
  }

  /** The caller left, and no answer ever came. Does an attempt count as failed then? */
  get isSilenceFailure(): boolean {
    return true;
  }

  /** The framework itself found something wrong with the request, such as broken JSON or a body that doesn't fit its schema. */
  get isRefusedByFramework(): boolean {
    return false;
  }

  /** The framework has answered because the app took too long. A hook or a parser may still be at work. */
  get hasTimedOut(): boolean {
    return false;
  }

  /** The framework waits for the handler no longer. It may go on, and nobody will see it end. */
  get isHandlerLost(): boolean {
    return false;
  }

  /** Code of the app waits until the answer is out, and nobody will ever tell it. */
  get isAwaitedInVain(): boolean {
    return false;
  }

  /** The code that waited went on although nobody has answered yet. The answer is still to come. */
  get isStillToBeAnswered(): boolean {
    return false;
  }

  /** All of the body was read. */
  get isBodyRead(): boolean {
    return true;
  }

  /** Nothing more of the request can be read. */
  get isRequestGone(): boolean {
    return false;
  }

  /**
   * What nobody has read of the body goes with the caller, and who still wants to read it waits for ever. That is so for
   * all of `body` when it comes from the connection itself.
   */
  hasLostBody(_body?: object): boolean {
    return false;
  }

  /** A limiter holds something for the request from now on. */
  startHolding(): void {}

  /** `givenBack` ends when the store knows of it too. */
  stopHolding(_givenBack: readonly Promise<unknown>[]): void {}

  /**
   * The app may look whether the caller has left, until all of its answer is out. Answers whether the request may be over
   * before that.
   */
  showSignal(): boolean {
    return false;
  }

  /** Absent where no limit waits for a body. */
  watchBody(_places: Places): BodyWatch | undefined {
    return undefined;
  }

  /** To be called before anybody answers, by whoever judges the answer later. */
  keepSentStatus(): void {}

  /** Asks with the status of the app's answer, and not with one that was set afterwards, for nobody. */
  judge(ask: () => boolean): boolean {
    return ask();
  }

  /** The handler has ended, or has nothing left to do but to wait for the reply. */
  endHandler(_end?: HandlerEnd): void {}

  /** A server may leave the connection of a WebSocket that never opened to the app, and it would stay open for ever. */
  closeRefusedUpgrade(): void {}

  /** Answers with a function that says whether bytes of the request or of its answer have moved since its last call. */
  abstract watchTraffic(): () => boolean;

  /** Answers with a function that says whether the app has answered since now. */
  abstract watchAnswers(): () => boolean;

  /** Calls from now on whenever something of this has changed, also when the caller leaves. */
  onChange(listener: () => void): void {
    this.listen();
    const added: Listener = { tell: listener, next: undefined };
    if (this.#lastListener === undefined) this.#firstListener = added;
    else this.#lastListener.next = added;
    this.#lastListener = added;
  }

  /** The request goes no further, since nobody waits for its answer. */
  abandon(): void {
    this.#isAbandoned = true;
    this.tell();
  }

  /** Somebody wants to know from now on when the caller leaves. */
  protected abstract listen(): void;

  protected tell(): void {
    for (let one = this.#firstListener; one !== undefined; one = one.next) one.tell();
  }
}
