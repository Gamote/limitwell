import type { LimiterOptions } from "@limitwell/http";
import type { Request, Response } from "express";
import type { LimitMap, Refused } from "limitwell";

export type ExpressOptions<L extends LimitMap> = LimiterOptions<
  L,
  (req: Request, res: Response) => boolean,
  (refused: Refused<keyof L & string>, req: Request, res: Response) => void | Promise<void>
>;
