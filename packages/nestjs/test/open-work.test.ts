import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import {
  type CallHandler,
  Controller,
  type ExecutionContext,
  Get,
  HttpException,
  type NestInterceptor,
  Param,
  Post,
  Req,
  Res,
  Sse,
  StreamableFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { concurrency } from "limitwell";
import { from, fromEvent, Observable, of, retry, takeUntil, tap, timeout } from "rxjs";
import { afterEach, expect, it, vi } from "vitest";
import { nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  isNest11,
  Listening,
  me,
  settle,
  stopTime,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

interface AnyReply {
  readonly raw?: AnyReply;
  hijack?(): void;
  send(body: string): unknown;
  writeHead(status: number): unknown;
  write(piece: string): unknown;
  end(piece?: string): unknown;
}

describeEachPlatform("open work on $platform", (platform) => {
  function limitOpen(size = 1) {
    const watched = watchLimits({ open: concurrency(size) });
    const left = async () => (await watched.limits.inspect({ open: me })).open?.left;
    return { ...watched, left, limiter: nestLimiter(watched.limits) };
  }

  /** Each does its work, and answers in its own way. `stopped` is called when NestJS stops it. */
  const WAYS: Readonly<Record<string, (work: Work, reply: AnyReply) => unknown>> = {
    "with a promise": (work) => work.run(),
    "with an Observable": (work) => from(work.run()),
    "with a promise of an Observable": async (work) => {
      await work.run();
      return of("done");
    },
    "with a file": (work) => new StreamableFile(Readable.from(pieces(work))),
    "with a stream that ends later": (work) => {
      const stream = new PassThrough();
      stream.write("a");
      void work.run().then(() => stream.end("b"));
      return new StreamableFile(stream);
    },
    "by itself": async (work, reply) => {
      await work.run();
      reply.send("done");
    },
    "with a file that is there late": async (work) => {
      await work.run();
      return new StreamableFile(Buffer.from("done"));
    },
    ...(isNest11
      ? {}
      : {
          "with a Response": async (work) => {
            await work.run();
            return new Response("done");
          },
        }),
    "by itself, from a callback": (work, reply) => {
      void work.run().then(() => reply.send("done"));
    },
    "by itself, from a promise that nobody waits for": async (work, reply) => {
      void work.run().then(() => reply.send("done"));
    },
    "by itself, over the response of Node": async (work, reply) => {
      reply.hijack?.();
      const raw = reply.raw ?? reply;
      raw.writeHead(200);
      raw.write("a");
      await work.run();
      raw.end("b");
    },
  };

  async function* pieces(work: Work) {
    yield "a";
    await work.run();
    yield "b";
  }

  function makeController(
    { Limit }: ReturnType<typeof limitOpen>["limiter"],
    work: Work,
    way: string,
  ) {
    const answer = WAYS[way] as (typeof WAYS)[string];
    const answersItself = way.startsWith("by itself");
    @Controller()
    class AppController {
      run(reply: AnyReply) {
        return answer(work, reply);
      }
    }
    const { prototype } = AppController;
    const method = Object.getOwnPropertyDescriptor(prototype, "run") as PropertyDescriptor;
    if (answersItself) Res()(prototype, "run", 0);
    Get("/")(prototype, "run", method);
    Limit({ open: byAddress })(prototype, "run", method);
    return AppController;
  }

  it.each(Object.keys(WAYS))("has its place until the answer is out, %s", async (way) => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [makeController(limiter, work, way)],
    });
    const first = app.begin("/");
    await until(() => work.begun === 1);
    await settle();
    expect(await left()).toBe(0);
    expect((await app.ask("/")).status).toBe(429);
    work.end();
    expect((await first.answer).status).toBe(200);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  // NestJS unsubscribes from an Observable, and nobody can see whether its work stops then.
  const SEEN = Object.keys(WAYS).filter(
    (way) => way !== "with an Observable" && way !== "with a stream that ends later",
  );

  it.each(SEEN)("has its place until its work ends when the caller left, %s", async (way) => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [makeController(limiter, work, way)],
    });
    const first = app.begin("/");
    await until(() => work.begun === 1);
    first.leave();
    await settle();
    expect(await left()).toBe(0);
    work.end();
    await until(async () => (await left()) === 1);
    expect(work.ended).toBe(1);
    expect(codes()).toEqual([]);
  });

  it("gives back its place when NestJS unsubscribes from its Observable", async () => {
    const { limiter, left, codes } = limitOpen();
    let stopped = 0;
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      run() {
        return new Observable(() => () => {
          stopped += 1;
        });
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/");
    await until(async () => (await left()) === 0);
    await settle();
    first.leave();
    await until(async () => (await left()) === 1);
    expect(stopped).toBe(1);
    expect(codes()).toEqual([]);
  });

  it("keeps its place when an interceptor stops waiting for a promise once the caller has left", async () => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    let hasLeft = false;
    const stopWaiting: NestInterceptor = {
      intercept: (context, next) => {
        const reply = context.switchToHttp().getResponse();
        const leaves = fromEvent(reply.raw ?? reply, "close").pipe(
          tap(() => {
            hasLeft = true;
          }),
        );
        return next.handle().pipe(takeUntil(leaves));
      },
    };
    @Controller()
    class AppController {
      @Get()
      @UseInterceptors(stopWaiting)
      @limiter.Limit({ open: byAddress })
      async run() {
        return await work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    stopTime();
    const first = app.begin("/");
    await until(() => work.begun === 1);
    first.leave();
    await until(() => hasLeft);
    await settle();
    expect(await left()).toBe(0);
    vi.advanceTimersByTime(30_000);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual(["WORK_END_NOT_SEEN"]);
  });

  it("of an async generator ends with it, also where NestJS doesn't read it", async () => {
    const { limiter, left, codes } = limitOpen();
    const work = new Work();
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      run() {
        return pieces(work);
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const begin = async (begun: number) => {
      const asked = app.begin("/");
      await (isNest11 ? asked.answer : until(() => work.begun === begun));
      return asked;
    };
    const whileItRuns = isNest11 ? 1 : 0;
    const first = await begin(1);
    await until(async () => (await left()) === whileItRuns);
    work.end();
    expect((await first.answer).body).toBe(isNest11 ? "{}" : "ab");
    await until(async () => (await left()) === 1);

    const second = await begin(2);
    second.leave();
    await settle();
    expect(await left()).toBe(whileItRuns);
    work.end();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("of server-sent events ends with their source", async () => {
    const { limiter, left, codes } = limitOpen();
    let stopped = 0;
    const work = new Work();
    @Controller()
    class AppController {
      @Sse()
      @limiter.Limit({ open: byAddress })
      run() {
        return new Observable<{ data: string }>((subscriber) => {
          subscriber.next({ data: "a" });
          void work.run().then(() => subscriber.complete());
          return () => {
            stopped += 1;
          };
        });
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/");
    await first.response;
    await until(() => work.begun === 1);
    expect(await left()).toBe(0);
    work.end();
    expect((await first.answer).body).toContain("data: a");
    await until(async () => (await left()) === 1);

    const second = app.begin("/");
    await second.response;
    await until(() => work.begun === 2);
    expect(await left()).toBe(0);
    second.leave();
    await until(async () => (await left()) === 1);
    expect(stopped).toBe(2);
    expect(codes()).toEqual([]);
  });

  it("is told by its signal when the caller leaves", async () => {
    const { limiter, left, codes } = limitOpen();
    const stopped: unknown[] = [];
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      async run(@Req() request: object) {
        const signal = limiter.held(request)?.signal;
        await new Promise((resolve) => signal?.addEventListener("abort", resolve));
        stopped.push(signal?.reason);
        throw signal?.reason;
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/");
    await until(async () => (await left()) === 0);
    await settle();
    first.leave();
    await until(async () => (await left()) === 1);
    expect(stopped).toHaveLength(1);
    expect(codes()).toEqual([]);
  });

  it("leaves no error in the log when its signal has stopped it, and any other error stands there", async () => {
    const ways: Readonly<Record<string, (signal: AbortSignal) => Promise<unknown>>> = {
      timer: (signal) => setTimeout(60_000, undefined, { signal }),
      reason: async (signal) => {
        await once(signal, "abort");
        throw signal.reason;
      },
      broken: async (signal) => {
        await once(signal, "abort");
        throw new Error("The database is gone");
      },
    };
    const { limiter, left, codes } = limitOpen();
    @Controller()
    class AppController {
      @Get(":way")
      @limiter.Limit({ open: byAddress })
      run(@Req() request: object, @Param("way") way: string) {
        const signal = limiter.held(request)?.signal;
        return signal && ways[way]?.(signal);
      }
    }
    const errors: unknown[] = [];
    const silent = () => undefined;
    const app = await Listening.start(
      platform,
      { imports: [limiter.LimiterModule.forRoot()], controllers: [AppController] },
      { logger: { log: silent, warn: silent, error: (error) => errors.push(error) } },
    );
    for (const way of Object.keys(ways)) {
      const request = app.begin(`/${way}`);
      await until(async () => (await left()) === 0);
      await settle();
      request.leave();
      await until(async () => (await left()) === 1);
      await settle();
    }
    expect(errors.map((error) => (error as Error).message)).toEqual(["The database is gone"]);
    expect(codes()).toEqual([]);
  });

  it.each<{ what: string; fail: () => unknown; status: number }>([
    {
      what: "an exception",
      fail: () => {
        throw new HttpException("teapot", 418);
      },
      status: 418,
    },
    { what: "any error", fail: () => Promise.reject(new Error("broken")), status: 500 },
  ])("ends with $what", async ({ fail, status }) => {
    const { limiter, left, codes } = limitOpen();
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      run() {
        return fail();
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect(await app.askTimes(3, "/")).toEqual([status, status, status]);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("ends when a guard behind the limits refuses the request", async () => {
    const { limiter, left, codes } = limitOpen();
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      @UseGuards({ canActivate: () => false })
      run() {
        return "never";
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect(await app.askTimes(3, "/")).toEqual([403, 403, 403]);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("doesn't begin when the caller left before", async () => {
    const { limiter, left, codes } = limitOpen();
    const guard = new Work();
    let ran = 0;
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      @UseGuards({ canActivate: () => guard.run().then(() => true) })
      run() {
        ran += 1;
      }
      @Post("webhook")
      @limiter.Limit({ open: byAddress }, { runWhenCallerLeft: true })
      @UseGuards({ canActivate: () => guard.run().then(() => true) })
      webhook() {
        ran += 10;
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/");
    await until(() => guard.begun === 1);
    first.leave();
    await settle();
    guard.end();
    await until(async () => (await left()) === 1);
    await settle();
    expect(ran).toBe(0);

    const second = app.begin("/webhook", { method: "POST" });
    await until(() => guard.begun === 2);
    second.leave();
    await settle();
    guard.end();
    await until(() => ran === 10);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("keeps its place for 30 seconds when an interceptor gives up on it", async () => {
    const { limiter, left, notices } = limitOpen();
    const work = new Work();
    const giveUp: NestInterceptor = {
      intercept: (_context: ExecutionContext, next: CallHandler) => next.handle().pipe(timeout(50)),
    };
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      @UseInterceptors(giveUp)
      run() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    stopTime();
    const first = app.begin("/");
    await until(() => work.begun === 1);
    await settle();
    vi.advanceTimersByTime(50);
    expect((await first.answer).status).toBe(500);
    await settle();
    vi.advanceTimersByTime(29_000);
    await settle();
    expect(await left()).toBe(0);
    vi.advanceTimersByTime(1000);
    await until(async () => (await left()) === 1);
    expect(notices.map(({ code, route }) => [code, route])).toEqual([
      ["WORK_END_NOT_SEEN", "AppController.run"],
    ]);
    expect(notices[0]?.message).toContain("an interceptor gave up on its handler");
  });

  it("is one piece of work when an interceptor tries it again", async () => {
    const { limiter, left, codes } = limitOpen();
    let tries = 0;
    const tryAgain: NestInterceptor = {
      intercept: (_context: ExecutionContext, next: CallHandler) => next.handle().pipe(retry(2)),
    };
    @Controller()
    class AppController {
      @Get()
      @limiter.Limit({ open: byAddress })
      @UseInterceptors(tryAgain)
      async run() {
        expect(await left()).toBe(0);
        tries += 1;
        if (tries < 3) throw new Error("not yet");
        return "at last";
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect(await app.ask("/")).toMatchObject({ status: 200, body: "at last" });
    expect(tries).toBe(3);
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });
});
