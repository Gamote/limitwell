import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Client } from "pg";

/** A server that runs for one file of tests, or one that is there already. */
export interface PostgresServer {
  readonly address: Address;
  close(): Promise<void>;
}

export interface Address {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

const IMAGE = "postgres:18";

/**
 * Beside the server, the shell waits for the end of the tests and then ends it: the system closes a pipe when the process
 * at its other end is gone, however that one ended.
 */
const START = 'docker-entrypoint.sh postgres "$@" & cat >/dev/null; kill -QUIT $!; wait';

/** Nothing here outlives the tests, so nobody waits for the disk. */
const SETTINGS = ["-c", "fsync=off", "-c", "full_page_writes=off", "-c", "max_connections=300"];

/**
 * What `LIMITWELL_POSTGRES_URL` names, or else a server of its own, from the official image. Each time the database is
 * new and empty.
 */
export async function startServer(): Promise<PostgresServer> {
  const named = process.env["LIMITWELL_POSTGRES_URL"];
  const started = named ? undefined : await startContainer();
  const admin = started?.address ?? readAddress(named ?? "");
  const database = `limitwell_${randomUUID().replaceAll("-", "")}`;
  // The other template may be in use, by somebody else who makes a database of it at this moment.
  await askOnce(admin, `CREATE DATABASE ${database} TEMPLATE template0`);
  return {
    address: { ...admin, database },
    close: async () => {
      if (started !== undefined) await started.close();
      else await askOnce(admin, `DROP DATABASE ${database} WITH (FORCE)`);
    },
  };
}

/** Over a connection of its own. */
export async function askOnce(address: Address, sql: string) {
  const client = new Client(address);
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

function readAddress(url: string): Address {
  const { hostname, port, username, password, pathname } = new URL(url);
  return {
    host: hostname,
    port: Number(port || 5432),
    user: decodeURIComponent(username),
    password: decodeURIComponent(password),
    database: pathname.slice(1) || "postgres",
  };
}

async function startContainer(): Promise<PostgresServer> {
  const name = `limitwell-test-${randomUUID()}`;
  const password = randomUUID();
  const options = ["--rm", "-i", "--name", name, "-p", "127.0.0.1::5432", "--entrypoint", "sh"];
  const environment = ["-e", `POSTGRES_PASSWORD=${password}`];
  const server = spawn(
    "docker",
    ["run", ...options, ...environment, IMAGE, "-c", START, "sh", ...SETTINGS],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await untilReady(server);
  const [port = ""] = await run("docker", ["port", name, "5432"]);
  const user = "postgres";
  return {
    address: {
      host: "127.0.0.1",
      port: Number(port.split(":").at(-1)),
      user,
      password,
      database: user,
    },
    close: async () => {
      const ended = once(server, "exit");
      server.stdin?.end();
      await ended;
    },
  };
}

async function run(command: string, args: readonly string[]): Promise<readonly string[]> {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    said += text;
  });
  await once(child, "close");
  return said.trim().split("\n");
}

/** It starts twice: first for itself, to set up its data, and nobody can connect to it then. */
const IS_READY = /init process complete[\s\S]*ready to accept connections/;

function untilReady(server: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let said = "";
    const fail = (reason: string) =>
      reject(
        new Error(
          `These tests ask a real Postgres, and start one with Docker. Start Docker, or name a server in LIMITWELL_POSTGRES_URL, such as postgres://postgres:secret@localhost:5432/postgres. All other tests run without it (${reason})`,
        ),
      );
    for (const stream of [server.stdout, server.stderr])
      stream?.setEncoding("utf8").on("data", (text: string) => {
        if (IS_READY.test(said)) return;
        said += text;
        if (IS_READY.test(said)) resolve();
      });
    server.once("error", ({ message }) => fail(message));
    server.once("exit", () => fail(said.trim().split("\n").at(-1) ?? "no word"));
  });
}
