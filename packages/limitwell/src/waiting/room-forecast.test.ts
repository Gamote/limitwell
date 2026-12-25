import { describe, expect, it } from "vitest";
import { LimitKind } from "../limits/limit.js";
import type { StoreLimit, StoreLimitAnswer } from "../stores/store.js";
import { RoomForecast } from "./room-forecast.js";

const limit: StoreLimit = {
  kind: LimitKind.RATE,
  limiter: "app",
  name: "tokens",
  key: "tokens",
  units: 10,
  size: 100,
  microsecondsPerUnit: 1000,
  countsForMs: 0,
  groupMs: 0,
  tellFrees: false,
  enforced: true,
};

describe("the forecast of a rate at a pace", () => {
  const answer = (left: number): StoreLimitAnswer => ({
    room: left >= 10,
    charged: false,
    left,
    fullAgainMs: 100 - left,
    mark: "",
  });

  it("come at this moment for all who fit", () => {
    const forecast = new RoomForecast();
    forecast.hear(answer(30), limit, true, 5000);
    const entries = forecast.entries(limit, 5000);
    entries.add(10);
    expect(entries.timeFor(10)).toBe(5000);
  });

  it("come one after the other from this moment on when everything has been free for long", () => {
    const forecast = new RoomForecast();
    forecast.hear(answer(30), limit, true, 5000);
    // 100 are free. The other 200 take a fifth of a second.
    const entries = forecast.entries(limit, 9000);
    entries.add(100);
    expect(entries.timeFor(200)).toBe(9200);
  });
});

describe("the forecast of a rate that counts exactly", () => {
  /** 10 units in 10 seconds, kept in groups of 100 ms. */
  const exact: StoreLimit = {
    ...limit,
    units: 4,
    size: 10,
    microsecondsPerUnit: 1_000_000,
    countsForMs: 10_000,
    groupMs: 100,
    tellFrees: true,
  };
  const noRoom = { room: false, charged: false, left: 0, fullAgainMs: 0, mark: "" };
  const gotIn = { ...noRoom, room: true, charged: true };
  const timesFor = (forecast: RoomForecast, now: number, ...units: readonly number[]) =>
    units.map((many) => forecast.entries(exact, now).timeFor(many));

  it("takes in what has been charged since, and leaves out what is over", () => {
    const forecast = new RoomForecast();
    forecast.hear(
      {
        ...noRoom,
        frees: [
          [1000, 4],
          [2000, 6],
        ],
      },
      exact,
      true,
      1000,
    );
    // The four that have come free are taken, and all is free again a little before the end of their group.
    forecast.hear({ ...gotIn, fullAgainMs: 10_050 }, exact, true, 2000);
    expect(forecast.isKnown).toBe(true);
    expect(timesFor(forecast, 2000, 6, 7)).toEqual([3000, 12_050]);
  });

  it("lets one pass after the other after a pause, whoever else asks meanwhile and once the first has got in", () => {
    const forecast = new RoomForecast();
    const paused = { ...noRoom, waitMs: 5000, frees: [] };
    forecast.hear(paused, exact, true, 1000);
    forecast.hear(paused, { ...exact, units: 1 }, false, 1000);
    expect(timesFor(forecast, 1000, 4)).toEqual([6000]);
    forecast.hear({ ...gotIn, fullAgainMs: 10_000 }, exact, true, 6000);
    expect(timesFor(forecast, 6000, 4)).toEqual([10_000]);
  });
});
