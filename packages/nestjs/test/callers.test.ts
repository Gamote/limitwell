import {
  type CanActivate,
  Controller,
  type ExecutionContext,
  Get,
  Injectable,
  Module,
  Next,
  Scope,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { concurrency, rate } from "limitwell";
import { map } from "rxjs";
import { expect, it } from "vitest";
import { beforeHandler, type NestRequest, nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  Listening,
  minute,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

interface WithUser extends NestRequest {
  headers: NonNullable<NestRequest["headers"]>;
  user?: { readonly id: string };
}

@Injectable()
class FindUser implements CanActivate {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<WithUser>();
    const id = request.headers["authorization"];
    if (typeof id === "string") request.user = { id };
    return true;
  }
}
const byUser = (request: WithUser) => request.user?.id ?? byAddress(request);
const as = (authorization: string) => ({ headers: { authorization } });

describeEachPlatform("callers on $platform", (platform) => {
  it("are the users whom a guard of the AppModule or of a module above has found", async () => {
    @Module({ providers: [{ provide: APP_GUARD, useClass: FindUser }] })
    class AuthModule {}
    for (const place of ["AppModule", "above"]) {
      const { limits, codes } = watchLimits({ perUser: rate(1, minute) });
      const { LimiterModule } = nestLimiter(limits);
      @Controller()
      class AppController {
        @Get()
        hello() {
          return "hello";
        }
      }
      const app = await Listening.start(platform, {
        imports: [
          ...(place === "above" ? [AuthModule] : []),
          LimiterModule.forRoot({ perUser: byUser }),
        ],
        controllers: [AppController],
        providers: place === "AppModule" ? [{ provide: APP_GUARD, useClass: FindUser }] : [],
      });
      expect(await app.askTimes(2, "/", as("ann"))).toEqual([200, 429]);
      expect((await app.ask("/", as("bob"))).status).toBe(200);
      expect(codes()).toEqual([]);
    }
  });

  it.each([
    "a module below",
    "main.ts",
    "the controller",
    "the route",
    "the AppModule with the scope of a request",
  ])("need beforeHandler() when a guard of %s finds them, and the log says so", async (place) => {
    const { limits, notices } = watchLimits({ perUser: rate(1, minute), late: rate(1, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const none = { canActivate: () => true };
    @Module({ providers: [{ provide: APP_GUARD, useClass: FindUser }] })
    class AuthModule {}
    @Controller()
    @UseGuards(place === "the controller" ? FindUser : none)
    class AppController {
      @Get("early")
      @Limit({ perUser: byUser })
      @UseGuards(place === "the route" ? FindUser : none)
      early() {
        return "early";
      }
      @Get("late")
      @Limit({ late: beforeHandler(byUser) })
      @UseGuards(place === "the route" ? FindUser : none)
      late() {
        return "late";
      }
    }
    const app = await Listening.start(
      platform,
      {
        imports: [LimiterModule.forRoot(), ...(place === "a module below" ? [AuthModule] : [])],
        controllers: [AppController],
        providers: place.startsWith("the AppModule")
          ? [{ provide: APP_GUARD, useClass: FindUser, scope: Scope.REQUEST }]
          : [],
      },
      {
        prepare: (app) => {
          if (place === "main.ts") app.useGlobalGuards(new FindUser());
        },
      },
    );
    expect(await app.askTimes(2, "/late", as("ann"))).toEqual([200, 429]);
    expect((await app.ask("/late", as("bob"))).status).toBe(200);
    expect(notices).toEqual([]);

    expect((await app.ask("/early", as("ann"))).status).toBe(200);
    expect((await app.ask("/early", as("bob"))).status).toBe(429);
    expect(notices.map(({ code, limit, route }) => [code, limit, route])).toEqual([
      ["CALLER_KNOWN_LATER", "perUser", "AppController.early"],
    ]);
    expect(notices[0]?.message).toContain("@Limit() and beforeHandler((request) => ...)");
    expect(notices[0]?.message).toContain("limits for all routes count by address");
    expect(notices[0]?.message).toContain("without Scope.REQUEST");
  });

  it("are asked once at a limit right before the handler, also when an interceptor tries again", async () => {
    const { limits, codes } = watchLimits({ perUser: rate(1, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    let ran = 0;
    @Controller()
    class AppController {
      @Get()
      @Limit({ perUser: beforeHandler(byUser) })
      @UseInterceptors({
        intercept: async (_context: ExecutionContext, next: { handle(): never }) => {
          const { retry } = await import("rxjs");
          return (next.handle() as ReturnType<typeof import("rxjs").of>).pipe(retry(3));
        },
      })
      run() {
        ran += 1;
        return "ran";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect(await app.askTimes(3, "/")).toEqual([200, 429, 429]);
    expect(ran).toBe(1);
    expect(codes()).toEqual([]);
  });

  // On Fastify, NestJS gives a route no next().
  if (platform.platform !== "Fastify")
    it("count once when a route hands its request on to the next one", async () => {
      const { limits, codes } = watchLimits({
        perVisitor: rate(2, minute),
        exports: concurrency(1),
      });
      const { LimiterModule, Limit } = nestLimiter(limits);
      @Controller()
      class AppController {
        @Get("a")
        first(@Next() next: () => void) {
          next();
        }
        @Get(":any")
        @Limit({ exports: byAddress })
        second() {
          return "second";
        }
      }
      const app = await Listening.start(platform, {
        imports: [LimiterModule.forRoot({ perVisitor: byAddress })],
        controllers: [AppController],
      });
      expect(await app.askTimes(3, "/a")).toEqual([200, 200, 429]);
      expect(codes()).toEqual([]);
    });

  it("are limited in controllers and guards that NestJS makes for each request", async () => {
    const { limits, codes } = watchLimits({ perUser: rate(2, minute), open: concurrency(1) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const work = new Work();
    @Injectable({ scope: Scope.REQUEST })
    class FindUserAnew extends FindUser {}
    @Controller({ scope: Scope.REQUEST })
    @UseGuards(FindUserAnew)
    class AppController {
      @Get()
      @Limit({ perUser: beforeHandler(byUser), open: beforeHandler(byUser) })
      run() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    const first = app.begin("/", as("ann"));
    await until(() => work.begun === 1);
    expect((await app.ask("/", as("ann"))).status).toBe(429);
    const other = app.begin("/", as("bob"));
    await until(() => work.begun === 2);
    work.end();
    expect((await first.answer).status).toBe(200);
    expect((await other.answer).status).toBe(200);
    await until(async () => (await limits.inspect({ open: "ann" })).open?.left === 1);
    expect(codes()).toEqual([]);
  });

  it("see what an interceptor behind the limits gives, as they do without them", async () => {
    const { limits } = watchLimits({ open: concurrency(1) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Controller()
    class AppController {
      @Get()
      @Limit({ open: byAddress })
      @UseInterceptors({
        intercept: (_context: ExecutionContext, next) =>
          next.handle().pipe(map((all) => ({ all }))),
      })
      run() {
        return ["a"];
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot()],
      controllers: [AppController],
    });
    expect(JSON.parse((await app.ask("/")).body)).toEqual({ all: ["a"] });
  });
});
