import { nextLimiter } from "@limitwell/nextjs";
import { concurrency, defineLimits, memory } from "limitwell";
import { byAddress } from "../../../lib/limits.js";

const store = memory();
const finish = store.finish.bind(store);
const answers = Promise.withResolvers();
store.finish = async (...given) => {
  await answers.promise;
  return finish(...given);
};

const limiter = nextLimiter(defineLimits({ exports: concurrency(1) }, { store }));

export const GET = limiter({ exports: byAddress }, () => new Response("an export"));

/** Lets the store answer. */
export const POST = () => {
  answers.resolve();
  return new Response("it answers");
};
