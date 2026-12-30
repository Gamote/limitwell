import type { IncomingMessage } from "node:http";
import { ApolloDriver, type ApolloDriverConfig } from "@nestjs/apollo";
import {
  type CanActivate,
  Catch,
  type ExecutionContext,
  HttpException,
  type NestInterceptor,
  type Provider,
  UnauthorizedException,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import {
  Args,
  Context,
  GraphQLModule,
  Info,
  Mutation,
  Query,
  ResolveField,
  Resolver,
  Subscription,
} from "@nestjs/graphql";
import { GraphQLError } from "graphql";
import { addressKey, concurrency, failures, OverLimit, rate } from "limitwell";
import { of, Subject, takeUntil, timeout } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beforeHandler, type NestRequest, nestLimiter } from "../src/index.ts";
import {
  byAddress,
  describeEachPlatform,
  isNest11,
  Listening,
  me,
  minute,
  type Platform,
  settle,
  slowStore,
  stopTime,
  until,
  Work,
  watchLimits,
} from "./test-app.ts";

const typeDefs = `
  type Book { title: String, pages: Int }
  type Query { books: [Book], report(id: Int): String, health: String }
  type Mutation { login(password: String): String, report: String }
  type Subscription { news: String }
`;

function graphql(options: Partial<ApolloDriverConfig> = {}) {
  return GraphQLModule.forRoot<ApolloDriverConfig>({
    driver: ApolloDriver,
    typeDefs,
    graphiql: false,
    playground: false,
    ...options,
  } as ApolloDriverConfig);
}

/** What Node, Express and Fastify have. */
interface AnyResponse {
  end(body: string): unknown;
  status(status: number): AnyResponse;
  code(status: number): AnyResponse;
  send(body: unknown): unknown;
  json(body: unknown): unknown;
}

interface Result {
  readonly data: Readonly<Record<string, unknown>> | null;
  readonly errors?: readonly { readonly message: string; readonly extensions: unknown }[];
}

async function query(app: Listening, text: string): Promise<Result> {
  return JSON.parse((await app.ask("/graphql", { body: { query: text } })).body);
}

const isUnauthorized = (_request: object, response: { readonly statusCode: number }) =>
  response.statusCode === 401;

afterEach(() => {
  vi.useRealTimers();
});

