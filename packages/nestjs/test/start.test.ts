import {
  Controller,
  Get,
  Injectable,
  type LoggerService,
  Module,
  type ModuleMetadata,
} from "@nestjs/common";
import { APP_FILTER, ExternalContextCreator, NestFactory } from "@nestjs/core";
import { defineLimits, failures, rate, type Store } from "limitwell";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeaderStyle, nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  Listening,
  makeModule,
  me,
  minute,
  type Platform,
  slowStore,
  stopTime,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

describeEachPlatform("an app on $platform", (platform: Platform) => {
  it("doesn't start when its limits are nowhere switched on", async () => {
    const { limits } = watchLimits({ perVisitor: rate(1, minute) });
    const { LimiterModule, Limit, SkipLimits } = nestLimiter(limits);
    for (const decorator of [Limit({ perVisitor: byAddress }), SkipLimits()]) {
      @Controller()
      class AppController {
        @Get()
        @decorator
        hello() {}
      }
      const start = (imports: ModuleMetadata["imports"] = []) =>
        Listening.start(platform, { imports, controllers: [AppController] });
      await expect(start()).rejects.toThrow("Add `LimiterModule.forRoot()` to the `imports`");
      await expect(start([LimiterModule])).rejects.toThrow("LimiterModule.forRoot({ ... })");
    }
  });

  it("doesn't start when they are switched on twice", async () => {
    const { limits } = watchLimits({ perVisitor: rate(1, minute) });
    const { LimiterModule } = nestLimiter(limits);
    @Module({ imports: [LimiterModule.forRoot({ perVisitor: byAddress })] })
    class BooksModule {}
    const start = Listening.start(platform, { imports: [BooksModule, LimiterModule.forRoot()] });
    await expect(start).rejects.toThrow("stands in two modules");
  });

  it("can start again, or beside another one in the same process", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(5, minute), one: rate(2, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Controller()
    class AppController {
      @Get()
      @Limit({ one: byAddress })
      hello() {
        return "hello";
      }
    }
    const all = { imports: [LimiterModule.forRoot()], controllers: [AppController] };
    const first = await Listening.start(platform, all);
    const second = await Listening.start(platform, {
      ...all,
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
    });
    expect((await first.ask("/")).status).toBe(200);
    await first.stop();
    expect(await second.askTimes(2, "/")).toEqual([200, 429]);
    expect((await limits.inspect({ perVisitor: me })).perVisitor?.left).toBe(4);
    expect(codes()).toEqual([]);
  });

  it("leaves out functions that NestJS wraps for the app, which answer nothing", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(0, minute) });
    const { LimiterModule } = nestLimiter(limits);
    @Injectable()
    class Jobs {
      run(what: unknown) {
        return `ran ${what}`;
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
      providers: [Jobs],
    });
    const jobs = app.app.get(Jobs);
    for (const given of ["a text", undefined]) {
      const wrapped = app.app.get(ExternalContextCreator).create(jobs, jobs.run, "run");
      expect(await wrapped(given, given)).toBe(`ran ${given}`);
    }
    expect(codes()).toEqual([]);
  });

  it("writes what the limits have to say into its log, with its own name", async () => {
    const said: unknown[][] = [];
    const logger: LoggerService = {
      log: () => undefined,
      error: () => undefined,
      warn: (...all: unknown[]) => void said.push(all),
    };
    const gone = new Error("no database");
    let isGone = false;
    const counts = slowStore();
    const store: Store = {
      ...counts,
      check: async (...all) => {
        if (isGone) throw gone;
        return counts.check(...all);
      },
    };
    const { LimiterModule } = nestLimiter(defineLimits({ perVisitor: rate(9, minute) }, { store }));
    @Controller()
    class AppController {
      @Get()
      hello() {
        return "hello";
      }
    }
    const app = await Listening.start(
      platform,
      {
        imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
        controllers: [AppController],
      },
      { logger },
    );
    stopTime();
    const proxied = { headers: { "x-forwarded-for": "203.0.113.7" } };
    await app.askTimes(3, "/", proxied);
    const once = expect.stringMatching(/10\.0\.0\.5.*(?<!since the last line\))$/);
    expect(said.splice(0)).toEqual([[once, "LimiterModule"]]);
    vi.advanceTimersByTime(3_600_001);
    await app.ask("/", proxied);
    const again = expect.stringMatching(/10\.0\.0\.5.* \(3 times since the last line\)$/);
    expect(said.splice(0)).toEqual([[again, "LimiterModule"]]);
    isGone = true;
    await app.ask("/");
    expect(said).toContainEqual([expect.stringContaining("STORE_DOWN"), gone, "LimiterModule"]);
  });
});

