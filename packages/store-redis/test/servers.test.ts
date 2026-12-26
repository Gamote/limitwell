import { spawn } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { dirname } from "node:path";
import { describe, expect, it, onTestFailed, vi } from "vitest";
import { programs } from "./servers.ts";

const HELPER = new URL("./servers.ts", import.meta.url).href;

/** Starts the server with this place among `programs`, says where it is, and never closes it. */
const FORGETS_SERVER = `
const { programs, startServer } = await import(process.argv[1]);
const { socket } = await startServer(programs[process.argv[2]]);
process.stdout.write(socket);
process.stdin.on("end", () => process.exit()).resume();
`;

function answers(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = connect(socket, () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", () => resolve(false));
  });
}

describe.each(programs.map(({ name }, place) => ({ name, place })))("$name", ({ place }) => {
  it.each([
    { how: "SIGTERM", end: (pid: number) => process.kill(pid, "SIGTERM") },
    { how: "SIGKILL", end: (pid: number) => process.kill(pid, "SIGKILL") },
    { how: "a terminal that closes", end: (pid: number) => process.kill(-pid, "SIGHUP") },
  ])(
    "ends with the process that has started it, also when that one ends by $how",
    async ({ end }) => {
      const args = ["--input-type=module", "--eval", FORGETS_SERVER, HELPER, String(place)];
      // In a group of its own, as the programs of a terminal are.
      const starter = spawn(process.execPath, args, {
        stdio: ["pipe", "pipe", "inherit"],
        detached: true,
      });
      const pid = starter.pid as number;
      onTestFailed(() => void process.kill(-pid, "SIGKILL"));
      const [said] = await once(starter.stdout, "data");
      const socket = String(said);
      expect(await answers(socket)).toBe(true);
      end(pid);
      await vi.waitUntil(async () => !(await answers(socket)), { timeout: 50_000, interval: 10 });
      await rm(dirname(socket), { recursive: true });
    },
  );
});
