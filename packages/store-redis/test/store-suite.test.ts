import { storeSuite } from "limitwell/store-suite";
import { afterAll, beforeAll, describe, it } from "vitest";
import { mayNotSkip, openStoresOn } from "./open-stores.ts";
import { programs, type RedisServer, startServer } from "./servers.ts";
import { type Send, withoutShortScripts } from "./short-script.ts";

/** Both kinds of script have to give the same answers, also when each decides a part of them on the same counts. */
const scripts = [
  { title: "", change: (send: Send) => send },
  { title: ", with the large scripts alone", change: withoutShortScripts },
  {
    title: ", with the large scripts alone in every second process",
    change: (send: Send, position: number) =>
      position % 2 === 1 ? withoutShortScripts(send) : send,
  },
];
const places = programs.flatMap((program) =>
  scripts.map(({ title, change }) => ({ name: `${program.name}${title}`, program, change })),
);

describe.concurrent.each(places)("redis() on $name", ({ program, change }) => {
  let server: RedisServer;
  beforeAll(async () => {
    server = await startServer(program);
  });
  afterAll(() => server.close());

  for (const { name, run } of storeSuite)
    it(name, () =>
      run(
        openStoresOn(() => server, change),
        mayNotSkip,
      ),
    );
});
