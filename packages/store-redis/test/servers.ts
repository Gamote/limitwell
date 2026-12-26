import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import type { Writable } from "node:stream";
import { Redis } from "ioredis";

/** A server that is installed here. */
export interface Program {
  /** Such as "redis 8.2.1". */
  readonly name: string;
  readonly path: string;
}

/** A server that runs for one test, or for one file. */
export interface RedisServer {
  /** Clients connect to this file. Nobody else can take it, as it happens with a port. */
  readonly socket: string;
  /** Sends one command over a connection of its own. */
  send(command: string, ...values: string[]): Promise<unknown>;
  /** Starts it again, empty. */
  start(): Promise<void>;
  /** Ends it at once, as a crash would. */
  kill(): Promise<void>;
  /** It keeps its connections and answers nothing. */
  freeze(): void;
  thaw(): void;
  /** Ends it for good. */
  close(): Promise<void>;
}

/** In this order, since Valkey also installs itself under the name of Redis, as a link. */
const PROGRAMS = ["valkey-server", "redis-server"];

/**
 * Becomes the server, under the same process id. Beside it, a second shell waits for the end of the tests and then ends
 * the server: the system closes a pipe when the process at its other end is gone, however that one ended. A terminal
 * that closes would end this shell and not Redis. So the trap stands before the `&`: the shell ignores the signal from
 * its first moment on, and Redis sets its own handling when it starts. The shell reads a line when the server has ended
 * before, since the process id can be somebody else's by then.
 */
const START = 'trap "" HUP INT TERM; (read -r _ || kill -9 $$) <&3 >/dev/null & exec "$0" "$@"';

/** What `LIMITWELL_REDIS_SERVERS` names, or else every one in the `PATH`. */
export const programs = findPrograms();

function findPrograms(): readonly Program[] {
  const { LIMITWELL_REDIS_SERVERS: named, PATH = "" } = process.env;
  const paths = named
    ? named.split(delimiter)
    : PROGRAMS.flatMap(
        (program) =>
          PATH.split(delimiter)
            .map((folder) => join(folder, program))
            .find((path) => existsSync(path)) ?? [],
      );
  if (paths.length === 0)
    throw new Error(
      "These tests ask a real Redis, and none is installed. Install one: `brew install redis` on macOS, `apt install redis-server` on Debian and Ubuntu. Or name servers in LIMITWELL_REDIS_SERVERS. All other tests run without it",
    );
  const isSame = (one: string, other: string) => realpathSync(one) === realpathSync(other);
  const once = paths.filter((path, i) => !paths.slice(0, i).some((known) => isSame(known, path)));
  return once.map((path) => {
    const version = /v=([\d.]+)/.exec(execFileSync(path, ["--version"], { encoding: "utf8" }))?.[1];
    return { name: `${basename(path).replace("-server", "")} ${version}`, path };
  });
}

export async function startServer(
  { path }: Program,
  settings: readonly string[] = [],
): Promise<RedisServer> {
  const folder = await mkdtemp(join(tmpdir(), "limitwell-"));
  const socket = join(folder, "redis.sock");
  const inMemory = ["--save", "", "--appendonly", "no"];
  const args = ["--port", "0", "--unixsocket", socket, "--dir", folder, ...inMemory, ...settings];
  let running: ChildProcess | undefined;

  const kill = async (): Promise<void> => {
    const server = running;
    running = undefined;
    if (server === undefined || server.exitCode !== null) return;
    const ended = once(server, "exit");
    server.kill("SIGKILL");
    await ended;
  };
  const start = async (): Promise<void> => {
    const server = spawn("sh", ["-c", START, path, ...args], {
      stdio: ["ignore", "pipe", "ignore", "pipe"],
    });
    running = server;
    server.once("exit", () => (server.stdio[3] as Writable).end("\n"));
    await untilReady(server, `${path} ${args.join(" ")}`);
  };
  await start();
  return {
    socket,
    send: async (command, ...values) => {
      const client = new Redis(socket);
      try {
        return await client.call(command, ...values);
      } finally {
        client.disconnect();
      }
    },
    start,
    kill,
    freeze: () => running?.kill("SIGSTOP"),
    thaw: () => running?.kill("SIGCONT"),
    close: async () => {
      await kill();
      await rm(folder, { recursive: true });
    },
  };
}

const page = join(import.meta.dirname, "../../../docs/reference/redis.md");

/** Read from the documentation, so that what a reader copies is what the tests have. */
const RIGHTS = /^ACL SETUSER .* -@all (.+)$/m.exec(readFileSync(page, "utf8"))?.[1] ?? "";

export const USER = { username: "app", password: "secret" };

/** The values of `ACL` that let a user do for one app what Limitwell does, with more rights or without one. */
export function setUser(
  app: string,
  { username = USER.username, more = "", without = "" } = {},
): string[] {
  const rights = `${RIGHTS} ${more}`
    .split(" ")
    .filter((right) => right !== "" && right !== without);
  return ["SETUSER", username, "on", `>${USER.password}`, `~{${app}}:*`, "-@all", ...rights];
}

/** It says so itself, so no test has to ask again and again. */
function untilReady(server: ChildProcess, command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let said = "";
    server.stdout?.setEncoding("utf8").on("data", (text: string) => {
      if (!/ready to accept connections/i.test(said)) said += text;
      if (/ready to accept connections/i.test(said)) resolve();
    });
    server.once("error", reject);
    server.once("exit", () => reject(new Error(`${command} doesn't start:\n${said}`)));
  });
}
