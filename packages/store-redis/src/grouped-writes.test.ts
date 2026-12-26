import { nextTick } from "node:process";
import { Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { GroupedWrites } from "./grouped-writes.ts";

/** A stream that notes what was written in one step. */
function openStream() {
  const written: string[][] = [];
  const stream = new Writable({
    decodeStrings: false,
    write: (text, _encoding, done) => {
      written.push([text]);
      done();
    },
    writev: (chunks, done) => {
      written.push(chunks.map(({ chunk }) => chunk));
      done();
    },
  });
  return { stream, written };
}

/** Long enough for all that is only waiting for the code that runs now, and still the same turn. */
function nextStep(): Promise<void> {
  return new Promise((resolve) => nextTick(resolve));
}

function numbered(from: number, to: number): string[] {
  return Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
}

describe("the commands of one turn", () => {
  it("leave together at its end, in each turn anew", async () => {
    const { stream, written } = openStream();
    const writes = new GroupedWrites();
    for (const turn of [["a", "b", "c"], ["d"], ["e", "f"]]) {
      written.length = 0;
      for (const text of turn) {
        writes.beforeWrite(stream);
        stream.write(text);
        await nextStep();
        expect(written).toEqual([]);
      }
      await setImmediate();
      expect(written).toEqual([turn]);
    }
  });

  it("don't wait for more than 16, in each turn anew", async () => {
    const { stream, written } = openStream();
    const writes = new GroupedWrites();
    for (let turn = 0; turn < 2; turn++) {
      written.length = 0;
      for (const text of numbered(1, 40)) {
        writes.beforeWrite(stream);
        stream.write(text);
      }
      expect(written).toEqual([numbered(1, 16), numbered(17, 32)]);
      await setImmediate();
      expect(written).toEqual([numbered(1, 16), numbered(17, 32), numbered(33, 40)]);
    }
  });

  it("are let go in the stream that held them, also when the client has another one", async () => {
    const before = openStream();
    const now = openStream();
    const writes = new GroupedWrites();
    writes.beforeWrite(before.stream);
    before.stream.write("a");
    for (const text of numbered(1, 20)) {
      writes.beforeWrite(now.stream);
      now.stream.write(text);
    }
    await setImmediate();
    expect(before.written).toEqual([["a"]]);
    expect(now.written.flat()).toEqual(numbered(1, 20));
    writes.beforeWrite(now.stream);
    now.stream.write("next");
    await setImmediate();
    expect(now.written.at(-1)).toEqual(["next"]);
  });

  it("do no harm when their stream is gone before the end", async () => {
    const { stream, written } = openStream();
    const next = openStream();
    const writes = new GroupedWrites();
    writes.beforeWrite(stream);
    stream.write("lost");
    stream.destroy();
    await setImmediate();
    expect(written).toEqual([]);
    writes.beforeWrite(next.stream);
    next.stream.write("a");
    await setImmediate();
    expect(next.written).toEqual([["a"]]);
  });

  it.each([
    { what: "a client without a stream", stream: undefined },
    { what: "one that can't hold back", stream: { cork: () => {} } },
    { what: "something else by that name", stream: "tcp" },
  ])("aren't held back for $what", ({ stream }) => {
    expect(() => new GroupedWrites().beforeWrite(stream)).not.toThrow();
  });
});
