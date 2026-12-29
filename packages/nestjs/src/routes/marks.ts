import type { Mark } from "@limitwell/http";
import { SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";

const MARKS = Symbol("limitwell.marks");

const reflector = new Reflector();

/** A mark, and the class at which it stands, or what holds the methods of that class. */
export interface PlacedMark extends Mark {
  readonly place: object;
}

/** Marks a method, or every method of a class. Several marks at one place add up, also those of several limiters. */
export function addMark(mark: Mark): ClassDecorator & MethodDecorator {
  return (target: object, name?: string | symbol, method?: PropertyDescriptor) => {
    // Not the method itself: a decorator between two marks may have put another one in its place.
    SetMetadata(MARKS, [...findMarks(method?.value ?? target), { ...mark, place: target }])(
      target,
      name as string,
      method as never,
    );
  };
}

/** Those of a method, or of the classes that a class extends and its own, in this order. */
export function findMarks(place: object): readonly PlacedMark[] {
  return readMetadata(MARKS, place) ?? [];
}

/** What NestJS makes of a method. */
export const Use = {
  /** It answers web requests. */
  ROUTE: "ROUTE",
  /** It is a query, a mutation or a subscription of GraphQL. */
  OPERATION: "OPERATION",
  /** It is a field of a type of GraphQL, for which NestJS asks guards only when the app says so. */
  FIELD: "FIELD",
} as const;
export type Use = (typeof Use)[keyof typeof Use];

const OPERATIONS: readonly unknown[] = ["Query", "Mutation", "Subscription"];

/** Absent for everything that brings no request, such as a timed job. */
export function findUse(method: object): Use | undefined {
  if (readMetadata("path", method) !== undefined && readMetadata("method", method) !== undefined)
    return Use.ROUTE;
  if (OPERATIONS.includes(readMetadata("graphql:resolver_type", method))) return Use.OPERATION;
  const isField = ["graphql:resolve_property", "graphql:resolve_reference"].some(
    (key) => readMetadata(key, method) === true,
  );
  return isField ? Use.FIELD : undefined;
}

/** Does it surely go on when NestJS stops listening to it? An Observable ends then, and a promise can't. */
export function givesPromise(method: object): boolean {
  // Server-sent events come from an Observable, also when a promise brings it.
  return method.constructor.name === "AsyncFunction" && readMetadata("__sse__", method) !== true;
}

function readMetadata<Value>(key: string | symbol, place: object): Value | undefined {
  return reflector.get<Value | undefined>(key, place as never);
}
