import type { LimiterOptions } from "@limitwell/http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { LimitMap, Refused } from "limitwell";

export type FastifyLimiterOptions<L extends LimitMap> = LimiterOptions<
  L,
  (request: FastifyRequest, reply: FastifyReply) => boolean,
  (
    refused: Refused<keyof L & string>,
    request: FastifyRequest,
    reply: FastifyReply,
  ) => void | Promise<void>
>;
