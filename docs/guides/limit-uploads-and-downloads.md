# Limit uploads and downloads

A file can take minutes to get through, and it keeps a connection busy for all that time. Limit how many files each caller moves at once:

```ts
import { createReadStream } from "node:fs";
import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { concurrency, defineLimits } from "limitwell";

const limits = defineLimits({ files: concurrency(3) }, { longestWork: { hours: 2 } });

export async function download(userId: string, path: string, response: ServerResponse) {
  const answer = await limits.run({ files: userId }, (held) =>
    pipeline(createReadStream(path), response, { signal: held.signal }),
  );
  if (!answer.ok) response.writeHead(429).end("Three files are on their way already");
}
```

`pipeline` ends when the last byte is through. If the caller leaves before that, it throws, and so does `download`. Catch that in your route, since someone who leaves isn't an error. The place is free again either way.

Check that the file exists before you call `download`. When `pipeline` fails, it closes the connection, so your route can't answer any more.

Without `longestWork`, a file that takes longer than 15 minutes is cut off. If you collect metrics, [give them longer ranges](../reference/metrics.md#buckets) as well.

## Uploads

Limit the size of each file too, or a single upload can fill your disk:

<!-- ts
import { createWriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import { concurrency, defineLimits } from "limitwell";
const limits = defineLimits({ files: concurrency(3) }, { longestWork: { hours: 2 } });
-->
```ts
async function* atMost(bytes: number, body: AsyncIterable<Buffer>) {
  let seen = 0;
  for await (const piece of body) {
    seen += piece.length;
    if (seen > bytes) throw new Error("This file is too large");
    yield piece;
  }
}

export function upload(userId: string, request: IncomingMessage, path: string) {
  return limits.run({ files: userId }, (held) =>
    pipeline(request, (body) => atMost(100_000_000, body), createWriteStream(path), {
      signal: held.signal,
    }),
  );
}
```

If `upload` answers with `ok: false`, nothing of the file was read. Answer with status 429. If an upload is too large or breaks off, `upload` throws. Then delete the half file.

## Limit how much

Count megabytes to limit the amount, and not only the number of files. The size is in the `Content-Length` header:

<!-- ts
import type { IncomingMessage } from "node:http";
import { defineLimits, rate } from "limitwell";
declare const request: IncomingMessage;
export { answer };
-->
```ts
const limits = defineLimits({
  megabytes: rate(1_000, { hours: 1 }, { counts: "megabytes" }),
});

const bytes = Number(request.headers["content-length"] ?? 100_000_000);
const answer = await limits.take({ megabytes: "ada" }, { cost: { megabytes: bytes / 1_000_000 } });
```

A caller can leave the header out, so this counts the largest size that you allow. [A cost is rounded up](../limits/costs.md), so a tiny file counts as a whole megabyte. If most of yours are small, count kilobytes.

## Go further

- [Find connections that went silent](go-to-production.md#connections-that-went-silent), such as those of a phone without network
- [Count tokens or credits](../limits/costs.md) explains costs
