import { expect, it } from "vitest";
import {
  Burst,
  concurrency,
  defineLimits,
  everyone,
  type LimitActivity,
  memory,
  rate,
  skip,
} from "../src/index.ts";
import { BreakableStore, Network } from "./breakable-store.ts";
import { follow, moveTimeByHand, pass, SECOND } from "./moved-time.ts";
import { type Random, randomFrom } from "./random-from.ts";

moveTimeByHand();

/** More of them, for a longer look: `APPS=100 pnpm exec vitest run random-shared-lines --testTimeout=60000`. */
const APPS_IN_ONE_TEST = Number(process.env["APPS"] ?? 4);
/** A few answers of the store, and a timer. */
const LATE_MS = 40;
/** Who asks while the answer of somebody before it is on its way may be faster. */
const AT_ONCE_MS = 20;
/** With a store that answers late, room can come free between two answers, and the later request gets it. */
const PASSED_BY_CHANCE = 1;
const GREEDY = ["greedy-1", "greedy-2"] as const;
const TEAMS = ["red", "blue"] as const;

/** How much is left at each limit. */
type Seen = Readonly<Record<string, { readonly left: number }>>;

interface Request {
  readonly user: string;
  readonly isVisitor: boolean;
  /** What it shares with others: the limits for everyone that it asks, and its team. */
  readonly shared: readonly string[];
  readonly tokens: number;
  readonly arrivedAt: number;
  answeredAt?: number;
  letInAt?: number;
  endedAt?: number;
  hasLeft: boolean;
}

/** Plays callers with far too many requests beside visitors with one each, and tells who was passed or stood still. */
class RandomApp {
  readonly faults: string[] = [];
  readonly requests: Request[] = [];
  readonly #seed: number;
  readonly #random: Random;
  readonly #upToMs: number;
  readonly #ownSize: number;
  readonly #ownIsOpenWork: boolean;
  readonly #costs: boolean;
  readonly #isOwnFirst: boolean;
  readonly #hasSecond: boolean;
  readonly #hasTeams: boolean;
  readonly #workMs: number;
  readonly #store: BreakableStore | undefined;
  /** Each process counts alone meanwhile, and what it has let in counts nowhere else. */
  readonly #goesAway: boolean;
  readonly #limits;
  #readActivity: () => readonly LimitActivity[] = () => [];
  /** The visitor who has waited for longest, and when there was room for them. */
  #first: Request | undefined;
  #roomSeenAt: readonly number[] = [];
  #isLooking = false;

