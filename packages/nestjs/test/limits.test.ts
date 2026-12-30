import { Body, Controller, Get, Module, Post, Req } from "@nestjs/common";
import { concurrency, everyone, rate, skip } from "limitwell";
import { afterEach, expect, it, vi } from "vitest";
import { nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  Listening,
  me,
  minute,
  settle,
  stopTime,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

afterEach(() => {
  vi.useRealTimers();
});

describeEachPlatform("limits on $platform", (platform) => {
  it("hold for every route together, and for a route by itself", async () => {
    const { limits, codes } = watchLimits({
      perVisitor: rate(3, minute),
      invites: rate(1, minute),
    });
    const { LimiterModule, Limit, SkipLimits } = nestLimiter(limits);
    @Controller()
    class AppController {
      @Get()
      hello() {
        return "hello";
      }
      @Get("invite")
      @Limit({ invites: byAddress })
      invite() {
        return "invited";
      }
      @Get("health")
      @SkipLimits()
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
      controllers: [AppController],
    });
    expect(await app.askTimes(2, "/invite")).toEqual([200, 429]);
    expect(await app.askTimes(3, "/")).toEqual([200, 200, 429]);
    expect(await app.askTimes(3, "/health")).toEqual([200, 200, 200]);
    const { status, headers, body } = await app.ask("/");
    expect(status).toBe(429);
    expect(headers["retry-after"]).toMatch(/^\d+$/);
    expect(JSON.parse(body)).toMatchObject({ statusCode: 429, limit: "perVisitor" });
    expect(codes()).toEqual([]);
  });

  it("count nobody twice, and give the place back with the answer", async () => {
    const { limits, codes } = watchLimits({ exports: concurrency(1) });
    const { LimiterModule, Limit, held } = nestLimiter(limits);
    const work = new Work();
    @Controller()
    class AppController {
      @Get("export")
      @Limit({ exports: byAddress })
      export(@Req() request: object) {
        expect(held(request)?.limits.exports?.left).toBe(0);
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/export");
    await until(() => work.begun === 1);
    expect(await app.askTimes(2, "/export")).toEqual([429, 429]);
    work.end();
    expect(await first.answer).toMatchObject({ status: 200, body: "done" });
    await until(async () => (await limits.inspect({ exports: me })).exports?.left === 1);
    expect(codes()).toEqual([]);
  });

  it("add up at a controller, at a method and at a class that is extended", async () => {
    const { limits, codes } = watchLimits({
      perVisitor: rate(9, minute),
      reads: rate(9, minute),
      exports: rate(9, minute),
      everybody: rate(9, minute),
    });
    const { LimiterModule, Limit, SkipLimits } = nestLimiter(limits);
    @Limit({ reads: byAddress })
    class Reads {
      @Get()
      @Limit({ exports: byAddress })
      @Limit({ everybody: () => everyone })
      read() {
        return "read";
      }
    }
    @Controller("books")
    class Books extends Reads {}
    @Controller("free")
    @SkipLimits()
    class Free extends Reads {
      @Get("own")
      @Limit({ exports: byAddress })
      own() {
        return "own";
      }
    }
    @Controller("unread")
    @Limit({ reads: () => skip, perVisitor: () => "ada" })
    class Unread extends Reads {}
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
      controllers: [Books, Free, Unread],
    });
    const left = async () => {
      const all = await limits.inspect({
        perVisitor: me,
        reads: me,
        exports: me,
        everybody: everyone,
      });
      return [all.perVisitor?.left, all.reads?.left, all.exports?.left, all.everybody?.left];
    };
    expect((await app.ask("/books")).body).toBe("read");
    expect(await left()).toEqual([8, 8, 8, 8]);
    expect((await app.ask("/free")).body).toBe("read");
    expect(await left()).toEqual([8, 8, 7, 7]);
    expect((await app.ask("/free/own")).body).toBe("own");
    expect(await left()).toEqual([8, 8, 6, 7]);
    expect((await app.ask("/unread")).body).toBe("read");
    expect(await left()).toEqual([8, 8, 5, 6]);
    expect((await limits.inspect({ perVisitor: "ada" })).perVisitor?.left).toBe(8);
    expect(codes()).toEqual([]);
  });

  it("hold beside @SkipLimits(), which leaves out what stands farther out", async () => {
    const { limits, codes } = watchLimits({
      perVisitor: rate(9, minute),
      reads: rate(9, minute),
      exports: rate(9, minute),
    });
    const { LimiterModule, Limit, SkipLimits } = nestLimiter(limits);
    @Controller("inside")
    @Limit({ reads: byAddress })
    class Inside {
      @Get("above")
      @SkipLimits()
      @Limit({ exports: byAddress })
      above() {
        return "read";
      }
      @Get("below")
      @Limit({ exports: byAddress })
      @SkipLimits()
      below() {
        return "read";
      }
    }
    @SkipLimits()
    @Limit({ reads: byAddress })
    class Reads {}
    @Controller("extended")
    @Limit({ exports: byAddress })
    class Extended extends Reads {
      @Get()
      read() {
        return "read";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
      controllers: [Inside, Extended],
    });
    const left = async () => {
      const all = await limits.inspect({ perVisitor: me, reads: me, exports: me });
      return [all.perVisitor?.left, all.reads?.left, all.exports?.left];
    };
    expect((await app.ask("/inside/above")).body).toBe("read");
    expect(await left()).toEqual([9, 9, 8]);
    expect((await app.ask("/inside/below")).body).toBe("read");
    expect(await left()).toEqual([9, 9, 7]);
    expect((await app.ask("/extended")).body).toBe("read");
    expect(await left()).toEqual([9, 8, 6]);
    expect(codes()).toEqual([]);
  });

  it("hold in every module of the app, and also for two sets of limits", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(2, minute) });
    const more = watchLimits({ perVisitor: rate(1, minute) });
    const first = nestLimiter(limits);
    const second = nestLimiter(more.limits);
    @Controller("books")
    class Books {
      @Get()
      @second.Limit({ perVisitor: byAddress })
      books() {
        return "books";
      }
    }
    @Module({ controllers: [Books] })
    class BooksModule {}
    @Controller()
    class AppController {
      @Get()
      hello() {
        return "hello";
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        BooksModule,
        first.LimiterModule.forRoot({ perVisitor: byAddress }),
        second.LimiterModule.forRoot(),
      ],
      controllers: [AppController],
    });
    expect(await app.askTimes(2, "/books")).toEqual([200, 429]);
    // The second set has refused one that the first had counted already.
    expect((await limits.inspect({ perVisitor: me })).perVisitor?.left).toBe(0);
    expect((await app.ask("/")).status).toBe(429);
    expect([...codes(), ...more.codes()]).toEqual([]);
  });

  it("hold beside @SkipLimits() when a decorator between them puts another method in place", async () => {
    const { limits, codes } = watchLimits({
      perVisitor: rate(9, minute),
      invites: rate(1, minute),
    });
    const { LimiterModule, Limit, SkipLimits } = nestLimiter(limits);
    /** As a decorator for transactions does. */
    const wrap: MethodDecorator = (_target, name, descriptor: PropertyDescriptor) => {
      const method = descriptor.value;
      descriptor.value = function (this: unknown, ...all: unknown[]) {
        return Reflect.apply(method, this, all);
      };
      Object.defineProperty(descriptor.value, "name", { value: name });
      for (const key of Reflect.getMetadataKeys(method))
        Reflect.defineMetadata(key, Reflect.getMetadata(key, method), descriptor.value);
    };
    @Controller()
    class AppController {
      @Get("invite")
      @SkipLimits()
      @wrap
      @Limit({ invites: byAddress })
      invite() {
        return "invited";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
      controllers: [AppController],
    });
    expect(await app.askTimes(2, "/invite")).toEqual([200, 429]);
    expect((await limits.inspect({ perVisitor: me })).perVisitor?.left).toBe(9);
    expect(codes()).toEqual([]);
  });

  it("say what to write when a cost needs the file of an upload, which comes later", async () => {
    const { limits, notices } = watchLimits({ uploads: rate(9, minute, { counts: "bytes" }) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const cost = (request: object) => ({
      bytes: (request as { file: { size: number } }).file.size,
    });
    @Controller()
    class AppController {
      @Post("upload")
      @Limit({ uploads: byAddress }, { cost })
      upload() {
        return "stored";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect((await app.ask("/upload", { method: "POST" })).status).toBe(400);
    expect(notices.map(({ code }) => code)).toEqual(["COST_UNUSABLE"]);
    expect(String(notices[0]?.error)).toContain(
      "a file that an interceptor reads, write beforeHandler((request) => ...)",
    );
  });

  it("take the real cost of work that goes on for a minute after its caller has left", async () => {
    // Longer than the work, so that the first count still stands at its end.
    const { limits, codes } = watchLimits({
      tokens: rate(1000, { hours: 1 }, { counts: "tokens" }),
    });
    const { LimiterModule, Limit, held } = nestLimiter(limits);
    const work = new Work();
    @Controller()
    class AppController {
      @Get("ask")
      @Limit({ tokens: byAddress }, { cost: { tokens: 400 } })
      async ask(@Req() request: object) {
        const now = held(request);
        await work.run();
        now?.setCost({ tokens: 700 });
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    stopTime();
    const { sent, leave } = app.begin("/ask");
    sent.on("error", () => undefined);
    await until(() => work.begun === 1);
    await leave();
    await settle();
    vi.advanceTimersByTime(60_000);
    work.end();
    await until(async () => (await limits.inspect({ tokens: me })).tokens?.left === 300);
    expect(work.ended).toBe(1);
    expect(codes()).toEqual([]);
  });

  it("leave out only their own with @SkipLimits(), and not those of another set", async () => {
    const { limits } = watchLimits({ perVisitor: rate(9, minute) });
    const more = watchLimits({ exports: concurrency(1), perAddress: rate(9, minute) });
    const all = nestLimiter(limits);
    const others = nestLimiter(more.limits);
    const work = new Work();
    @Controller()
    @others.Limit({ exports: byAddress })
    class AppController {
      @Get("export")
      @all.SkipLimits()
      export() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        all.LimiterModule.forRoot({ perVisitor: byAddress }),
        others.LimiterModule.forRoot({ perAddress: byAddress }),
      ],
      controllers: [AppController],
    });
    const first = app.begin("/export");
    await until(() => work.begun === 1);
    expect((await app.ask("/export")).status).toBe(429);
    work.end();
    expect((await first.answer).status).toBe(200);
    expect((await limits.inspect({ perVisitor: me })).perVisitor?.left).toBe(9);
    // Counted by the other set, and a request that is refused counts nowhere.
    expect((await more.limits.inspect({ perAddress: me })).perAddress?.left).toBe(8);
  });

  it("are asked for a cost that is known on arrival, and take the real one", async () => {
    const { limits, codes } = watchLimits({ tokens: rate(1000, minute, { counts: "tokens" }) });
    const { LimiterModule, Limit, held } = nestLimiter(limits);
    @Controller()
    class AppController {
      @Post("ask")
      @Limit(
        { tokens: byAddress },
        { cost: ({ body }: { body: { text: string } }) => ({ tokens: body.text.length }) },
      )
      ask(@Req() request: object, @Body() { real }: { real?: number }) {
        if (real !== undefined) held(request)?.setCost({ tokens: real });
        return "answered";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const left = async () => (await limits.inspect({ tokens: me })).tokens?.left;
    const text = "x".repeat(400);
    expect((await app.ask("/ask", { body: { text } })).status).toBe(201);
    expect(await left()).toBe(600);
    expect((await app.ask("/ask", { body: { text, real: 100 } })).status).toBe(201);
    await until(async () => (await left()) === 500);
    expect((await app.ask("/ask", { body: { text: `${text}${text}` } })).status).toBe(429);
    expect(codes()).toEqual([]);
  });
});
