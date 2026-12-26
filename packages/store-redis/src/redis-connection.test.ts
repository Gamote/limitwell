import { setImmediate } from "node:timers/promises";
import { NoConnection } from "limitwell/store";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type RedisClient, RedisConnection } from "./redis-connection.ts";

function openConnection(client: RedisClient): RedisConnection {
  return new RedisConnection(client, "{shop}:1:");
}

function failsWith(error: unknown): RedisClient {
  return () => Promise.reject(error);
}

const fail = () => Promise.reject(new Error("nothing is sent here"));

function createCall() {
  const controller = new AbortController();
  return { signal: controller.signal, abort: () => controller.abort() };
}

const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

describe("a connection to Redis", () => {
  it.each([
    { what: "an error of the network", error: refused, isLost: true },
    {
      what: "an error of the network that names its command",
      error: Object.assign(new Error("reset"), { code: "ECONNRESET", command: { name: "get" } }),
      isLost: true,
    },
    { what: "what the function throws for it", error: new NoConnection("gone"), isLost: true },
    { what: "an answer of Redis", error: new Error("OOM command not allowed"), isLost: false },
    { what: "a word that sounds like it", error: new Error("ERR closed for now"), isLost: false },
    { what: "something that is no error", error: undefined, isLost: false },
  ])("is lost or not: $what", async ({ error, isLost }) => {
    const sent = openConnection(failsWith(error)).send(["get", "a"]);
    const failure = await sent.catch((thrown: unknown) => thrown);
    expect(failure instanceof NoConnection).toBe(isLost);
  });

  it("hands on which command failed and why, and never with what", async () => {
    class ReplyError extends Error {
      override readonly name = "ReplyError";
      readonly command = { name: "auth", args: ["hunter2"] };
    }
    const error = new ReplyError("WRONGPASS invalid password");
    const sent = openConnection(failsWith(error)).send(["get", "a"]);
    const failure = await sent.catch((thrown: unknown) => thrown);
    expect(failure).toBeInstanceOf(Error);
    const { message, stack } = error;
    expect(failure).toMatchObject({ name: "ReplyError", message, stack });
    expect(failure).toHaveProperty("command", { name: "auth" });
    // The app may hold the same error.
    expect(error.command.args).toEqual(["hunter2"]);
  });

  it.each([
    { what: "a function", client: () => "PONG" },
    { what: "an object with call", client: { call: () => "PONG" } },
    { what: "an object with sendCommand", client: { sendCommand: () => "PONG" } },
  ])("takes an answer without a promise from $what", async ({ client }) => {
    const connection = openConnection(client as never);
    expect(await connection.send(["ping"])).toBe("PONG");
  });

  it.each([
    { what: "ioredis", show: () => ({ stream: {} }) },
    {
      what: "node-redis",
      show: () => ({ socketEpoch: Math.random() }),
    },
  ])("has another number for each connection of the client: $what", ({ show }) => {
    const client = { call: () => Promise.resolve("PONG"), ...show() };
    const connection = openConnection(client);
    const first = connection.current;
    expect(connection.current).toBe(first);
    Object.assign(client, show());
    expect(connection.current).not.toBe(first);
    // The socket itself would stay in memory with whatever remembers over which connection it was asked.
    expect(typeof connection.current).toBe("number");
  });

  it("has no number when a function sends the commands", () => {
    expect(openConnection(async () => "PONG").current).toBeUndefined();
  });

  it("says why it was lost, also when the function throws at once", async () => {
    const connection = openConnection(() => {
      throw refused;
    });
    await expect(connection.send(["get", "a"])).rejects.toBeInstanceOf(NoConnection);
  });

  it("says why it was lost", async () => {
    const sent = openConnection(failsWith(refused)).send(["get", "a"]);
    await expect(sent).rejects.toMatchObject({ message: refused.message, cause: refused });
  });

  it("says why it was lost, also when Node has tried several addresses", async () => {
    const none = Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });
    const sent = openConnection(failsWith(none)).send(["get", "a"]);
    await expect(sent).rejects.toThrow("ECONNREFUSED");
  });

  it("says what to do when it asks a single server of a cluster", async () => {
    const message = "MOVED 3999 127.0.0.1:6381";
    const sent = openConnection(failsWith(new Error(message))).send(["eval"]);
    await expect(sent).rejects.toThrow("Pass the client for the whole cluster");
    await expect(sent).rejects.toThrow(message);
  });

  it.each([
    { from: "a server of a cluster", message: "CLUSTERDOWN The cluster is down" },
    { from: "a server of a cluster", message: "TRYAGAIN Multiple keys request during rehashing" },
    { from: "a cluster client", message: "CLUSTERDOWN The cluster is down" },
    { from: "a cluster client", message: "TRYAGAIN Multiple keys request during rehashing" },
    { from: "a cluster client", message: "MOVED 3999 127.0.0.1:6381" },
    { from: "a cluster client", message: "READONLY You can't write against a read only replica." },
  ])("is lost for a while when $from says: $message", async ({ from, message }) => {
    const call = () => Promise.reject(new Error(message));
    const slots = Array(16_384).fill({ master: { client: { isReady: true } } });
    const client = from === "a cluster client" ? { call, slots } : { call };
    await expect(openConnection(client).send(["eval"])).rejects.toBeInstanceOf(NoConnection);
  });

  it("isn't lost before it was there, when the client keeps no commands", async () => {
    const client = {
      status: "connecting",
      call: () => Promise.reject(new Error("Stream isn't writeable")),
    };
    const connection = openConnection(client);
    await expect(connection.send(["get", "a"])).rejects.not.toBeInstanceOf(NoConnection);
    client.status = "ready";
    await expect(connection.send(["get", "a"])).rejects.not.toBeInstanceOf(NoConnection);
    client.status = "reconnecting";
    await expect(connection.send(["get", "a"])).rejects.toBeInstanceOf(NoConnection);
  });

  it.each([
    { away: { status: "connecting" }, until: "it is connected", ready: { status: "ready" } },
    { away: { isReady: false }, until: "it is connected", ready: { isReady: true } },
    // node-redis hands on the first answers a little before it says so.
    { away: { isReady: false }, until: "its first answer comes" },
    { away: { status: "wrapped" }, until: "its first command fails", failure: refused },
  ])(
    "keeps no more commands once somebody has waited in vain, until $until: $away",
    async ({ away, ready, failure }) => {
      const sent: string[] = [];
      const answers = Promise.withResolvers<void>();
      const call = async (command: string) => {
        sent.push(command);
        await answers.promise;
      };
      const client = { ...away, call };
      const connection = openConnection(client);
      const { signal, abort } = createCall();
      const first = connection.send(["first"], undefined, undefined, { signal });
      abort();
      await expect(connection.send(["too late"])).rejects.toBeInstanceOf(NoConnection);
      if (ready) Object.assign(client, ready);
      else if (failure) {
        answers.reject(failure);
        await first.catch(() => {});
      } else {
        answers.resolve();
        await first;
      }
      connection.send(["later"]).catch(() => {});
      expect(sent).toEqual(["first", "later"]);
      answers.resolve();
    },
  );

  it("keeps no more commands when it breaks before its first answer", async () => {
    const sent: string[] = [];
    const answers = Promise.withResolvers<void>();
    const sendCommand = async ([name = ""]: string[]) => {
      sent.push(name);
      await answers.promise;
    };
    const client = { isReady: false, sendCommand };
    const connection = openConnection(client);
    const first = connection.send(["first"]);
    client.isReady = true;
    const second = connection.send(["second"]);
    client.isReady = false;
    answers.reject(new Error("Socket closed unexpectedly"));
    const isLost = { status: "rejected", reason: expect.any(NoConnection) };
    expect(await Promise.allSettled([first, second])).toEqual([isLost, isLost]);
    await expect(connection.send(["lost"])).rejects.toBeInstanceOf(NoConnection);
    expect(sent).toEqual(["first", "second"]);
  });

  it.each([
    { away: { status: "connecting" }, ready: { status: "ready" } },
    { away: { isReady: false }, ready: { isReady: true } },
  ])("keeps commands until it is there, and none after a loss: $away", async ({ away, ready }) => {
    const sent: string[] = [];
    const client = {
      ...away,
      sendCommand: async (command: string[]) => sent.push(String(command[0])),
    };
    const connection = openConnection(client);
    await connection.send(["first"]);
    // An answer can be there before the client calls itself connected.
    await connection.send(["second"]);
    Object.assign(client, ready);
    await connection.send(["third"]);
    Object.assign(client, away);
    await expect(connection.send(["lost"])).rejects.toBeInstanceOf(NoConnection);
    Object.assign(client, ready);
    await connection.send(["fourth"]);
    expect(sent).toEqual(["first", "second", "third", "fourth"]);
  });
});

