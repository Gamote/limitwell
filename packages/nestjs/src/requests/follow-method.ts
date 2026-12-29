import { type NodeExchange, wrapMethod } from "@limitwell/http";
import { type CallHandler, StreamableFile } from "@nestjs/common";
import { Observable, type Subscription } from "rxjs";
import type { LimitedCall } from "./limited-call.js";
import { isInPieces } from "./nest-exchange.js";
import { describeError } from "./on-nest.js";

/** Asks the last limits, runs the method, and tells its call when nothing of it goes on any more. */
export function followMethod(call: LimitedCall, next: CallHandler): Observable<unknown> {
  const mayRun = call.begin();
  if (mayRun === true) return run(call, next);
  return new Observable((subscriber) => {
    let running: Subscription | undefined;
    const goOn = async () => {
      try {
        await mayRun;
        // An interceptor of the app may have given up by now. Then the method never runs, and its call is over.
        if (subscriber.closed) call.run(Promise.resolve());
        else running = run(call, next).subscribe(subscriber);
      } catch (error) {
        subscriber.error(error);
      }
    };
    void goOn();
    return () => running?.unsubscribe();
  });
}

function run(call: LimitedCall, next: CallHandler): Observable<unknown> {
  return new Observable((subscriber) => {
    const { promise: ended, resolve, reject } = Promise.withResolvers<unknown>();
    // Perhaps nobody waits for it, since nothing is held.
    ended.catch(() => undefined);
    call.run(ended);
    let isOver = false;
    let given: unknown;
    const end = () => {
      isOver = true;
      if (isNeverSent(given, call.exchange)) call.exchange.workOut();
      if (isInPieces(given)) whenPiecesEnd(given, call.exchange, () => resolve(undefined));
      else resolve(given);
    };
    const running = next.handle().subscribe({
      next: (value) => {
        given = value;
        call.exchange.watchSent(value);
        subscriber.next(value);
      },
      error: (error) => {
        isOver = true;
        reject(error);
        subscriber.error(describeError(error, call.exchange));
      },
      complete: () => {
        isOver = true;
        if (given === undefined) call.giveNothing(end);
        else end();
        subscriber.complete();
      },
    });
    return () => {
      running.unsubscribe();
      if (isOver) return;
      const hasStopped = call.exchange.isOver && !call.route.givesPromise;
      // An interceptor may need no more than the first value.
      if (given !== undefined || hasStopped) end();
      else call.lose();
    };
  });
}

/** NestJS sends neither to a caller who has left, and tells nobody. What a `Response` with an error says stays unknown. */
function isNeverSent(given: unknown, { callerLeft }: NodeExchange): boolean {
  if (!callerLeft) return false;
  return given instanceof StreamableFile || (given instanceof Response && given.ok);
}

/** Nobody may ever ask for a piece, such as NestJS 11, and then nothing of it runs once its answer is out. */
function whenPiecesEnd(
  given: AsyncIterable<unknown>,
  exchange: NodeExchange,
  tell: () => void,
): void {
  let reading = 0;
  let wasRead = false;
  given[Symbol.asyncIterator] = wrapMethod(given[Symbol.asyncIterator], (iterate) => () => {
    wasRead = true;
    reading += 1;
    return watchPieces(Reflect.apply(iterate, given, []), () => {
      reading -= 1;
      if (reading === 0) tell();
    });
  });
  exchange.onChange(() => {
    if (!wasRead && exchange.isOver) tell();
  });
}

function watchPieces(
  pieces: AsyncIterator<unknown>,
  tell: () => void,
): AsyncIterableIterator<unknown> {
  let hasEnded = false;
  const end = () => {
    if (!hasEnded) tell();
    hasEnded = true;
  };
  const follow = async (step: Promise<IteratorResult<unknown>>) => {
    try {
      const piece = await step;
      if (piece.done) end();
      return piece;
    } catch (error) {
      end();
      throw error;
    }
  };
  return {
    next: (...all) => follow(pieces.next(...all)),
    return: (value) => {
      if (pieces.return !== undefined) return follow(pieces.return(value));
      end();
      return Promise.resolve({ done: true, value });
    },
    throw: (error) =>
      follow(pieces.throw === undefined ? Promise.reject(error) : pieces.throw(error)),
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}