describeEachPlatform("GraphQL on $platform", (platform) => {
  it("counts a query once, however many fields it asks for", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(2, minute) });
    const { LimiterModule, SkipLimits } = nestLimiter(limits, { headers: true });
    @Resolver("Book")
    class Books {
      @Query("books")
      books() {
        return [{ title: "a" }];
      }
      @Query("health")
      @SkipLimits()
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Books],
    });
    const three = "{ a: books { title } b: books { title } c: books { title } }";
    const first = await app.ask("/graphql", { body: { query: three } });
    expect(first.headers["x-ratelimit-remaining"]).toBe("1");
    expect(Object.keys(JSON.parse(first.body).data)).toEqual(["a", "b", "c"]);
    expect((await query(app, "{ books { title } }")).errors).toBeUndefined();
    const { data, errors } = await query(app, "{ a: books { title } b: books { title } health }");
    expect(data).toEqual({ a: null, b: null, health: "ok" });
    expect(errors).toHaveLength(2);
    expect(errors?.[0]).toMatchObject({
      extensions: { originalError: { statusCode: 429, limit: "perVisitor" } },
    });
    expect((await query(app, "{ health }")).data).toEqual({ health: "ok" });
    expect(codes()).toEqual([]);
  });

  it("is explained with the limits of each field, also those for all routes", async () => {
    const { limits } = watchLimits({ perVisitor: rate(9, minute), reports: rate(9, minute) });
    const { LimiterModule, Limit, SkipLimits } = nestLimiter(limits);
    @Resolver()
    class Reports {
      @Query("health")
      @SkipLimits()
      health() {
        return "ok";
      }
      @Query("books")
      books() {
        return [];
      }
      @Query("report")
      @Limit({ reports: byAddress })
      report() {
        return "done";
      }
    }
    await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Reports],
    });
    const routes = limits.explain().split("\n").slice(-3);
    expect(routes.map((line) => line.split(/ {2,}/))).toEqual([
      ["Reports.health", "no limit"],
      ["Reports.books", "perVisitor"],
      ["Reports.report", "perVisitor, reports"],
    ]);
  });

  it.each<{ way: string; refuse: (response: AnyResponse) => unknown }>([
    { way: "end", refuse: (response) => response.end("later") },
    { way: "send", refuse: (response) => response.status(420).send("later") },
    { way: "json", refuse: (response) => response.code(420).json({ later: true }) },
  ])("refuses a field also when `refuse` answers with $way, which all fields share", async (it) => {
    const { limits, codes } = watchLimits({ perVisitor: rate(0, minute) });
    const { LimiterModule } = nestLimiter(limits, {
      refuse: (_refused, _request, response) => void it.refuse(response as AnyResponse),
    });
    @Resolver()
    class Health {
      @Query("health")
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Health],
    });
    const { data, errors } = await query(app, "{ health }");
    expect(data).toEqual({ health: null });
    expect(errors).toEqual([expect.objectContaining({ message: "Too Many Requests" })]);
    expect(codes()).toEqual([]);
  });

  it("refuses in the app's own words, with a header that `refuse` sets as anywhere else", async () => {
    const { limits } = watchLimits({ perVisitor: rate(0, minute) });
    const { LimiterModule } = nestLimiter(limits, {
      refuse: (_refused, _request, response) => {
        const setHeader = platform.platform === "Fastify" ? "header" : "setHeader";
        (response as Record<typeof setHeader, (name: string, value: string) => void>)[setHeader](
          "x-later",
          "42",
        );
        throw new HttpException({ statusCode: 420, later: true }, 420);
      },
    });
    @Resolver()
    class Health {
      @Query("health")
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Health],
    });
    const { headers, body } = await app.ask("/graphql", { body: { query: "{ health }" } });
    expect(JSON.parse(body).errors[0].extensions).toMatchObject({ originalError: { later: true } });
    expect(headers["x-later"]).toBe("42");
  });

  it("counts each use of a field that has a limit of its own", async () => {
    const { limits, codes } = watchLimits({
      perVisitor: rate(100, minute),
      reports: rate(2, minute),
    });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Resolver()
    class Reports {
      @Query("report")
      @Limit({ reports: byAddress })
      report() {
        return "done";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Reports],
    });
    const { data } = await query(app, "{ a: report b: report c: report }");
    expect(Object.values(data ?? {}).filter((one) => one === "done")).toHaveLength(2);
    expect((await limits.inspect({ perVisitor: me })).perVisitor?.left).toBe(99);
    expect(codes()).toEqual([]);
  });

  it.each([
    { what: "names one of them", marks: { who: { perVisitor: () => "reports" } }, left: [8, 99] },
    { what: "has a cost", marks: { options: { cost: { tokens: 50 } } }, left: [8, 49] },
    {
      what: "runs without its caller",
      marks: { options: { runWhenCallerLeft: true } },
      left: [7, 98],
    },
  ])(
    "counts a field by itself for the limits for all routes when it $what",
    async ({ marks, left }) => {
      const { limits, codes } = watchLimits({
        perVisitor: rate(9, minute),
        tokens: rate(100, minute, { counts: "tokens" }),
      });
      const { LimiterModule, Limit } = nestLimiter(limits);
      @Resolver()
      class Reports {
        @Query("health")
        health() {
          return "ok";
        }
        @Query("report")
        @Limit(marks.who ?? {}, marks.options)
        report() {
          return "done";
        }
      }
      const app = await Listening.start(platform, {
        imports: [LimiterModule.forRoot({ perVisitor: byAddress, tokens: byAddress }), graphql()],
        providers: [Reports],
      });
      expect((await query(app, "{ health report }")).data).toEqual({
        health: "ok",
        report: "done",
      });
      const { perVisitor, tokens } = await limits.inspect({ perVisitor: me, tokens: me });
      expect([perVisitor?.left, tokens?.left]).toEqual(left);
      expect(codes()).toEqual([]);
    },
  );

  it("counts by what the field says where the app has the same limit for all routes", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(9, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Resolver()
    class Health {
      @Query("health")
      @Limit({ perVisitor: () => "ann" })
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Health],
    });
    expect((await query(app, "{ a: health b: health }")).data).toEqual({ a: "ok", b: "ok" });
    const left = async (who: string) =>
      (await limits.inspect({ perVisitor: who })).perVisitor?.left;
    expect([await left("ann"), await left(me)]).toEqual([7, 9]);
    expect(codes()).toEqual([]);
  });

  it("counts a query once when a field has a cost only for a limit of its own", async () => {
    const { limits, codes } = watchLimits({
      perVisitor: rate(9, minute),
      tokens: rate(100, minute, { counts: "tokens" }),
    });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Resolver()
    class Reports {
      @Query("health")
      health() {
        return "ok";
      }
      @Query("report")
      @Limit({ tokens: byAddress }, { cost: { tokens: 50 } })
      report() {
        return "done";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ perVisitor: byAddress }), graphql()],
      providers: [Reports],
    });
    expect((await query(app, "{ health report }")).data).toEqual({ health: "ok", report: "done" });
    const { perVisitor, tokens } = await limits.inspect({ perVisitor: me, tokens: me });
    expect([perVisitor?.left, tokens?.left]).toEqual([8, 50]);
    expect(codes()).toEqual([]);
  });

  it.each(["the method", "a guard", "an interceptor", "an error of GraphQL", "a code of GraphQL"])(
    "counts guesses that %s refuses, also many in one request",
    async (where) => {
      const { limits, codes } = watchLimits({ logins: failures(3, minute) });
      const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
      let tried = 0;
      const check = (at: string, password: string) => {
        if (at !== where) return;
        tried += 1;
        if (password === "right") return;
        if (where === "an error of GraphQL")
          throw new GraphQLError("no", { extensions: { http: { status: 401 } } });
        if (where === "a code of GraphQL")
          throw new GraphQLError("no", { extensions: { code: "UNAUTHENTICATED" } });
        throw new UnauthorizedException();
      };
      const readPassword = (context: ExecutionContext) => context.getArgByIndex(1).password;
      const guard: CanActivate = {
        canActivate: (context) => {
          check("a guard", readPassword(context));
          return true;
        },
      };
      const interceptor: NestInterceptor = {
        intercept: (context, next) => {
          check("an interceptor", readPassword(context));
          return next.handle();
        },
      };
      @Resolver()
      class SignIns {
        @Mutation("login")
        @Limit({ logins: byAddress })
        @UseGuards(guard)
        @UseInterceptors(interceptor)
        login(@Args("password") password: string) {
          for (const at of ["the method", "an error of GraphQL", "a code of GraphQL"])
            check(at, password);
          return "in";
        }
      }
      const app = await Listening.start(platform, {
        imports: [LimiterModule.forRoot(), graphql()],
        providers: [SignIns],
      });
      const right = 'mutation { login(password: "right") }';
      for (let round = 0; round < 5; round += 1)
        expect((await query(app, right)).data).toEqual({ login: "in" });
      await until(async () => (await limits.inspect({ logins: me })).logins?.left === 3);
      tried = 0;
      const guesses = Array.from({ length: 50 }, (_, one) => `g${one}: login(password: "${one}")`);
      const { data } = await query(app, `mutation { ${guesses.join(" ")} }`);
      expect(Object.values(data ?? {}).every((one) => one === null)).toBe(true);
      expect(tried).toBe(3);
      await until(async () => (await limits.inspect({ logins: me })).logins?.left === 0);
      expect((await query(app, right)).data).toEqual({ login: null });
      expect(codes()).toEqual([]);
    },
  );

  it("says when no refusal of a sign-in looks like one, since an exception filter makes it", async () => {
    const { limits, notices } = watchLimits({ logins: failures(3, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
    class WrongPassword extends Error {}
    @Catch(WrongPassword)
    class AnswerWrongPassword {
      catch() {
        return new UnauthorizedException();
      }
    }
    @Resolver()
    @UseFilters(AnswerWrongPassword)
    class SignIns {
      @Mutation("login")
      @Limit({ logins: byAddress })
      login() {
        throw new WrongPassword();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot(), graphql()],
      providers: [SignIns],
    });
    for (let round = 0; round < 20; round += 1) await query(app, "mutation { login }");
    await settle();
    expect(notices.map(({ code, route }) => [code, route])).toEqual([
      ["FAILURE_NOT_SEEN", "SignIns.login"],
    ]);
    expect(notices[0]?.message).toContain("response.statusCode === 500");
  });

  it("counts a guess at a limit for all routes, whatever else the query asks for", async () => {
    const { limits, codes } = watchLimits({
      logins: failures(3, minute),
      reports: rate(1, minute),
    });
    const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
    @Resolver()
    class SignIns {
      @Mutation("report")
      report() {
        throw new HttpException("not found", 404);
      }
      @Mutation("login")
      login(@Args("password") password: string) {
        if (password !== "right") throw new UnauthorizedException();
        return "in";
      }
      @Query("report")
      @Limit({ reports: byAddress })
      limited() {
        return "done";
      }
      @Query("health")
      @UseInterceptors({ intercept: () => of("from a cache") })
      health() {
        return "ok";
      }
      @Query("books")
      @UseGuards({
        canActivate: () => {
          throw new UnauthorizedException();
        },
      })
      books() {
        return [];
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ logins: byAddress }), graphql()],
      providers: [SignIns],
    });
    const left = async () => {
      await settle();
      return (await limits.inspect({ logins: me })).logins?.left;
    };
    // Neither a refusal of another limit nor an answer from a cache is a guess.
    for (let round = 0; round < 3; round += 1) await query(app, "{ report }");
    expect((await query(app, "{ health }")).data).toEqual({ health: "from a cache" });
    await query(app, 'mutation { report login(password: "right") }');
    expect(await left()).toBe(3);
    await query(app, 'mutation { report login(password: "a guess") }');
    expect(await left()).toBe(2);
    await query(app, "{ health books { title } }");
    expect(await left()).toBe(1);
    expect(codes()).toEqual([]);
  });

  it("limits a field also where all queries come from elsewhere, as in a part of a federation", async () => {
    const { limits, codes } = watchLimits({ pages: rate(1, minute) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Resolver("Book")
    class Books {
      @ResolveField("pages")
      @Limit({ pages: byAddress })
      pages() {
        return 7;
      }
    }
    const resolvers = { Query: { books: () => [{ title: "a" }, { title: "b" }] } };
    const fieldResolverEnhancers = ["guards", "interceptors"] as const;
    const app = await Listening.start(platform, {
      imports: [
        LimiterModule.forRoot(),
        graphql({ resolvers, fieldResolverEnhancers: [...fieldResolverEnhancers] }),
      ],
      providers: [Books],
    });
    const { headers, body } = await app.ask("/graphql", { body: { query: "{ books { pages } }" } });
    expect(JSON.parse(body).data).toEqual({ books: [{ pages: 7 }, { pages: null }] });
    expect(Number(headers["retry-after"])).toBeGreaterThanOrEqual(60);
    expect(codes()).toEqual([]);
  });

  describe.each<{ what: string; provide: (make: () => object) => Provider }>([
    { what: "a factory", provide: (make) => ({ provide: "IT", useFactory: async () => make() }) },
    { what: "a value", provide: (make) => ({ provide: "IT", useValue: make() }) },
  ])("a resolver that is there as $what", ({ provide }) => {
    it("passes the limits for all routes, also those that are asked last", async () => {
      const { limits, codes } = watchLimits({ logins: failures(2, minute), late: rate(5, minute) });
      const { LimiterModule } = nestLimiter(limits, { failed: isUnauthorized });
      @Resolver()
      class SignIns {
        @Mutation("login")
        login(@Args("password") password: string) {
          if (password !== "right") throw new UnauthorizedException();
          return "in";
        }
      }
      const app = await Listening.start(platform, {
        imports: [
          LimiterModule.forRoot({ logins: byAddress, late: beforeHandler(byAddress) }),
          graphql(),
        ],
        providers: [provide(() => new SignIns())],
      });
      const login = async (password: string) => {
        const { data } = await query(app, `mutation { login(password: "${password}") }`);
        await settle();
        return data?.["login"];
      };
      for (let round = 0; round < 3; round += 1) expect(await login("right")).toBe("in");
      await login("wrong");
      expect((await limits.inspect({ logins: me, late: me })).logins?.left).toBe(1);
      expect(await login("right")).toBe("in");
      expect(await login("right")).toBe(null);
      await login("wrong");
      expect((await limits.inspect({ logins: me, late: me })).late?.left).toBe(0);
      expect(codes()).toEqual([]);
    });

    function startWithOwnLimit() {
      const { limits } = watchLimits({ late: rate(1, minute) });
      const { LimiterModule, Limit } = nestLimiter(limits);
      @Resolver()
      class Reports {
        @Query("report")
        @Limit({ late: beforeHandler(byAddress) })
        report() {
          return "done";
        }
      }
      return Listening.start(platform, {
        imports: [LimiterModule.forRoot(), graphql()],
        providers: [provide(() => new Reports())],
      });
    }

    // From NestJS 12 on, the module of GraphQL refuses a class at a method that it can't make.
    if (isNest11)
      it("passes a limit of its own", async () => {
        const app = await startWithOwnLimit();
        expect((await query(app, "{ report }")).data).toEqual({ report: "done" });
        expect((await query(app, "{ report }")).data).toEqual({ report: null });
      });
    else
      it("can't have a limit of its own, and NestJS says what to write", async () => {
        await expect(startWithOwnLimit()).rejects.toThrow(/"LimitGuard".*"useClass: Reports"/);
      });
  });

  it("passes the limits for all routes once also where one field has a cost", async () => {
    const { limits, codes } = watchLimits({
      open: concurrency(1),
      tokens: rate(100, minute, { counts: "tokens" }),
    });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Resolver()
    class Reports {
      @Query("health")
      health() {
        return "ok";
      }
      @Query("report")
      @Limit({}, { cost: { tokens: 10 } })
      report() {
        return "done";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ open: byAddress, tokens: byAddress }), graphql()],
      providers: [Reports],
    });
    for (const text of ["{ a: report health b: report }", "{ health a: report b: report }"])
      expect((await query(app, text)).data).toEqual({ a: "done", b: "done", health: "ok" });
    await settle();
    const { open, tokens } = await limits.inspect({ open: me, tokens: me });
    expect([open?.left, tokens?.left]).toEqual([1, 58]);
    expect(codes()).toEqual([]);
  });

  it("gives everything back when an interceptor gives up on a field that waits for its place", async () => {
    const { limits, codes } = watchLimits({
      all: concurrency(5),
      open: concurrency(1, { overLimit: { waitUpTo: minute } }),
    });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const work = new Work();
    const patience = new Subject<void>();
    let ran = 0;
    @Resolver()
    class Reports {
      @Query("report")
      @Limit({ open: beforeHandler(byAddress) })
      report() {
        return work.run();
      }
      @Query("health")
      @UseInterceptors({ intercept: (_context, next) => next.handle().pipe(takeUntil(patience)) })
      @Limit({ open: beforeHandler(byAddress) })
      health() {
        ran += 1;
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ all: byAddress }), graphql()],
      providers: [Reports],
    });
    const left = async () => {
      const { all, open } = await limits.inspect({ all: me, open: me });
      return [all?.left, open?.left].join();
    };
    const first = query(app, "{ report }");
    await until(() => work.begun === 1);
    const second = query(app, "{ health }");
    await until(async () => (await left()) === "3,0");
    patience.next();
    await second;
    work.end();
    await first;
    await until(async () => (await left()) === "5,1");
    expect(ran).toBe(0);
    expect(codes()).toEqual([]);
  });

  it("has its place until all fields have ended and the answer is out", async () => {
    const { limits, codes } = watchLimits({ open: concurrency(1), reports: concurrency(1) });
    const { LimiterModule, Limit, held } = nestLimiter(limits);
    const work = new Work();
    const slow = new Work();
    const signals: (AbortSignal | undefined)[] = [];
    @Resolver()
    class Reports {
      @Query("report")
      @Limit({ reports: beforeHandler(byAddress) })
      report(@Info() info: object, @Context("req") request: object) {
        signals.push(held(info)?.signal, held(request)?.signal);
        return work.run();
      }
      @Query("health")
      health() {
        return slow.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ open: byAddress }), graphql()],
      providers: [Reports],
    });
    const left = async () => {
      const { open, reports } = await limits.inspect({ open: me, reports: me });
      return [open?.left, reports?.left];
    };
    const first = app.begin("/graphql", { body: { query: "{ report health }" } });
    await until(() => work.begun === 1 && slow.begun === 1);
    expect(await left()).toEqual([0, 0]);
    expect((await query(app, "{ health }")).data).toEqual({ health: null });
    slow.end();
    await settle();
    expect(await left()).toEqual([0, 0]);
    work.end();
    expect(JSON.parse((await first.answer).body).data).toEqual({ report: "done", health: "done" });
    await until(async () => (await left()).join() === "1,1");

    const second = app.begin("/graphql", { body: { query: "{ report health }" } });
    await until(() => work.begun === 2 && slow.begun === 2);
    await second.leave();
    await until(() => signals.slice(2).every((signal) => signal?.aborted));
    slow.end();
    await settle();
    expect(await left()).toEqual([0, 0]);
    work.end();
    await until(async () => (await left()).join() === "1,1");
    expect(codes()).toEqual([]);
  });

  it("keeps its places for 30 seconds when an interceptor gives up on a field", async () => {
    const { limits, codes } = watchLimits({ open: concurrency(1), reports: concurrency(1) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const work = new Work();
    @Resolver()
    class Reports {
      @Query("report")
      @UseInterceptors({ intercept: (_context, next) => next.handle().pipe(timeout(50)) })
      @Limit({ reports: byAddress })
      report() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ open: byAddress }), graphql()],
      providers: [Reports],
    });
    const left = async () => {
      const { open, reports } = await limits.inspect({ open: me, reports: me });
      return [open?.left, reports?.left].join();
    };
    stopTime();
    const asked = query(app, "{ report }");
    await until(() => work.begun === 1);
    await settle();
    vi.advanceTimersByTime(50);
    expect((await asked).errors).toHaveLength(1);
    await settle();
    vi.advanceTimersByTime(29_000);
    await settle();
    expect(await left()).toBe("0,0");
    vi.advanceTimersByTime(1000);
    await until(async () => (await left()) === "1,1");
    expect(new Set(codes())).toEqual(new Set(["WORK_END_NOT_SEEN"]));
  });

  it("frees the place of a field when the next one has its turn", async () => {
    const { limits, codes } = watchLimits({ reports: concurrency(1) }, { store: slowStore() });
    const { LimiterModule, Limit } = nestLimiter(limits);
    @Resolver()
    class Reports {
      @Mutation("report")
      @Limit({ reports: byAddress })
      async report() {
        await settle();
        return "done";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot(), graphql()],
      providers: [Reports],
    });
    const { data } = await query(app, "mutation { a: report b: report c: report }");
    expect(data).toEqual({ a: "done", b: "done", c: "done" });
    expect(codes()).toEqual([]);
  });

  it("counts each query of a request that brings several", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(2, minute) }, { store: slowStore() });
    const { LimiterModule } = nestLimiter(limits);
    @Resolver()
    class Reports {
      @Query("health")
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        LimiterModule.forRoot({ perVisitor: byAddress }),
        graphql({ allowBatchedHttpRequests: true }),
      ],
      providers: [Reports],
    });
    const body = [1, 2, 3].map(() => ({ query: "{ a: health b: health }" }));
    const answers: readonly Result[] = JSON.parse((await app.ask("/graphql", { body })).body);
    expect(answers.map(({ data }) => data?.["a"]).toSorted()).toEqual(
      ["ok", "ok", null].toSorted(),
    );
    expect(answers.map(({ data }) => data?.["b"] === data?.["a"])).toEqual([true, true, true]);
    expect(codes()).toEqual([]);
  });

  it("starts no further field of a mutation when its caller has left", async () => {
    const { limits, codes } = watchLimits({ open: concurrency(1) });
    const { LimiterModule } = nestLimiter(limits);
    const work = new Work();
    @Resolver()
    class Reports {
      @Mutation("report")
      report() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ open: byAddress }), graphql()],
      providers: [Reports],
    });
    const left = async () => (await limits.inspect({ open: me })).open?.left;
    const first = app.begin("/graphql", { body: { query: "mutation { a: report b: report }" } });
    await until(() => work.begun === 1);
    await first.leave();
    await settle();
    work.end();
    await until(async () => (await left()) === 1);
    await settle();
    expect(work.begun).toBe(1);
    expect(codes()).toEqual([]);
  });

  it("limits a field of a type where the app lets NestJS ask guards for those", async () => {
    for (const fieldResolverEnhancers of [["guards", "interceptors"], ["guards"], []] as const) {
      const { limits, notices } = watchLimits({
        perVisitor: rate(100, minute),
        pages: rate(2, minute),
      });
      const { LimiterModule, Limit } = nestLimiter(limits);
      @Resolver("Book")
      class Books {
        @Query("books")
        books() {
          return [{ title: "a" }, { title: "b" }, { title: "c" }];
        }
        @ResolveField("pages")
        @Limit({ pages: byAddress })
        pages() {
          return 7;
        }
      }
      const app = await Listening.start(platform, {
        imports: [
          LimiterModule.forRoot({ perVisitor: byAddress }),
          graphql({ fieldResolverEnhancers: [...fieldResolverEnhancers] }),
        ],
        providers: [Books],
      });
      const { data } = await query(app, "{ books { pages } }");
      const { books } = data as { books: readonly { pages: number | null }[] };
      const pages = books.map((book) => book.pages);
      const isAsked = fieldResolverEnhancers.length > 0;
      expect(pages).toEqual(isAsked ? [7, 7, null] : [7, 7, 7]);
      expect((await limits.inspect({ perVisitor: me })).perVisitor?.left).toBe(99);
      expect(notices.map(({ code, route }) => [code, route])).toEqual(
        fieldResolverEnhancers.length === 2 ? [] : [["NOT_USED", "Books.pages"]],
      );
    }
  });
});

