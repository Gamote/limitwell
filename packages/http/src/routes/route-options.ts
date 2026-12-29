import type { LimitMap, UnitsAt } from "limitwell";

type CostOf<L extends LimitMap> = { [Unit in UnitsAt<L, keyof L>]?: number };

export type CostOption<L extends LimitMap, Request> = [UnitsAt<L, keyof L>] extends [never]
  ? { cost?: never }
  : {
      /**
       * What a request to this route costs, for limits that count a unit. When it reads the body:
       * `beforeHandler((request) => ...)`. Default: 1 of each unit, and when this route names the limit itself, that is
       * reported. A rate is asked on arrival, so its cost stays counted when open work refuses the same request later:
       * with a large cost, put the rate in `beforeHandler` too.
       */
      cost?: CostOf<L> | ((request: Request) => CostOf<L>);
    };

declare const limit: unique symbol;

/**
 * Checks what `Calls`, such as `protect.route`, is given. It has to name a limit, or it would do nothing. That is a
 * mistake also when only one half of a condition names none: `protect.route(user ? { perUser } : {})`. The sentence
 * belongs to a property that no editor offers, or it would stand among the names of the limits.
 */
export type CheckRoute<L extends LimitMap, Who, Calls extends string> =
  true extends NamesNothing<Who>
    ? { readonly [limit]: `Name at least one limit, or leave ${Calls}() out` } & {
        readonly [Name in keyof L]?: unknown;
      }
    : {
        readonly [Name in keyof L | (keyof Who & string)]?: Name extends keyof L
          ? unknown
          : string extends Name
            ? unknown
            : `There is no limit called "${Name & string}"`;
      };

/** For each half of a condition. The compiler gives it the names of the other half too, as `undefined`. */
type NamesNothing<Who> = Who extends unknown
  ? [Exclude<Who[keyof Who], undefined>] extends [never]
    ? true
    : false
  : never;
