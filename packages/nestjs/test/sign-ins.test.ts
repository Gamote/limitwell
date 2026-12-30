import {
  type ArgumentsHost,
  Body,
  Catch,
  Controller,
  type ExceptionFilter,
  type ExecutionContext,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseFilters,
  UseGuards,
} from "@nestjs/common";
import { failures } from "limitwell";
import { expect, it } from "vitest";
import { nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  Listening,
  me,
  minute,
  settle,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

class WrongPassword extends Error {}

@Catch(WrongPassword)
class AnswerWrongPassword implements ExceptionFilter {
  catch(_error: WrongPassword, host: ArgumentsHost) {
    host.switchToHttp().getResponse().status(401).send({ message: "by a filter" });
  }
}

interface AnyReply {
  status(status: number): { send(body: string): unknown };
}

const right = { body: { password: "right" } };
const wrong = { body: { password: "wrong" } };

describeEachPlatform("failed attempts on $platform", (platform) => {
  function limitLogins() {
    const watched = watchLimits({ logins: failures(2, minute) });
    const limiter = nestLimiter(watched.limits, {
      failed: (_request, response) => response.statusCode === 401,
    });
    const left = async () => (await watched.limits.inspect({ logins: me })).logins?.left;
    return { ...watched, limiter, left };
  }

  it.each<{ how: string; refuse: () => never }>([
    {
      how: "an exception",
      refuse: () => {
        throw new UnauthorizedException();
      },
    },
    {
      how: "a filter",
      refuse: () => {
        throw new WrongPassword();
      },
    },
  ])("count when the handler refuses with $how, and right ones don't", async ({ refuse }) => {
    const { limiter, left, codes } = limitLogins();
    @Controller()
    @UseFilters(AnswerWrongPassword)
    class AppController {
      @Post("login")
      @limiter.Limit({ logins: byAddress })
      login(@Body() { password }: { password: string }) {
        return password === "right" ? "in" : refuse();
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect(await app.askTimes(4, "/login", right)).toEqual([201, 201, 201, 201]);
    expect(await left()).toBe(2);
    expect(await app.askTimes(3, "/login", wrong)).toEqual([401, 401, 429]);
    expect((await app.ask("/login", right)).status).toBe(429);
    expect(codes()).toEqual([]);
  });

  it("count when a guard of the route checks the password, wherever the limit stands", async () => {
    const { limiter, codes } = limitLogins();
    const checkPassword = {
      canActivate: async (context: ExecutionContext) => {
        const { body } = context.switchToHttp().getRequest();
        await settle();
        if (body.password !== "right") throw new UnauthorizedException();
        return true;
      },
    };
    @Controller()
    class AppController {
      @Post("above")
      @limiter.Limit({ logins: ({ url }) => `${url}` })
      @UseGuards(checkPassword)
      above() {
        return "in";
      }
      @Post("below")
      @UseGuards(checkPassword)
      @limiter.Limit({ logins: ({ url }) => `${url}` })
      below() {
        return "in";
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    for (const path of ["/above", "/below"]) {
      expect(await app.askTimes(3, path, right)).toEqual([201, 201, 201]);
      expect(await app.askTimes(3, path, wrong)).toEqual([401, 401, 429]);
      expect((await app.ask(path, right)).status).toBe(429);
    }
    expect(codes()).toEqual([]);
  });

  it.each<{ how: string; stops: boolean }>([
    { how: "and the handler refuses later", stops: false },
    { how: "and the signal stops the handler", stops: true },
  ])("count when the caller leaves early, $how", async ({ stops }) => {
    const { limiter, left, codes } = limitLogins();
    const work = new Work();
    @Controller()
    class AppController {
      @Post("login")
      @limiter.Limit({ logins: byAddress })
      async login(@Req() request: object) {
        const signal = limiter.held(request)?.signal;
        const stopped = new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
        stopped.catch(() => undefined);
        await (stops ? Promise.race([work.run(), stopped]) : work.run());
        throw new UnauthorizedException();
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    for (const already of [0, 1]) {
      const attempt = app.begin("/login", wrong);
      await until(() => work.begun === already + 1);
      await attempt.leave();
      await settle();
      work.end();
      await until(async () => (await limits(already)) === true);
    }
    expect((await app.ask("/login", right)).status).toBe(429);
    expect(codes()).toEqual([]);

    /** An attempt that is open takes a place, and one that has failed keeps it. */
    async function limits(already: number): Promise<boolean> {
      await settle();
      return (await left()) === 1 - already;
    }
  });

  it.each([
    { how: "a callback", isAsync: false },
    { how: "a promise that nobody waits for", isAsync: true },
  ])("count when the caller leaves before $how answers", async ({ isAsync }) => {
    const { limiter, left, codes } = limitLogins();
    const work = new Work();
    @Controller()
    class AppController {
      @Post("login")
      @limiter.Limit({ logins: byAddress })
      login(@Res() reply: AnyReply): unknown {
        void work.run().then(() => reply.status(401).send("no"));
        return isAsync ? Promise.resolve() : undefined;
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    for (const already of [1, 2]) {
      const attempt = app.begin("/login", wrong);
      await until(() => work.begun === already);
      await attempt.leave();
      await settle();
      work.end();
      await settle();
      expect(await left()).toBe(2 - already);
    }
    expect((await app.ask("/login", right)).status).toBe(429);
    expect(codes()).toEqual([]);
  });

  it("don't count a right password whose caller left before the answer", async () => {
    const { limiter, left, codes } = limitLogins();
    const work = new Work();
    @Controller()
    class AppController {
      @Post("login")
      @limiter.Limit({ logins: byAddress })
      login() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [limiter.LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const attempt = app.begin("/login", right);
    await until(() => work.begun === 1);
    expect(await left()).toBe(1);
    await attempt.leave();
    await settle();
    work.end();
    await until(async () => (await left()) === 2);
    expect(codes()).toEqual([]);
  });
});