/** A cluster client as ioredis has it, which knows one server and keeps every command unanswered. */
function openCluster() {
  const sent: string[] = [];
  const waiting: { resolve(said: unknown): void; reject(error: Error): void }[] = [];
  const nodes = [1, 2].map((port) => ({
    options: { host: "::1", port },
    status: "ready",
    stream: {},
  }));
  const client = {
    slots: [] as string[][],
    nodes: () => nodes,
    refreshSlotsCache: (whenDone: () => void) => {
      sent.push("where is it?");
      whenDone();
    },
    call: (_name: string, script: string) => {
      sent.push(script);
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
  };
  /** Every key is there from now on. */
  const moveTo = (port: 1 | 2) => {
    client.slots = Array(16_384).fill([`::1:${port}`]);
  };
  const show = (port: 1 | 2, status: string) => {
    Object.assign(nodes[port - 1] ?? {}, { status });
  };
  const answerAll = async (error?: Error) => {
    for (const { resolve, reject } of waiting.splice(0)) error ? reject(error) : resolve(1);
    await Promise.resolve();
  };
  return { client, sent, moveTo, show, answerAll };
}

describe("a connection to a cluster", () => {
  /** What the client knows of its servers is renewed, and then a command can connect to the new one. */
  const LOOK = ["where is it?", "return 1"];

  it("is gone with that to our server, and looks for another one with one command at a time", async () => {
    const { client, sent, moveTo, show, answerAll } = openCluster();
    moveTo(1);
    const connection = openConnection(client);
    void connection.send(["eval", "FIRST"]);
    await answerAll();
    show(1, "reconnecting");
    const ask = async () => {
      for (let i = 0; i < 3; i++)
        await expect(connection.send(["eval", "LOST"])).rejects.toBeInstanceOf(NoConnection);
    };
    await ask();
    expect(sent).toEqual(["FIRST", ...LOOK]);
    await answerAll();
    await ask();
    expect(sent).toEqual(["FIRST", ...LOOK, ...LOOK]);
    await answerAll(refused);
    await ask();
    expect(sent).toEqual(["FIRST", ...LOOK, ...LOOK, ...LOOK]);
    moveTo(2);
    void connection.send(["eval", "LATER"]);
    expect(sent).toEqual(["FIRST", ...LOOK, ...LOOK, ...LOOK, "LATER"]);
  });

  it("doesn't wait for a look that has no end, and lets few of them pile up", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    onTestFinished(() => void vi.useRealTimers());
    const { client, sent, moveTo, show, answerAll } = openCluster();
    moveTo(1);
    const connection = openConnection(client);
    void connection.send(["eval", "FIRST"]);
    show(1, "reconnecting");
    const countLooks = async (seconds: number) => {
      sent.length = 0;
      for (let i = 0; i < 2 * seconds; i++) {
        await expect(connection.send(["eval", "LOST"])).rejects.toBeInstanceOf(NoConnection);
        vi.advanceTimersByTime(500);
      }
      return sent.length / LOOK.length;
    };
    // At once, and then after 2, 2.5 and 3 seconds.
    expect(await countLooks(10)).toBe(4);
    expect(await countLooks(3600)).toBeLessThan(150);
    await answerAll();
    expect(await countLooks(10)).toBe(4);
  });

  it("lets node-redis ask any server which one that is, with a command that names no key", async () => {
    const sent: unknown[][] = [];
    const sendCommand = async (...values: unknown[]) => sent.push(values);
    const server = { isReady: true };
    const slots = Array(16_384).fill({ master: { client: server } });
    const connection = openConnection({ slots, sendCommand });
    await connection.send(["eval", "FIRST"]);
    server.isReady = false;
    await expect(connection.send(["eval", "LOST"])).rejects.toBeInstanceOf(NoConnection);
    expect(sent.slice(1)).toEqual([[undefined, false, ["eval", "return 1", "1", "{shop}:1:"]]]);
  });

  it("looks for another server also when it was never connected to ours", async () => {
    const { client, sent, moveTo, show, answerAll } = openCluster();
    show(1, "wait");
    moveTo(1);
    const said = openConnection(client).send(["eval", "FIRST"]);
    const closed = new Error("Connection is closed.");
    await Promise.all([expect(said).rejects.toBeInstanceOf(NoConnection), answerAll(closed)]);
    expect(sent).toEqual(["FIRST", ...LOOK]);
  });

  it("looks for no other server when ours is there and answers with an error", async () => {
    const { client, sent, moveTo, answerAll } = openCluster();
    moveTo(1);
    const said = openConnection(client).send(["eval", "FIRST"]);
    const full = new Error("OOM command not allowed");
    await Promise.all([expect(said).rejects.toBe(full), answerAll(full)]);
    expect(sent).toEqual(["FIRST"]);
  });

  it("holds back what is written to our server, until the end of the turn", async () => {
    const { client, moveTo } = openCluster();
    const steps: string[] = [];
    const stream = { cork: () => steps.push("held"), uncork: () => steps.push("let go") };
    Object.assign(client.nodes()[1] ?? {}, { stream });
    moveTo(2);
    const connection = openConnection(client);
    for (let i = 0; i < 3; i++) void connection.send(["eval", "ONE"]);
    expect(steps).toEqual(["held"]);
    await setImmediate();
    expect(steps).toEqual(["held", "let go"]);
  });

  it("waits for a new server when our data has moved, also when the old one was lost", async () => {
    const { client, sent, moveTo, show } = openCluster();
    moveTo(1);
    const connection = openConnection(client);
    void connection.send(["eval", "FIRST"]);
    show(2, "wait");
    moveTo(2);
    void connection.send(["eval", "MOVED"]);
    show(2, "ready");
    void connection.send(["eval", "THERE"]);
    expect(sent).toEqual(["FIRST", "MOVED", "THERE"]);
    show(2, "end");
    await expect(connection.send(["eval", "LOST"])).rejects.toBeInstanceOf(NoConnection);
    show(1, "connecting");
    moveTo(1);
    void connection.send(["eval", "FOUND"]);
    expect(sent).toEqual(["FIRST", "MOVED", "THERE", ...LOOK, "FOUND"]);
  });

  it("waits until a server is known, and finds it also once somebody has waited in vain", async () => {
    const { client, sent, moveTo } = openCluster();
    const connection = openConnection(client);
    const { signal, abort } = createCall();
    void connection.send(["eval", "FIRST"], undefined, undefined, { signal });
    abort();
    await expect(connection.send(["eval", "TOO LATE"])).rejects.toBeInstanceOf(NoConnection);
    moveTo(1);
    void connection.send(["eval", "LATER"]);
    expect(sent).toEqual(["FIRST", ...LOOK, "LATER"]);
  });

  it("tells node-redis the key of the app with each command, and that it may write", async () => {
    const sent: unknown[][] = [];
    const sendCommand = async (...values: unknown[]) => sent.push(values);
    const slots = Array(16_384).fill({ master: { client: { isReady: true } } });
    await openConnection({ slots, sendCommand }).send(["eval", "FIRST"]);
    expect(sent).toEqual([["{shop}:1:", false, ["eval", "FIRST"]]]);
  });

  it("is lost for a moment when the client refuses a command before it knows a server", async () => {
    const sendCommand = () => Promise.reject(new Error("The client is offline"));
    const connection = openConnection({ slots: [], sendCommand });
    await expect(connection.send(["eval"])).rejects.toBeInstanceOf(NoConnection);
  });

  it("has a number for each server, and none while no server is known", () => {
    const { client, moveTo } = openCluster();
    const connection = openConnection(client);
    expect(connection.current).toBeUndefined();
    moveTo(1);
    const first = connection.current;
    expect(first).toBeTypeOf("number");
    moveTo(2);
    expect(connection.current).not.toBe(first);
    client.slots = [];
    expect(connection.current).toBeUndefined();
  });

  it("has another number after a move also with node-redis, which counts for each server by itself", () => {
    const [from, to] = [{ socketEpoch: 1 }, { socketEpoch: 1 }];
    const client = { slots: Array(16_384).fill({ master: { client: from } }), sendCommand: fail };
    const connection = openConnection(client);
    const first = connection.current;
    client.slots = Array(16_384).fill({ master: { client: to } });
    expect(connection.current).not.toBe(first);
  });
});
