import { Controller, Get } from "@nestjs/common";
import { addressKey, rate } from "limitwell";
import { expect, it } from "vitest";
import { type NestRequest, nestLimiter } from "../src/index.ts";
import { byAddress, describeEachPlatform, Listening, me, minute, watchLimits } from "./test-app.ts";

const HOPWALK = "https://github.com/Gamote/hopwalk/blob/main/docs/frameworks/nestjs.md";

const forwarded = { "x-forwarded-for": "203.0.113.7" };
const cloudflare = { "cf-connecting-ip": "203.0.113.7" };
const visitor = addressKey("203.0.113.7");

describeEachPlatform("the address of a caller on $platform", (platform) => {
  const setting = platform.platform === "Express" ? "trust proxy" : "trustProxy";

  /** What a log says after a request with these headers, and who was counted. */
  async function askBehind(
    trustProxy: string | boolean | undefined,
    headers: Readonly<Record<string, string>>,
    who: (request: NestRequest) => string = byAddress,
  ) {
    const { limits, notices } = watchLimits({ perVisitor: rate(9, minute) });
    const { LimiterModule } = nestLimiter(limits);
    let counted = "";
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
        imports: [
          LimiterModule.forRoot({
            perVisitor: (request) => {
              counted = who(request);
              return counted;
            },
          }),
        ],
        controllers: [AppController],
      },
      trustProxy === undefined ? {} : { trustProxy },
    );
    expect(await app.askTimes(2, "/", { headers })).toEqual([200, 200]);
    await app.stop();
    return { counted, said: notices.map(({ code, message }) => ({ code, message })) };
  }

  it.each([
    { how: "without a proxy", trust: undefined, headers: {}, counted: me },
    { how: "behind one that is named", trust: "127.0.0.1", headers: forwarded, counted: visitor },
    {
      how: "behind Cloudflare and a proxy that are both named",
      trust: "127.0.0.1",
      headers: { ...forwarded, ...cloudflare },
      counted: visitor,
    },
  ])("is right $how, and the log stays empty", async ({ trust, headers, counted }) => {
    expect(await askBehind(trust, headers)).toEqual({ counted, said: [] });
  });

  it.each([
    {
      when: "nothing is said about a proxy",
      trust: undefined,
      headers: forwarded,
      code: "PROXY_NOT_TRUSTED",
      says: [`${setting} is off`, "10.0.0.5"],
    },
    {
      when: "another proxy is named",
      trust: "10.0.0.5",
      headers: forwarded,
      code: "PROXY_NOT_TRUSTED",
      says: [`${setting} doesn't name the address`, "request.socket.remoteAddress"],
    },
    {
      when: "everybody is trusted",
      trust: true,
      headers: forwarded,
      code: "FRAMEWORK_TRUSTS_EVERY_PROXY",
      says: [`${setting} is true`, "10.0.0.5"],
    },
    {
      when: "only the proxy behind Cloudflare is named",
      trust: "127.0.0.1",
      headers: { "x-forwarded-for": "162.158.1.1", ...cloudflare },
      code: "PROXY_NOT_TRUSTED",
      says: ["Cloudflare", HOPWALK],
    },
  ])("is told to be wrong when $when", async ({ trust, headers, code, says }) => {
    const { said } = await askBehind(trust, headers);
    expect(said.map((one) => one.code)).toEqual([code]);
    for (const text of says) expect(said[0]?.message).toContain(text);
    const plain = await askBehind(trust, headers, (request) => String(request.ip));
    expect(plain.said).toEqual(said);
  });

  it("is of no interest to an app that counts somebody else, or finds it in another way", async () => {
    for (const who of [() => "ada", () => visitor])
      expect((await askBehind(undefined, { ...forwarded, ...cloudflare }, who)).said).toEqual([]);
  });
});
