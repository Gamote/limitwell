import type { LimiterOptions } from "@limitwell/http";
import type { Request, Response } from "express";
import type { LimitMap, Refused } from "limitwell";

export type ExpressLimiterOptions<L extends LimitMap> = LimiterOptions<
  L,
  (req: Request, res: Response) => boolean,
  // `res.send()` and its like give something back, which many write in one line.
  (refused: Refused<keyof L & string>, req: Request, res: Response) => unknown
>;
