import { expect, it, vi } from "vitest";
import { FollowedBody } from "./followed-body.js";

const bytes = (text: string) => new TextEncoder().encode(text);

/** Hands a body on, and writes down what its follower hears. */
function follow(body: ReadableStream) {
  const heard: string[] = [];
  const followed = new FollowedBody(body, {
    whenMoved: () => heard.push("moved"),
    whenEnded: () => heard.push("ended"),
    whenLeft: () => heard.push("left"),
    whenLost: () => heard.push("lost"),
  });
  const handOn = (init: ResponseInit = {}) => followed.handOn(init);
  return { followed, heard, handOn };
}

/** As a source that has everything there gives it. */
function sourceOf(...pieces: readonly unknown[]): ReadableStream {
  return new ReadableStream({
    start(stream) {
      for (const piece of pieces) stream.enqueue(piece);
      stream.close();
    },
  });
}

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

const untilHeard = async (heard: readonly string[], what: string) => {
  while (!heard.includes(what)) await new Promise((resolve) => setImmediate(resolve));
};

it.each([
  { what: "nothing", pieces: [], body: "" },
  { what: "one piece", pieces: [bytes("ab")], body: "ab" },
  { what: "two pieces", pieces: [bytes("a"), bytes("b")], body: "ab" },
  { what: "a few pieces", pieces: [bytes("a"), bytes("b"), bytes("c")], body: "abc" },
  { what: "many pieces", pieces: Array.from("abcdefgh", bytes), body: "abcdefgh" },
])("hands on $what whole, with status and headers", async ({ pieces, body }) => {
  const { heard, handOn } = follow(sourceOf(...pieces));
  const answer = await handOn({ status: 201, headers: { "x-is": "kept" } });
  expect([answer.status, answer.headers.get("x-is"), await answer.text()]).toEqual([
    201,
    "kept",
    body,
  ]);
  expect(new Set(heard.filter((one) => one !== "moved"))).toEqual(new Set(["ended"]));
});

it("reads no further than its reader, however much there is", async () => {
  let given = 0;
  const endless = new ReadableStream(
    {
      pull(stream) {
        given += 1;
        stream.enqueue(bytes("a"));
      },
    },
    { highWaterMark: 0 },
  );
  const { heard, handOn } = follow(endless);
  const reader = (await handOn()).body?.getReader();
  for (let read = 0; read < 4; read += 1) await reader?.read();
  await turns(50);
  expect(given).toBe(5);
  expect(heard).toEqual(["moved"]);
  await reader?.cancel();
  expect(heard).toEqual(["moved", "left", "lost"]);
});

it("hands an error of the source to its reader, and has ended", async () => {
  let given = 0;
  const broken = new ReadableStream({
    pull(stream) {
      given += 1;
      if (given < 6) stream.enqueue(bytes("a"));
      else stream.error(new Error("the disk is gone"));
    },
  });
  const { heard, handOn } = follow(broken);
  await expect((await handOn()).text()).rejects.toThrow("the disk is gone");
  expect(heard.at(-1)).toBe("ended");
});

it("keeps an error of the source for its reader, however late that comes", async () => {
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  let stream: ReadableStreamDefaultController | undefined;
  const { handOn } = follow(
    new ReadableStream({
      start: (controller) => {
        stream = controller;
      },
    }),
  );
  const answer = await handOn();
  stream?.error(new Error("the disk is gone"));
  await turns(5);
  process.off("unhandledRejection", note);
  expect(unhandled).toEqual([]);
  await expect(answer.text()).rejects.toThrow("the disk is gone");
});

it("ends for a reader who still waits when somebody else says that the caller has left", async () => {
  const { followed, handOn } = follow(new ReadableStream());
  const reader = (await handOn()).body?.getReader();
  const reading = reader?.read();
  await followed.leave();
  expect(await reading).toMatchObject({ done: true });
});

it("knows that a source has ended which stops soon after its reader has left", async () => {
  let stream: ReadableStreamDefaultController | undefined;
  const { followed, heard } = follow(
    new ReadableStream({
      start: (controller) => {
        stream = controller;
      },
    }),
  );
  const left = followed.leave();
  stream?.enqueue(bytes("a last piece"));
  stream?.close();
  await left;
  expect(heard).toEqual(["left", "ended"]);
});

it("cancels a source that goes on, and says that nobody saw its end", async () => {
  const cancelled: unknown[] = [];
  const { handOn, heard } = follow(
    new ReadableStream({ cancel: (reason) => void cancelled.push(reason) }),
  );
  await (await handOn()).body?.cancel("gone");
  expect([heard, cancelled]).toEqual([["left", "lost"], ["gone"]]);
});

it("lets others work while it waits for a source that never lacks a piece", async () => {
  const { followed, heard } = follow(
    new ReadableStream({ pull: (stream) => stream.enqueue(bytes("a")) }),
  );
  let turns = 0;
  const count = setInterval(() => {
    turns += 1;
  }, 1);
  await followed.leave();
  clearInterval(count);
  expect(heard).toEqual(["left", "lost"]);
  expect(turns).toBeGreaterThan(2);
});

it("sends nothing more to a connection that has gone before anybody reads", async () => {
  const { followed, heard, handOn } = follow(new ReadableStream());
  const answering = handOn();
  void followed.leave();
  expect(await (await answering).text()).toBe("");
  await untilHeard(heard, "lost");
  expect(heard).toEqual(["left", "lost"]);
});

it("stops the source of an answer that nobody has begun to read after 30 seconds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { heard, handOn } = follow(new ReadableStream());
    const unread = await handOn();
    const { heard: ofRead, handOn: handOnRead } = follow(new ReadableStream());
    const reading = (await handOnRead()).body?.getReader().read();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect([heard, ofRead]).toEqual([["left", "lost"], []]);
    // Whoever comes that late learns that something is missing.
    await expect(unread.text()).rejects.toThrow("Nobody has read this answer");
    expect(await Promise.race([reading, "still waits"])).toBe("still waits");
  } finally {
    vi.useRealTimers();
  }
});
