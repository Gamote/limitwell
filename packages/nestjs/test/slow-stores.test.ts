import { Controller, Get } from "@nestjs/common";
import { concurrency, rate } from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  Listening,
  me,
  minute,
  settle,
  slowStore,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

describeEachPlatform("limits in a database on $platform", (platform) => {
  it("are asked before the handler, and hear of the end of each request", async () => {
    const { limits, codes } = watchLimits(
      { perVisitor: rate(4, minute), exports: concurrency(1) },
      { store: slowStore() },
    );
    const { LimiterModule, Limit } = nestLimiter(limits, { headers: true });
    const work = new Work();
    @Controller()
    class AppController {
      @Get()
      @Limit({ exports: beforeHandler(byAddress) })
      run() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
      controllers: [AppController],
    });
    const left = async () => (await limits.inspect({ exports: me })).exports?.left;
    const first = app.begin("/");
    await until(() => work.begun === 1);
    expect((await app.ask("/")).status).toBe(429);
    work.end();
    expect((await first.answer).headers["x-ratelimit-remaining"]).toBe("3");
    await until(async () => (await left()) === 1);

    const second = app.begin("/");
    await until(() => work.begun === 2);
    await second.leave();
    await settle();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("start nothing for a caller who leaves while they are asked", async () => {
    const store = slowStore();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const { limits, codes } = watchLimits(
      { exports: concurrency(1) },
      {
        store: {
          ...store,
          check: async (...all) => {
            asked.resolve();
            await answer.promise;
            return store.check(...all);
          },
        },
      },
    );
    const { LimiterModule, Limit } = nestLimiter(limits);
    const work = new Work();
    @Controller()
    class AppController {
      @Get()
      @Limit({ exports: byAddress })
      run() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/");
    await asked.promise;
    await first.leave();
    await settle();
    answer.resolve();
    await until(async () => (await limits.inspect({ exports: me })).exports?.left === 1);
    await settle();
    expect(work.begun).toBe(0);
    expect(codes()).toEqual([]);
  });
});
