import { afterEach, describe, expect, it, vi } from "vitest";
import { Calendar } from "./calendar.js";
import { Every } from "./choices.js";
import { DAY_MS } from "./duration.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const at = (text: string) => Date.parse(text);
/** The periods that are counted from a day, or from the usual one. */
const periodsFrom = (calendar: Calendar, now: number, first?: string) =>
  calendar.periodsAt(
    now,
    first === undefined ? undefined : calendar.beginningOn(at(first) / DAY_MS),
  );
const periodsAt = (every: Every, timeZone: string, now: string, first?: string) =>
  periodsFrom(new Calendar(every, timeZone), at(now), first).map((moment) =>
    new Date(moment).toJSON(),
  );

describe("the periods of a quota", () => {
  it.each<[string, Every, string, string, string[]]>([
    [
      "a month in UTC, at its last moment",
      Every.MONTH,
      "UTC",
      "2026-02-28T23:59:59.999Z",
      ["2026-01-01T00", "2026-02-01T00", "2026-03-01T00", "2026-04-01T00"],
    ],
    [
      "a month in UTC, at its first moment",
      Every.MONTH,
      "UTC",
      "2026-03-01T00:00:00.000Z",
      ["2026-02-01T00", "2026-03-01T00", "2026-04-01T00", "2026-05-01T00"],
    ],
    [
      "a month at the end of a year",
      Every.MONTH,
      "America/New_York",
      "2027-01-01T04:59:59Z",
      ["2026-11-01T04", "2026-12-01T05", "2027-01-01T05", "2027-02-01T05"],
    ],
    [
      "a week, on a Sunday",
      Every.WEEK,
      "Asia/Kathmandu",
      "2026-12-20T18:00:00Z",
      ["2026-12-06T18:15", "2026-12-13T18:15", "2026-12-20T18:15", "2026-12-27T18:15"],
    ],
    [
      "a leap year",
      Every.YEAR,
      "Pacific/Kiritimati",
      "2028-06-01T00:00:00Z",
      ["2026-12-31T10", "2027-12-31T10", "2028-12-31T10", "2029-12-31T10"],
    ],
    [
      "a day of 23 hours",
      Every.DAY,
      "Europe/Berlin",
      "2026-03-29T12:00:00Z",
      ["2026-03-27T23", "2026-03-28T23", "2026-03-29T22", "2026-03-30T22"],
    ],
    [
      "a day of 25 hours",
      Every.DAY,
      "Europe/Berlin",
      "2026-10-25T12:00:00Z",
      ["2026-10-23T22", "2026-10-24T22", "2026-10-25T23", "2026-10-26T23"],
    ],
    [
      "a day whose midnight the clocks skip",
      Every.DAY,
      "America/Havana",
      "2026-03-08T12:00:00Z",
      ["2026-03-07T05", "2026-03-08T05", "2026-03-09T04", "2026-03-10T04"],
    ],
  ])("are those of the calendar: %s", (_, every, timeZone, now, begin) => {
    const found = periodsAt(every, timeZone, now);
    expect(found.map((moment, i) => moment?.slice(0, begin[i]?.length))).toEqual(begin);
  });

  it.each<[string, Every, string, string, string, string[]]>([
    [
      "the 31st, in months without one",
      Every.MONTH,
      "UTC",
      "2025-08-31",
      "2026-02-28T00:00:00Z",
      ["2026-01-31T00", "2026-02-28T00", "2026-03-31T00", "2026-04-30T00"],
    ],
    [
      "the last moment before the 31st",
      Every.MONTH,
      "UTC",
      "2025-08-31",
      "2026-01-30T23:59:59.999Z",
      ["2025-11-30T00", "2025-12-31T00", "2026-01-31T00", "2026-02-28T00"],
    ],
    [
      "a month from a day that is still to come",
      Every.MONTH,
      "UTC",
      "2027-03-15",
      "2026-01-10T00:00:00Z",
      ["2025-11-15T00", "2025-12-15T00", "2026-01-15T00", "2026-02-15T00"],
    ],
    [
      "February 29, in years without one",
      Every.YEAR,
      "UTC",
      "2024-02-29",
      "2027-02-28T00:00:00Z",
      ["2026-02-28T00", "2027-02-28T00", "2028-02-29T00", "2029-02-28T00"],
    ],
    [
      "a year from the last day of one",
      Every.YEAR,
      "Asia/Kathmandu",
      "2020-12-31",
      "2026-12-30T18:14:59Z",
      ["2024-12-30T18:15", "2025-12-30T18:15", "2026-12-30T18:15", "2027-12-30T18:15"],
    ],
    [
      "a week from a Thursday, over the end of a year",
      Every.WEEK,
      "Europe/Berlin",
      "2026-02-05",
      "2026-12-31T12:00:00Z",
      ["2026-12-23T23", "2026-12-30T23", "2027-01-06T23", "2027-01-13T23"],
    ],
    [
      "a week from a day that is still to come",
      Every.WEEK,
      "UTC",
      "2027-01-05",
      "2026-12-31T12:00:00Z",
      ["2026-12-22T00", "2026-12-29T00", "2027-01-05T00", "2027-01-12T00"],
    ],
    [
      "a day whose midnight the clocks skip",
      Every.YEAR,
      "America/Santiago",
      "2020-09-06",
      "2026-10-01T00:00:00Z",
      ["2025-09-06T04", "2026-09-06T04", "2027-09-06T03", "2028-09-06T03"],
    ],
    [
      "a day with two midnights",
      Every.YEAR,
      "America/Havana",
      "2020-11-01",
      "2026-11-01T04:30:00Z",
      ["2025-11-01T04", "2026-11-01T04", "2027-11-01T04", "2028-11-01T04"],
    ],
    [
      "a day that was left out where the date line moved",
      Every.MONTH,
      "Pacific/Apia",
      "2011-10-30",
      "2011-12-31T00:00:00Z",
      ["2011-11-30T10", "2011-12-30T10", "2012-01-29T10", "2012-02-28T10"],
    ],
  ])("can begin on any day: %s", (_, every, timeZone, first, now, begin) => {
    const found = periodsAt(every, timeZone, now, first);
    expect(found.map((moment, i) => moment?.slice(0, begin[i]?.length))).toEqual(begin);
  });

  it("follow each other without a gap from any day of the month, and the 31st comes back", () => {
    const months = new Calendar(Every.MONTH, "UTC");
    for (let first = 1; first <= 31; first++) {
      const beginning = `${first}`;
      let [before, now] = months.periodsAt(at("2024-01-31T12:00:00Z"), beginning);
      for (let i = 0; i < 60; i++) {
        const [earlier, begun, next, end] = months.periodsAt(now, beginning);
        expect([earlier, begun]).toEqual([before, now]);
        const [date, after] = [new Date(begun), new Date(next)];
        const inMonth = (of: Date) =>
          new Date(Date.UTC(of.getUTCFullYear(), of.getUTCMonth() + 1, 0));
        expect(date.getUTCDate()).toBe(Math.min(first, inMonth(date).getUTCDate()));
        expect((after.getUTCMonth() + 12 - date.getUTCMonth()) % 12).toBe(1);
        expect(months.periodsAt(next - 1, beginning)).toEqual([earlier, begun, next, end]);
        [before, now] = [begun, next];
      }
    }
  });

  it.each([Every.WEEK, Every.MONTH, Every.YEAR])(
    "are those of each day, whoever asked before: %s",
    (every) => {
      const shared = new Calendar(every, "UTC");
      const now = at("2026-06-10T12:00:00Z");
      const beginnings = ["2025-01-31", "2025-03-31", "2025-04-01", "2025-04-30", undefined];
      const alone = beginnings.map((first) => periodsFrom(new Calendar(every, "UTC"), now, first));
      for (let i = 0; i < 2; i++)
        expect(beginnings.map((first) => periodsFrom(shared, now, first))).toEqual(alone);
    },
  );

  it("are worked out once for all who begin on the same day of the month", () => {
    const ask = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    const months = new Calendar(Every.MONTH, "Europe/Berlin");
    const now = at("2026-06-10T12:00:00Z");
    const askFrom = (first: number) => months.periodsAt(now, months.beginningOn(first));
    for (let first = 1; first <= 31; first++) askFrom(first);
    const asked = ask.mock.calls.length;
    for (let first = 32; first < 3000; first++) askFrom(first);
    expect(ask).toHaveBeenCalledTimes(asked);
  });

  it("begin where the date on the wall changes to their first, in time zones of every kind", () => {
    const zones = Intl.supportedValuesOf("timeZone").filter((_, i) => i % 23 === 0);
    const isFirst = {
      [Every.DAY]: () => true,
      [Every.WEEK]: (date: Date) => date.getUTCDay() === 1,
      [Every.MONTH]: (date: Date) => date.getUTCDate() === 1,
      [Every.YEAR]: (date: Date) => date.getUTCMonth() === 0 && date.getUTCDate() === 1,
    };
    // Where the clocks skip midnight, and what is furthest from UTC on both sides.
    const special = ["Africa/Cairo", "America/Santiago", "Etc/GMT+12", "Etc/GMT-14"];
    for (const timeZone of [...zones, ...special]) {
      const wall = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
      const dateAt = (moment: number) => new Date(wall.format(moment));
      for (const every of Object.values(Every)) {
        const now = at("2026-04-24T21:30:00Z");
        const periods = new Calendar(every, timeZone).periodsAt(now);
        const which = `${every} in ${timeZone}`;
        for (const begins of periods) {
          expect(isFirst[every](dateAt(begins)), which).toBe(true);
          expect(dateAt(begins - 1).getTime(), which).toBeLessThan(dateAt(begins).getTime());
        }
        expect(periods[1] <= now && now < periods[2], which).toBe(true);
      }
    }
  });

  it("are named by what matters of a day, which is that of the time zone", () => {
    const beginningAt = (every: Every, timeZone: string, moment: string) => {
      const calendar = new Calendar(every, timeZone);
      return calendar.beginningOn(calendar.dayAt(at(moment)));
    };
    const saturday = "2026-01-31T18:14:00Z";
    expect(beginningAt(Every.WEEK, "UTC", saturday)).toBe("6");
    expect(beginningAt(Every.MONTH, "UTC", saturday)).toBe("31");
    expect(beginningAt(Every.YEAR, "UTC", saturday)).toBe("1-31");
    expect(beginningAt(Every.YEAR, "Asia/Kathmandu", saturday)).toBe("1-31");
    expect(beginningAt(Every.YEAR, "Asia/Kathmandu", "2026-01-31T18:15:00Z")).toBe("2-1");
    expect(beginningAt(Every.MONTH, "UTC", "1969-12-31T23:59:59Z")).toBe("31");
  });

  it.each([
    [Every.DAY, undefined],
    [Every.MONTH, "15"],
  ])("move on with the time, and back: %s", (every, first) => {
    const calendar = new Calendar(every, "UTC");
    const today = calendar.periodsAt(at("2026-06-10T10:00:00Z"), first);
    expect(calendar.periodsAt(today[2] - 1, first)).toEqual(today);
    expect(calendar.periodsAt(today[2], first)[1]).toBe(today[2]);
    expect(calendar.periodsAt(today[1], first)).toEqual(today);
    expect(calendar.periodsAt(today[1] - 1, first)[2]).toBe(today[1]);
  });
});
