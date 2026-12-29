import { Controller, Post, UploadedFile, UseInterceptors } from "@nestjs/common";
import { ExpressAdapter, FileInterceptor } from "@nestjs/platform-express";
import { rate } from "limitwell";
import { expect, it } from "vitest";
import { beforeHandler, nestLimiter } from "../src/index.ts";
import { byAddress, Listening, me, minute, watchLimits } from "./test-app.ts";

const onExpress = { platform: "Express", makeAdapter: () => new ExpressAdapter() } as const;

const boundary = "a-boundary";
const uploaded = (content: string) => ({
  method: "POST",
  headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  body: [
    `--${boundary}`,
    'content-disposition: form-data; name="file"; filename="a.txt"',
    "content-type: text/plain",
    "",
    content,
    `--${boundary}--`,
    "",
  ].join("\r\n"),
});

it("a file that an interceptor reads can say what its request costs", async () => {
  const { limits, codes } = watchLimits({ uploads: rate(100, minute, { counts: "bytes" }) });
  const { LimiterModule, Limit } = nestLimiter(limits);
  const cost = beforeHandler(({ file }: { file?: { size: number } }) => ({
    bytes: file?.size ?? 1,
  }));
  @Controller()
  class AppController {
    @Post("above")
    @Limit({ uploads: byAddress }, { cost })
    @UseInterceptors(FileInterceptor("file"))
    above(@UploadedFile() file: { size: number }) {
      return `${file.size}`;
    }
    @Post("below")
    @UseInterceptors(FileInterceptor("file"))
    @Limit({ uploads: byAddress }, { cost })
    below(@UploadedFile() file: { size: number }) {
      return `${file.size}`;
    }
  }
  const app = await Listening.start(onExpress, {
    imports: [LimiterModule.forRoot()],
    controllers: [AppController],
  });
  expect((await app.ask("/above", uploaded("x".repeat(40)))).body).toBe("40");
  expect((await app.ask("/below", uploaded("x".repeat(40)))).body).toBe("40");
  expect((await limits.inspect({ uploads: me })).uploads?.left).toBe(20);
  expect((await app.ask("/below", uploaded("x".repeat(40)))).status).toBe(429);
  expect(codes()).toEqual([]);
});
