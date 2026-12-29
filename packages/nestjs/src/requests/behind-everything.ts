import type { RequestField } from "@limitwell/http";
import {
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import type { Observable } from "rxjs";
import type { KnownRoute } from "../routes/known-routes.js";
import type { ListedMethod } from "../routes/list-methods.js";
import { followMethod } from "./follow-method.js";
import { findKey, type LimitedCall } from "./limited-call.js";
import type { MayRun } from "./on-nest.js";

/**
 * Stands between all guards and interceptors of a method and the method itself. Only there it is known who has signed in,
 * and when the method runs. NestJS has no such place for an app, so this goes to every method when the app starts.
 */
export class BehindEverything implements CanActivate, NestInterceptor {
  readonly #calls: RequestField<LimitedCall>;
  /** Several apps of one process may have the same methods. */
  readonly #guarded = new WeakSet<object>();
  readonly #followed = new WeakSet<object>();

  constructor(calls: RequestField<LimitedCall>) {
    this.#calls = calls;
  }

  /** An interceptor costs a request about as much as its limits do, so only a method that needs one gets it. */
  putAt({ prototype, name, method }: ListedMethod, { needsEnd }: KnownRoute): void {
    const descriptor = { value: method };
    if (!this.#guarded.has(method)) UseGuards(this)(prototype, name, descriptor);
    this.#guarded.add(method);
    if (!needsEnd || this.#followed.has(method)) return;
    UseInterceptors(this)(prototype, name, descriptor);
    this.#followed.add(method);
  }

  canActivate(context: ExecutionContext): MayRun {
    return this.#find(context)?.passGuards() ?? true;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const call = this.#find(context);
    return call === undefined ? next.handle() : followMethod(call, next);
  }

  #find(context: ExecutionContext): LimitedCall | undefined {
    const key = findKey(context);
    return key && this.#calls.get(key);
  }
}
