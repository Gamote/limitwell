import {
  type ArgumentsHost,
  Catch,
  Controller,
  type ExceptionFilter,
  Get,
  HttpException,
  Redirect,
} from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { concurrency, rate } from "limitwell";
import { describe, expect, it } from "vitest";
import { HeaderStyle, nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  Listening,
  minute,
  settle,
  watchLimits,
} from "./test-app.ts";

@Controller()
class AppController {
  @Get()
  hello() {
    return "hello";
  }
  @Get("moved")
  @Redirect("/")
  moved() {}
}

/** What a filter gives to a response, whatever the platform. */
interface AnyResponse {
  status(status: number): { send(body: unknown): unknown };
  header(name: string, value: string): unknown;
}

describeEachPlatform("answers on $platform", (platform) => {
  it("say with a refusal which status fits, when to come back, and why", async () => {
    const { limits } = watchLimits({
      perCaller: rate(1, minute),
      tokens: rate(100, minute, { counts: "tokens" }),
      closed: rate(0, minute),
    });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Controller("own")
    class OwnController {
      @Get("large")
      @Limit({ tokens: byAddress }, { cost: { tokens: 101 } })
      large() {}
      @Get("closed")
      @Limit({ closed: byAddress })
      closed() {}
      @Get()
      @Limit({ perCaller: byAddress })
      own() {}
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [OwnController],
    });
    await app.ask("/own");
    const { status, headers, body } = await app.ask("/own");
    expect([status, headers["content-type"]]).toEqual([429, "application/json; charset=utf-8"]);
    expect(Number(headers["retry-after"])).toBeGreaterThanOrEqual(60);
    expect(JSON.parse(body)).toEqual({
      statusCode: 429,
      error: "Too Many Requests",
      message: "Too many requests. Try again in 60 seconds",
      limit: "perCaller",
      reason: "OVER_LIMIT",
    });
    const large = await app.ask("/own/large");
    expect([large.status, large.headers["retry-after"]]).toEqual([413, undefined]);
    expect((await app.ask("/own/closed")).status).toBe(403);
  });

  it("tell how much is left, and not with a redirect", async () => {
    const { limits, codes } = watchLimits({ perCaller: rate(5, minute) });
    const { LimiterModule } = nestLimiter(limits, {
      headers: [HeaderStyle.X_RATELIMIT, HeaderStyle.DRAFT_12],
    });
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perCaller: byAddress })],
      controllers: [AppController],
    });
    expect((await app.ask("/")).headers).toMatchObject({
      "x-ratelimit-limit": "5",
      "x-ratelimit-remaining": "4",
      ratelimit: expect.stringContaining('"perCaller";a=4'),
      "ratelimit-policy": '"perCaller";q=5;w=60',
    });
    const moved = await app.ask("/moved");
    expect(moved.status).toBe(302);
    expect(moved.headers["ratelimit"]).toBeUndefined();
    expect(codes()).toEqual([]);
  });

  it("come from the exception filters of the app, which see everything of a refusal", async () => {
    const { limits, codes } = watchLimits({ perCaller: rate(1, minute) });
    const { LimiterModule } = nestLimiter(limits);
    @Catch(HttpException)
    class AnswerAll implements ExceptionFilter {
      catch(error: HttpException, host: ArgumentsHost) {
        const response = host.switchToHttp().getResponse<AnyResponse>();
        const { limit } = error.getResponse() as { limit?: string };
        response.status(error.getStatus()).send({ failed: true, limit });
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perCaller: byAddress })],
      controllers: [AppController],
      providers: [{ provide: APP_FILTER, useClass: AnswerAll }],
    });
    await app.ask("/");
    const { status, headers, body } = await app.ask("/");
    expect([status, JSON.parse(body)]).toEqual([429, { failed: true, limit: "perCaller" }]);
    expect(headers["retry-after"]).toMatch(/^\d+$/);
    expect(codes()).toEqual([]);
  });

  it("have the standard format when the app wants it", async () => {
    const { limits, codes } = watchLimits({ perCaller: rate(1, minute) });
    const { LimiterModule } = nestLimiter(limits, { problemDetails: true });
    const warned: unknown[] = [];
    const app = await Listening.start(
      platform,
      {
        imports: [LimiterModule.forRoot({ perCaller: byAddress })],
        controllers: [AppController],
      },
      {
        logger: { log: () => undefined, error: () => undefined, warn: (line) => warned.push(line) },
      },
    );
    await app.ask("/");
    const { headers, body } = await app.ask("/");
    expect(headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(JSON.parse(body)).toMatchObject({ status: 429, limit: "perCaller" });
    expect([...codes(), ...warned]).toEqual([]);
  });

  it("have the type of what an exception filter sends, also when the app wants the standard format", async () => {
    const { limits } = watchLimits({ perCaller: rate(1, minute) });
    const { LimiterModule } = nestLimiter(limits, { problemDetails: true });
    @Catch(HttpException)
    class InPlainWords implements ExceptionFilter {
      catch(error: HttpException, host: ArgumentsHost) {
        const response = host.switchToHttp().getResponse<AnyResponse>();
        response.status(error.getStatus()).send("slow down");
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perCaller: byAddress })],
      controllers: [AppController],
      providers: [{ provide: APP_FILTER, useClass: InPlainWords }],
    });
    await app.ask("/");
    const { status, headers, body } = await app.ask("/");
    expect([status, body]).toEqual([429, "slow down"]);
    expect(headers["content-type"]).not.toContain("problem");
  });

  it("are given once, and no exception filter hears of a refusal that `refuse` has answered", async () => {
    const { limits } = watchLimits({ perCaller: rate(0, minute) });
    const { LimiterModule } = nestLimiter(limits, {
      refuse: (_refused, _request, response) => {
        (response as AnyResponse).status(420).send("later");
      },
    });
    const caught: unknown[] = [];
    @Catch()
    class Everything implements ExceptionFilter {
      catch(error: unknown) {
        caught.push(error);
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perCaller: byAddress })],
      controllers: [AppController],
      providers: [{ provide: APP_FILTER, useClass: Everything }],
    });
    expect(await app.ask("/")).toMatchObject({ status: 420, body: "later" });
    await settle();
    expect(caught).toEqual([]);
  });

  describe.each([
    { when: "at once", size: rate(0, minute) },
    { when: "after a question to the store", size: concurrency(0) },
  ])("refused $when", ({ size }) => {
    it.each<{ how: string; refuse: (response: AnyResponse) => unknown; expected: object }>([
      {
        how: "an exception",
        refuse: () => {
          throw new HttpException({ later: true }, 420);
        },
        expected: { status: 420, body: '{"later":true}' },
      },
      {
        how: "a rejected promise",
        refuse: async () => {
          throw new HttpException("later", 420);
        },
        expected: { status: 420, body: '{"statusCode":420,"message":"later"}' },
      },
      {
        how: "an answer",
        refuse: (response) => response.status(420).send("later"),
        expected: { status: 420, body: "later" },
      },
      {
        how: "an answer that comes later",
        refuse: async (response) => {
          await settle();
          response.status(420).send("later");
        },
        expected: { status: 420, body: "later" },
      },
      { how: "nothing", refuse: () => undefined, expected: { status: 403 } },
      {
        how: "an error",
        refuse: () => {
          throw new Error("no template");
        },
        expected: { status: 500 },
      },
    ])("come from `refuse` once, with $how", async ({ refuse, expected }) => {
      const { limits, codes } = watchLimits({ perCaller: size });
      const { LimiterModule } = nestLimiter(limits, {
        refuse: (_refused, _request, response) => refuse(response as AnyResponse),
      });
      const app = await Listening.start(platform, {
        imports: [LimiterModule.forRoot({ perCaller: byAddress })],
        controllers: [AppController],
      });
      expect(await app.ask("/")).toMatchObject(expected);
      await settle();
      expect(codes()).toEqual([]);
    });
  });
});