describe("limits of a NestJS app", () => {
  it("say where a mark limits nothing", async () => {
    const { limits, notices } = watchLimits({ perVisitor: rate(1, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const mark = Limit({ perVisitor: byAddress });
    @Injectable()
    class Jobs {
      @mark
      everyNight() {}
    }
    @Injectable()
    @mark
    class Mails {
      send() {}
    }
    @Controller()
    @mark
    class AppController {
      @Get()
      hello() {}
      notARoute() {}
    }
    const module = makeModule({
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
      providers: [Jobs, Mails, { provide: APP_FILTER, useValue: { catch: () => undefined } }],
    });
    const app = await NestFactory.create(module, { logger: false, abortOnError: false });
    await app.init();
    expect(notices.map(({ code, route }) => [code, route])).toEqual([
      ["NOT_USED", "Jobs.everyNight"],
      ["NOT_USED", "Mails"],
    ]);
    expect(notices[0]?.message).toContain("limits.run(");
    await app.close();
  });

  it("don't matter to a script that starts the same modules without a server", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(1, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Controller()
    class AppController {
      @Get()
      @Limit({ perVisitor: byAddress })
      hello() {
        return "hello";
      }
    }
    for (const imports of [[], [LimiterModule.forRoot()]]) {
      const module = makeModule({ imports, controllers: [AppController] });
      const context = await NestFactory.createApplicationContext(module, {
        logger: false,
        abortOnError: false,
      });
      expect(context.get(AppController).hello()).toBe("hello");
      await context.close();
    }
    expect(codes()).toEqual([]);
  });

  it("refuse a mistake when the file is read, in words of NestJS", () => {
    const { limits, notices } = watchLimits({
      perCaller: rate(1, minute),
      tokens: rate(9, minute, { counts: "tokens" }),
    });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const mark = Limit as unknown as (...all: unknown[]) => unknown;
    const forRoot = LimiterModule.forRoot as unknown as (...all: unknown[]) => unknown;
    expect(() => mark({})).toThrow("@Limit");
    expect(() => mark({ perCalle: byAddress })).toThrow("perCalle");
    expect(() => mark({ perCaller: "ada" })).toThrow("(request) => ");
    expect(() => mark({ perCaller: byAddress }, { costs: 1 })).toThrow('no option "costs"');
    expect(() => forRoot({ perCalle: byAddress })).toThrow("perCalle");
    expect(() => forRoot({ perCaller: "ada" })).toThrow("(request) => ");
    const attempts = watchLimits({ logins: failures(5, minute) }).limits;
    const build = nestLimiter as unknown as (...all: unknown[]) => unknown;
    expect(() => build(attempts)).toThrow(
      "failed: (request, response) => response.statusCode === 401",
    );
    expect(() => build({})).toThrow("nestLimiter(defineLimits(");
    const twins = watchLimits({ perUser: rate(1, minute), PERUSER: rate(1, minute) }).limits;
    expect(() => build(twins, { headers: HeaderStyle.DRAFT_12 })).toThrow("Rename one of them");
    expect(notices).toEqual([]);
  });

  it("say after ten minutes which of them nothing names", async () => {
    stopTime();
    const { limits, notices } = watchLimits({ used: rate(1, minute), never: rate(1, minute) });
    const { LimiterModule } = nestLimiter(limits);
    const module = makeModule({ imports: [LimiterModule.forRoot({ used: byAddress })] });
    const app = await NestFactory.create(module, { logger: false, abortOnError: false });
    await app.init();
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices).toMatchObject([{ code: "NOT_USED", limit: "never" }]);
    await app.close();
  });
});
