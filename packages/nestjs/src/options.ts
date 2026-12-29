import type { LimiterOptions } from "@limitwell/http";
import type { HttpException } from "@nestjs/common";
import type { LimitMap, Refused } from "limitwell";
import type { NestRequest } from "./callers/nest-request.js";

/** An app may write its own types at the parameters, such as `Request` and `Response` of Express. */
type Failed = {
  of(request: NestRequest, response: { readonly statusCode: number }): boolean;
}["of"];

/** It throws, such as an {@link HttpException}, or answers with the response. */
type Refuse<Name extends string> = {
  of(refused: Refused<Name>, request: NestRequest, response: object): unknown;
}["of"];

export type NestLimiterOptions<L extends LimitMap> = LimiterOptions<
  L,
  Failed,
  Refuse<keyof L & string>
>;
