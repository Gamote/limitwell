/** What is known about the work behind a stream. When neither is true, nothing works for it any more. */
export interface StreamEnd {
  /** It goes on, and its end will be seen. */
  readonly isToCome: boolean;
  /** It may go on, and nobody can see that, nor when it ends. */
  readonly isHidden: boolean;
}

/** The answer that a stream belongs to. */
export interface SentAnswer {
  /** The connection closed before all of it had been handed over. */
  readonly callerLeft: boolean;
  /** A handler was still at work when its caller left, and is through since. */
  readonly handlerOutlastedCaller: boolean;
}