  constructor(seed: number) {
    const random = randomFrom(seed);
    this.#seed = seed;
    this.#random = random;
    this.#upToMs = random.pick(300, 1000, 3000);
    this.#ownSize = random.int(1, 3);
    this.#ownIsOpenWork = random.chance(0.6);
    this.#costs = random.chance(0.2);
    this.#isOwnFirst = random.chance(0.5);
    this.#hasSecond = random.chance(0.4);
    this.#hasTeams = random.chance(0.4);
    this.#workMs = random.pick(10, 40, 120);
    this.#store = random.chance(0.5) ? new BreakableStore() : undefined;
    if (this.#store !== undefined) this.#store.answersAfterMs = random.int(0, 5);
    this.#goesAway = this.#store !== undefined && random.chance(0.3);
    const perCaller = random.pick(20, 200);
    const wait = { waitUpTo: { milliseconds: this.#upToMs }, maxWaiting: { perCaller } };
    const waits = { overLimit: wait };
    const own = random.chance(0.5) ? waits : {};
    const size = random.int(1, 5);
    const period = { milliseconds: random.pick(100, 400) };
    const burst = random.pick<1 | Burst>(1, Burst.WHOLE_LIMIT);
    const pace = random.chance(0.5) ? { burst } : {};
    const perUser = this.#ownIsOpenWork
      ? concurrency(this.#ownSize, own)
      : rate(this.#ownSize, { milliseconds: 500 }, own);
    this.#limits = defineLimits(
      {
        model: random.chance(0.6)
          ? concurrency(size, waits)
          : rate(size, period, { ...waits, burst }),
        provider: concurrency(random.int(1, 5), waits),
        perTeam: concurrency(random.int(1, 4), waits),
        tokens: rate(12, { milliseconds: 200 }, { counts: "tokens", ...waits, ...pace }),
        perUser,
      },
      {
        store: this.#store ?? memory(),
        observe: [
          {
            start: (_, now) => {
              this.#readActivity = now;
            },
          },
        ],
        log: () => undefined,
      },
    );
  }

  async run(): Promise<void> {
    const random = this.#random;
    for (let step = 0; step < 300 && this.faults.length < 3; step++) {
      if (this.#store !== undefined && this.#goesAway && random.chance(0.03))
        this.#store.network = random.pick<Network>(Network.UP, Network.NO_CONNECTION);
      for (const user of GREEDY)
        if (random.chance(0.3)) {
          const isMany = random.chance(0.1);
          for (let i = isMany ? 30 : 1; i > 0; i--) void this.#ask(user, false);
        }
      const visitors = this.requests.filter((one) => one.isVisitor && isWaiting(one));
      if (visitors.length < 8 && random.chance(0.3)) void this.#ask(`visitor-${step}`, true);
      if (!this.#isLooking) void this.#lookForIdleRoom();
      await pass(random.pick(0, 1, random.int(1, 20), random.int(1, 60)));
    }
    if (this.#store !== undefined) this.#store.network = Network.UP;
    await pass(this.#upToMs + this.#workMs + 1500);
    await this.#lookAtTheEnd();
    if (!this.#costs) this.#lookWhoWasPassed();
  }

  #tell(what: string): void {
    this.faults.push(`seed ${this.#seed}, at ${performance.now().toFixed(0)}: ${what}`);
  }

  async #ask(user: string, isVisitor: boolean): Promise<void> {
    const random = this.#random;
    const usesSecond = this.#hasSecond && random.chance(0.6);
    const usesFirst = !usesSecond || random.chance(0.6);
    const team = this.#hasTeams && random.chance(0.7) ? random.pick(...TEAMS) : undefined;
    const shared = [
      ...(usesFirst ? ["model"] : []),
      ...(usesSecond ? ["provider"] : []),
      ...(team === undefined ? [] : [team]),
    ];
    const request: Request = {
      user,
      isVisitor,
      shared,
      tokens: this.#costs ? random.pick(1, 3, 6, 12) : 0,
      arrivedAt: performance.now(),
      hasLeft: false,
    };
    this.requests.push(request);
    const leaves = new AbortController();
    if (random.chance(0.1))
      setTimeout(
        () => {
          request.hasLeft = true;
          leaves.abort();
        },
        random.int(0, this.#upToMs),
      );
    const all = {
      model: usesFirst ? everyone : skip,
      provider: usesSecond ? everyone : skip,
      tokens: this.#costs ? everyone : skip,
      perTeam: team ?? skip,
    };
    const who = this.#isOwnFirst ? { perUser: user, ...all } : { ...all, perUser: user };
    const cost = { tokens: request.tokens };
    const held = await this.#limits.hold(who, { cost, signal: leaves.signal });
    request.answeredAt = performance.now();
    if (request.answeredAt - request.arrivedAt > this.#upToMs + AT_ONCE_MS)
      this.#tell(`${user} waited longer than it may`);
    if (!held.ok) {
      this.#lookAtRefusal(request, `${held.reason} at ${held.limit}`);
      if (held.reason !== "OVER_LIMIT" || this.#goesAway) return;
      // Whoever is refused by the line hasn't asked the store. That looks at once, also when its answer comes late.
      const isByLine = held.limit === undefined || held.limits[held.limit] === undefined;
      await this.#lookForRoomBeside(request, isByLine ? this.#limits.inspect(who) : held.limits);
      return;
    }
    request.letInAt = request.answeredAt;
    await new Promise((resolve) => setTimeout(resolve, random.int(0, this.#workMs)));
    if (this.#costs && random.chance(0.5)) held.setCost({ tokens: random.int(0, request.tokens) });
    await held.end();
    request.endedAt = performance.now();
  }

  #lookAtRefusal(refused: Request, said: string): void {
    const { user, isVisitor, arrivedAt, answeredAt = 0 } = refused;
    if (said.startsWith("TOO_MANY_WAITING") && answeredAt - arrivedAt > AT_ONCE_MS)
      this.#tell(`${user} was ${said}, after it had waited`);
    if (said !== "OVER_LIMIT at perUser") return;
    if (isVisitor) this.#tell(`${user} was refused at its own limit, which nobody else uses`);
    // A store that was away still counts what has ended meanwhile, until it hears of it.
    if (!this.#ownIsOpenWork || this.#goesAway) return;
    const now = performance.now();
    // Those who came together also give up together.
    const wasThereUntil = ({ letInAt, endedAt, answeredAt }: Request) =>
      (letInAt === undefined ? answeredAt : endedAt) ?? now;
    const others = this.requests.filter(
      (one) => one.user === user && one !== refused && wasThereUntil(one) > now - AT_ONCE_MS,
    );
    if (others.length < this.#ownSize)
      this.#tell(`${user} was refused beside ${others.length} of ${this.#ownSize}`);
  }

  /** Whoever still had time isn't refused while there is room for it and for everybody who came before. */
  async #lookForRoomBeside(refused: Request, seen: Seen | Promise<Seen>): Promise<void> {
    const { user, shared, arrivedAt, answeredAt = 0 } = refused;
    if (answeredAt - arrivedAt >= this.#upToMs) return;
    const earlier = this.requests.filter((one) => isWaiting(one) && one.arrivedAt <= arrivedAt);
    const all = [refused, ...earlier];
    const units = (isAmong: (one: Request) => boolean, cost = (_: Request) => 1) =>
      all.filter(isAmong).reduce((total, one) => total + cost(one), 0);
    const needed: Readonly<Record<string, number>> = {
      model: units((one) => one.shared.includes("model")),
      provider: units((one) => one.shared.includes("provider")),
      perTeam: units((one) =>
        TEAMS.some((team) => one.shared.includes(team) && shared.includes(team)),
      ),
      tokens: units(
        () => true,
        ({ tokens }) => tokens,
      ),
      perUser: units((one) => one.user === user),
    };
    const limits = Object.entries(await seen);
    if (limits.every(([name, { left }]) => left >= (needed[name] ?? 0)))
      this.#tell(`${user} was refused beside ${JSON.stringify(limits)}`);
  }

  /** While a visitor waits, there is no room at the limits that it needs, or it is about to be let in. */
  async #lookForIdleRoom(): Promise<void> {
    if (this.#costs || this.#goesAway) return;
    this.#isLooking = true;
    const first = this.requests.find(isWaiting);
    const waiting = first?.isVisitor ? first : undefined;
    const { model, provider } = await this.#limits.inspect({ model: everyone, provider: everyone });
    const left: Record<string, number> = { model: model?.left ?? 0, provider: provider?.left ?? 0 };
    for (const team of TEAMS)
      left[team] = (await this.#limits.inspect({ perTeam: team })).perTeam?.left ?? 0;
    const hasRoom = waiting?.shared.every((limit) => (left[limit] ?? 0) > 0) ?? false;
    const goesOn = waiting !== undefined && waiting === this.#first && isWaiting(waiting);
    this.#roomSeenAt = hasRoom && goesOn ? [...this.#roomSeenAt, performance.now()] : [];
    this.#first = waiting;
    this.#isLooking = false;
    // Between two looks the room can be gone and come back.
    const [since = 0] = this.#roomSeenAt;
    if (this.#roomSeenAt.length < 3 || performance.now() - since <= LATE_MS) return;
    this.#tell(`${waiting?.user} stands still beside ${JSON.stringify(left)}`);
    this.#roomSeenAt = [];
  }

  async #lookAtTheEnd(): Promise<void> {
    if (this.requests.some(({ answeredAt }) => answeredAt === undefined))
      this.#tell("somebody got no answer");
    for (const { limit, open, waiting } of this.#readActivity())
      if (open + waiting > 0) this.#tell(`${limit} keeps ${open} open and ${waiting} waiting`);
    for (const user of [...GREEDY, "somebody-new"]) {
      const who = {
        model: skip,
        provider: everyone,
        tokens: skip,
        perTeam: skip,
        perUser: user,
      };
      const asked = follow(this.#limits.hold(who, { cost: { tokens: 1 } }));
      await pass(SECOND);
      if (asked.answer?.ok) void asked.answer.end();
      else this.#tell(`${user} doesn't get in, although nobody else is there`);
    }
  }

  /** A visitor has room at its own limit, so whoever came later and needs the same comes later. */
  #lookWhoWasPassed(): void {
    for (const visitor of this.requests.filter((one) => one.isVisitor && !one.hasLeft)) {
      const { arrivedAt, answeredAt = 0, shared } = visitor;
      const passedBy = this.requests.filter(
        (one) =>
          one.arrivedAt > arrivedAt + AT_ONCE_MS &&
          one.letInAt !== undefined &&
          one.letInAt < answeredAt - AT_ONCE_MS &&
          shared.every((limit) => one.shared.includes(limit)),
      );
      const [first] = passedBy;
      const mayPass = (this.#store?.answersAfterMs ?? 0) > 0 ? PASSED_BY_CHANCE : 0;
      if (first !== undefined && passedBy.length > mayPass)
        this.#tell(
          `${visitor.user} came at ${arrivedAt} and was answered at ${answeredAt}, and ${first.user} came at ${first.arrivedAt} and got in at ${first.letInAt}`,
        );
    }
  }
}

function isWaiting({ answeredAt, hasLeft }: Request): boolean {
  return answeredAt === undefined && !hasLeft;
}

it.each(Array.from({ length: 10 }, (_, i) => i * 1000))(
  "nobody passes those who wait at a limit that all share: seeds from %i",
  async (first) => {
    const apps = Array.from({ length: APPS_IN_ONE_TEST }, (_, i) => new RandomApp(first + i));
    for (const app of apps) await app.run();
    expect(apps.flatMap(({ faults }) => faults).slice(0, 10)).toEqual([]);
    expect(apps.flatMap(({ requests }) => requests).length).toBeGreaterThan(APPS_IN_ONE_TEST);
  },
);