/** One operation over the protocol of `graphql-ws`, on a connection of its own or on one that is there. */
class Socket {
  readonly #socket: WebSocket;
  readonly #told: Record<string, unknown>[] = [];
  #sent = 0;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", ({ data }) => this.#told.push(JSON.parse(String(data))));
  }

  static async open(app: Listening): Promise<Socket> {
    const socket = new WebSocket(`ws://127.0.0.1:${app.port}/graphql`, "graphql-transport-ws");
    const opened = new Socket(socket);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
    socket.send(JSON.stringify({ type: "connection_init" }));
    await until(() => opened.#told.some(({ type }) => type === "connection_ack"));
    return opened;
  }

  begin(text: string): string {
    this.#sent += 1;
    const id = String(this.#sent);
    this.#socket.send(JSON.stringify({ id, type: "subscribe", payload: { query: text } }));
    return id;
  }

  stop(id: string): void {
    this.#socket.send(JSON.stringify({ id, type: "complete" }));
  }

  list(id: string): readonly Record<string, unknown>[] {
    return this.#told.filter((message) => message["id"] === id);
  }

  async query(text: string): Promise<Result> {
    const id = this.begin(text);
    await until(() => this.list(id).some(({ type }) => type === "complete" || type === "error"));
    return this.list(id)[0]?.["payload"] as Result;
  }

  /**
   * Is through when the server has the answer to a ping that it sent before. The answer to the first message comes behind
   * that ping, and the second message goes out behind our answer to it.
   */
  async answerPing(): Promise<void> {
    for (let round = 0; round < 2; round += 1) {
      const heard = this.#pongs();
      this.#socket.send(JSON.stringify({ type: "ping" }));
      await until(() => this.#pongs() > heard);
    }
  }

  #pongs(): number {
    return this.#told.filter(({ type }) => type === "pong").length;
  }

  close(): void {
    this.#socket.close();
  }
}

describeEachPlatform("GraphQL over a WebSocket on $platform", (platform: Platform) => {
  const subscriptions = { "graphql-ws": true };
  /** Everybody on the connection, since a WebSocket has no address of its own in NestJS. */
  const byConnection = () => "ann";

  it("counts each operation of a connection, and gives its place back", async () => {
    const { limits, codes } = watchLimits({ perVisitor: rate(3, minute), open: concurrency(1) });
    const { LimiterModule } = nestLimiter(limits, { headers: true });
    const work = new Work();
    @Resolver()
    class Reports {
      @Query("report")
      report() {
        return work.run();
      }
      @Query("health")
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        LimiterModule.forRoot({ perVisitor: byConnection, open: byConnection }),
        graphql({ subscriptions }),
      ],
      providers: [Reports],
    });
    const socket = await Socket.open(app);
    const left = async () => (await limits.inspect({ open: "ann" })).open?.left;
    const first = socket.query("{ a: report b: report health }");
    await until(() => work.begun === 2);
    expect(await left()).toBe(0);
    expect((await socket.query("{ health }")).data).toEqual({ health: null });
    work.end();
    expect((await first).data).toEqual({ a: "done", b: "done", health: "ok" });
    await until(async () => (await left()) === 1);
    expect((await socket.query("{ health }")).data).toEqual({ health: "ok" });
    await until(async () => (await left()) === 1);
    expect((await socket.query("{ health }")).data).toEqual({ health: "ok" });
    await until(async () => (await left()) === 1);
    expect((await socket.query("{ health }")).errors).toHaveLength(1);
    socket.close();
    expect(codes()).toEqual([]);
  });

  it("holds the place of a subscription until it ends or its connection closes", async () => {
    const { limits, codes } = watchLimits({ feeds: concurrency(1) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const stops: (() => void)[] = [];
    @Resolver()
    class News {
      @Query("health")
      health() {
        return "ok";
      }
      @Subscription("news")
      @Limit({ feeds: byConnection })
      news() {
        const { promise: stopped, resolve } = Promise.withResolvers<IteratorResult<unknown>>();
        const stop = () => resolve({ done: true, value: undefined });
        stops.push(stop);
        const told: Promise<IteratorResult<unknown>>[] = [
          Promise.resolve({ done: false, value: { news: "first" } }),
        ];
        return {
          next: () => told.shift() ?? stopped,
          return: () => {
            stop();
            return stopped;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot(), graphql({ subscriptions })],
      providers: [News],
    });
    const left = async () => (await limits.inspect({ feeds: "ann" })).feeds?.left;
    const socket = await Socket.open(app);
    const begin = async () => {
      const id = socket.begin("subscription { news }");
      await until(() => socket.list(id).length > 0);
      expect(socket.list(id)[0]?.["payload"]).toEqual({ data: { news: "first" } });
      expect(await left()).toBe(0);
      return id;
    };
    await begin();
    expect((await socket.query("subscription { news }")).errors).toHaveLength(1);
    expect(stops).toHaveLength(1);
    stops[0]?.();
    await until(async () => (await left()) === 1);
    socket.stop(await begin());
    await until(async () => (await left()) === 1);
    await begin();
    socket.close();
    await until(async () => (await left()) === 1);
    expect(codes()).toEqual([]);
  });

  it("counts guesses that a guard refuses, and no right password", async () => {
    const { limits, codes } = watchLimits({
      logins: failures(3, minute, { overLimit: OverLimit.REFUSE }),
      all: concurrency(1),
      perVisitor: rate(99, minute),
    });
    const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
    let tried = 0;
    const guard: CanActivate = {
      canActivate: async (context: ExecutionContext) => {
        tried += 1;
        await settle();
        if (context.getArgByIndex(1).password !== "right") throw new UnauthorizedException();
        return true;
      },
    };
    @Resolver()
    class SignIns {
      @Query("health")
      health() {
        return "ok";
      }
      @Mutation("report")
      report() {
        return "done";
      }
      @Mutation("login")
      @UseGuards(guard)
      @Limit({ logins: byConnection })
      login() {
        return "in";
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        LimiterModule.forRoot({ all: byConnection, perVisitor: byConnection }),
        graphql({ subscriptions }),
      ],
      providers: [SignIns],
    });
    stopTime();
    const socket = await Socket.open(app);
    const left = async () => {
      await settle();
      const { logins, all } = await limits.inspect({ logins: "ann", all: "ann" });
      return [logins?.left, all?.left];
    };
    for (let round = 0; round < 4; round += 1) {
      const { data } = await socket.query('mutation { report login(password: "right") }');
      expect(data).toEqual({ report: "done", login: "in" });
      expect(await left()).toEqual([3, 1]);
    }
    // The guard of the second field takes its time, and it's one mutation all the same.
    expect((await limits.inspect({ perVisitor: "ann" })).perVisitor?.left).toBe(95);
    tried = 0;
    for (let round = 0; round < 10; round += 1)
      await socket.query('mutation { login(password: "a guess") }');
    expect(tried).toBe(3);
    expect(await left()).toEqual([0, 1]);
    vi.advanceTimersByTime(30_000);
    expect(await left()).toEqual([0, 1]);
    // So long without an answer to its pings, the first connection is gone.
    const later = await Socket.open(app);
    expect((await later.query('mutation { login(password: "right") }')).data).toEqual({
      login: null,
    });
    vi.advanceTimersByTime(60_000);
    expect(await left()).toEqual([3, 1]);
    later.close();
    expect(codes()).toEqual([]);
  });

  it("gives back the place of a field that has ended, also when a guard has refused another one", async () => {
    const { limits, codes } = watchLimits({
      logins: failures(9, minute),
      reports: concurrency(1),
      all: concurrency(1),
      perVisitor: rate(9, minute),
    });
    const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
    @Resolver()
    class Mixed {
      @Query("report")
      @Limit({ reports: byConnection, logins: byConnection })
      report() {
        return "done";
      }
      @Query("health")
      @UseGuards({
        canActivate: () => {
          throw new UnauthorizedException();
        },
      })
      @Limit({ logins: byConnection })
      health() {
        return "never";
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        LimiterModule.forRoot({ all: byConnection, perVisitor: byConnection }),
        graphql({ subscriptions }),
      ],
      providers: [Mixed],
    });
    stopTime();
    const socket = await Socket.open(app);
    const left = async () => {
      await settle();
      const { logins, reports, all, perVisitor } = await limits.inspect({
        logins: "ann",
        reports: "ann",
        all: "ann",
        perVisitor: "ann",
      });
      return [logins?.left, reports?.left, all?.left, perVisitor?.left];
    };
    for (const round of [1, 2]) {
      const { data } = await socket.query("{ report health }");
      expect(data).toEqual({ report: "done", health: null });
      // Nobody has said yet that the guard refused, so both attempts wait to be decided.
      expect(await left()).toEqual([9 - 2 * round, 1, 1, 9 - round]);
    }
    vi.advanceTimersByTime(30_000);
    expect(await left()).toEqual([7, 1, 1, 7]);
    socket.close();
    expect(codes()).toEqual([]);
  });

  it("decides an attempt at once when the limit has refused the other one of its query", async () => {
    const { limits, codes } = watchLimits({
      logins: failures(1, minute, { overLimit: OverLimit.REFUSE }),
    });
    const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
    @Resolver()
    class SignIns {
      @Query("health")
      @Limit({ logins: byConnection })
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot(), graphql({ subscriptions })],
      providers: [SignIns],
    });
    const socket = await Socket.open(app);
    expect((await socket.query("{ a: health b: health }")).data).toEqual({ a: "ok", b: null });
    await until(async () => (await limits.inspect({ logins: "ann" })).logins?.left === 1);
    socket.close();
    expect(codes()).toEqual([]);
  });

  it.each([
    { where: "for all routes", everywhere: { open: byConnection }, own: {} },
    { where: "of its own", everywhere: {}, own: { open: byConnection } },
  ])("doesn't count an attempt that a limit $where has refused", async ({ everywhere, own }) => {
    const { limits, codes } = watchLimits({ logins: failures(5, minute), open: concurrency(1) });
    const { LimiterModule, Limit } = nestLimiter(limits, {
      failed: (_request, { statusCode }) => statusCode >= 400,
    });
    const work = new Work();
    @Resolver()
    class SignIns {
      @Query("health")
      health() {
        return "ok";
      }
      @Mutation("login")
      @Limit({ logins: byConnection, ...own })
      login() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot(everywhere), graphql({ subscriptions })],
      providers: [SignIns],
    });
    const socket = await Socket.open(app);
    const first = socket.query('mutation { login(password: "right") }');
    await until(() => work.begun === 1);
    const { errors } = await socket.query('mutation { login(password: "right") }');
    expect(errors).toHaveLength(1);
    work.end();
    expect((await first).data).toEqual({ login: "done" });
    const left = async () => (await limits.inspect({ open: "ann" })).open?.left;
    await until(async () => (await left()) === 1);
    await settle();
    expect((await limits.inspect({ logins: "ann" })).logins?.left).toBe(5);
    socket.close();
    expect(codes()).toEqual([]);
  });

  it("doesn't count an attempt as failed that waits longer for its turn than guards may take", async () => {
    const waitUpTo = { minutes: 2 };
    const { limits, codes } = watchLimits({
      logins: failures(1, minute, { overLimit: { waitUpTo } }),
    });
    const { LimiterModule, Limit } = nestLimiter(limits, { failed: isUnauthorized });
    const work = new Work();
    let asked = 0;
    const byArrival = () => {
      asked += 1;
      return "ann";
    };
    @Resolver()
    class SignIns {
      @Query("health")
      health() {
        return "ok";
      }
      @Mutation("login")
      @Limit({ logins: byArrival })
      login() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot(), graphql({ subscriptions })],
      providers: [SignIns],
    });
    stopTime();
    const [one, other] = [await Socket.open(app), await Socket.open(app)];
    const first = one.query('mutation { login(password: "right") }');
    await until(() => work.begun === 1);
    other.begin('mutation { login(password: "right") }');
    await until(() => asked === 2);
    await settle();
    // The server pings every 12 seconds, and hangs up on whoever hasn't answered when the next ping is due.
    for (let step = 0; step < 4; step += 1) {
      vi.advanceTimersByTime(10_000);
      await Promise.all([one.answerPing(), other.answerPing()]);
    }
    work.end();
    await first.catch(() => undefined);
    await settle();
    vi.advanceTimersByTime(1_000);
    await until(() => work.begun === 2);
    work.end();
    await until(async () => (await limits.inspect({ logins: "ann" })).logins?.left === 1);
    one.close();
    other.close();
    expect(codes()).toEqual([]);
  });

  it("says that a WebSocket has no address of its own, and where it is", async () => {
    const { limits, notices } = watchLimits({
      perVisitor: rate(9, minute),
      perAddress: rate(9, minute),
    });
    const { LimiterModule } = nestLimiter(limits);
    const byItsAddress = (request: NestRequest & { extra?: { request: IncomingMessage } }) =>
      addressKey(request.ip ?? request.extra?.request.socket.remoteAddress);
    @Resolver()
    class Health {
      @Query("health")
      health() {
        return "ok";
      }
    }
    const app = await Listening.start(platform, {
      imports: [
        LimiterModule.forRoot({ perVisitor: byAddress, perAddress: byItsAddress }),
        graphql({ subscriptions }),
      ],
      providers: [Health],
    });
    const socket = await Socket.open(app);
    expect((await socket.query("{ health }")).data).toEqual({ health: "ok" });
    socket.close();
    expect((await query(app, "{ health }")).data).toEqual({ health: "ok" });
    const { perVisitor, perAddress } = await limits.inspect({ perVisitor: me, perAddress: me });
    expect([perVisitor?.left, perAddress?.left]).toEqual([8, 7]);
    expect(notices.map(({ code }) => code)).toEqual(["CALLER_MISSING"]);
    expect(notices[0]?.message).toContain("request.extra?.request.socket.remoteAddress");
  });

  it("gives everything back when a guard refuses, or the caller leaves", async () => {
    const { limits, codes } = watchLimits({ open: concurrency(1), reports: concurrency(1) });
    const { LimiterModule, Limit } = nestLimiter(limits);
    const work = new Work();
    @Resolver()
    class Reports {
      @Query("health")
      @UseGuards({
        canActivate: () => {
          throw new HttpException("no", 403);
        },
      })
      health() {
        return "never";
      }
      @Query("report")
      @Limit({ reports: byConnection })
      report() {
        return work.run();
      }
    }
    const app = await Listening.start(platform, {
      imports: [LimiterModule.forRoot({ open: byConnection }), graphql({ subscriptions })],
      providers: [Reports],
    });
    const left = async () => {
      const { open, reports } = await limits.inspect({ open: "ann", reports: "ann" });
      return [open?.left, reports?.left].join();
    };
    const socket = await Socket.open(app);
    expect((await socket.query("{ health }")).errors).toHaveLength(1);
    await until(async () => (await left()) === "1,1");
    socket.begin("{ report }");
    await until(() => work.begun === 1);
    expect(await left()).toBe("0,0");
    socket.close();
    await settle();
    expect(await left()).toBe("0,0");
    work.end();
    await until(async () => (await left()) === "1,1");
    expect(codes()).toEqual([]);
  });
});
