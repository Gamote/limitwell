import { LimitKind } from "limitwell";
import type {
  Store,
  StoreAnswer,
  StoreCall,
  StoreCheck,
  StoreFinish,
  StoreLimit,
  StoreLimitAnswer,
  StoreNotice,
  StorePause,
  StoreRenew,
  StoreReset,
} from "limitwell/store";
import { warnOfDroppedKeys } from "./dropped-keys.js";
import { LostData } from "./lost-data.js";
import { randomId } from "./platform.js";
import { type RedisClient, RedisConnection } from "./redis-connection.js";
import { type ChecksKey, RememberedChecks } from "./remembered-checks.js";
import { readLimitAnswers } from "./script-answers.js";
import { ScriptRunner } from "./script-runner.js";
import { CHECK } from "./scripts/check.js";
import { FINISH } from "./scripts/finish.js";
import { fieldOfCall, placeOfCall } from "./scripts/first-answer.js";
import { INSPECT } from "./scripts/inspect.js";
import { limitArguments, limitKeys } from "./scripts/limits.js";
import { hasLine, hasWaited, turnArguments } from "./scripts/next-server.js";
import { PAUSE } from "./scripts/pause.js";
import { RENEW } from "./scripts/renew.js";
import { RESET } from "./scripts/reset.js";
import { placeName } from "./scripts/short/check.js";
import { SHORT_END, SHORT_END_AT_LINE } from "./scripts/short/end.js";
import { ShortScripts } from "./short-scripts.js";

/** Goes up when something else is stored, so that old and new processes never read each other's counts. */
const FORMAT = 1;

const LOST_DATA =
  "Redis came back without its counts, so every caller starts anew. Let Redis keep its data on disk if that matters";

export class RedisStore implements Store {
  readonly name = "Redis";
  readonly deadline: Store["deadline"];
  readonly #keptIn: { readonly client: RedisClient; readonly name: string };
  /** Before each key. In a cluster, only what stands in the braces decides where a key lies, so all of an app are together. */
  readonly #start: string;
  readonly #keyFor = (key: string) => this.#start + key;
  readonly #connection: RedisConnection;
  readonly #scripts: ScriptRunner;
  readonly #remembered: RememberedChecks;
  readonly #shortScripts: ShortScripts;
  readonly #lostData: LostData;
  /** Which server this is, for the order in which they wait. Some platforms have no random numbers before a request. */
  #server: string | undefined;
  #tell: StoreNotice = () => undefined;
  #isLooking = false;

  constructor(client: RedisClient, app: string, deadline: Store["deadline"]) {
    this.#keptIn = { client, name: app };
    this.#start = `{${app}}:${FORMAT}:`;
    this.#connection = new RedisConnection(client, this.#start);
    this.#scripts = new ScriptRunner(this.#connection, this.#keyFor("data"), () =>
      this.#lookAfterForgottenScript(),
    );
    this.#remembered = new RememberedChecks(this.#connection, this.#keyFor);
    this.#shortScripts = new ShortScripts({
      scripts: this.#scripts,
      remembered: this.#remembered,
      keyFor: this.#keyFor,
      checkAgain: (check, call, checks) => this.#checkAgain(check, call, checks),
      inspect: (limits, call) => this.inspect(limits, call),
    });
    this.#lostData = new LostData(this.#connection, this.#keyFor("data"));
    this.deadline = deadline;
  }

  check(check: StoreCheck, call: StoreCall): Promise<StoreAnswer> {
    // Either is sent at once: the end of this work may follow in the same moment, and has to arrive later.
    return this.#shortScripts.check(check, call) ?? this.#checkLarge(check, call);
  }

  async #checkLarge(
    check: StoreCheck,
    call: StoreCall,
    checks = this.#remembered.begin(check.process, check.number),
    isInOrder = check.limits.some(hasWaited),
  ): Promise<StoreAnswer> {
    const { process, number, limits, placeLastsMs } = check;
    const answered = this.#remembered.takeAnswered();
    const own = limits.flatMap(limitKeys).map(this.#keyFor);
    const place = placeName(process, number);
    const [admitted, ...answers] = await this.#runWith(
      CHECK(limits, isInOrder),
      [checks.key, ...own, ...(answered === undefined ? [] : [answered])],
      [
        ...(isInOrder ? this.#turnArguments(limits) : []),
        fieldOfCall(number),
        place,
        placeLastsMs,
        ...limits.flatMap(limitArguments),
      ],
      call,
    );
    if (admitted === null) {
      if (answered !== undefined) this.#remembered.putBack(answered);
      return this.#checkAgain(check, call, checks);
    }
    this.#remembered.end(checks);
    return { admitted: String(admitted) === "1", limits: readLimitAnswers(limits, answers) };
  }

  /** For a check that a script has left undecided and changed nothing. */
  async #checkAgain(
    check: StoreCheck,
    call: StoreCall,
    checks: ChecksKey | undefined,
  ): Promise<StoreAnswer> {
    // What was sent since then has arrived already, such as the end of this work. So it is too late to begin it.
    if (call.signal.aborted) throw new Error("Nobody waits for this check any more");
    return this.#checkLarge(check, call, checks, true);
  }

  async finish(
    { process, number, check, parts }: StoreFinish,
    call: StoreCall,
  ): Promise<readonly string[]> {
    if (parts.length > 0 && parts.every(({ limit }) => limit.kind === LimitKind.CONCURRENCY)) {
      const units = parts.map(({ limit }) => limit.units);
      const places = parts.flatMap(({ limit }) => limitKeys(limit));
      const script = parts.some(({ limit }) => hasLine(limit)) ? SHORT_END_AT_LINE : SHORT_END;
      await this.#run(script, places, [placeName(process, check), ...units], call);
      return parts.map(({ mark }) => mark);
    }
    const { key, field } = placeOfCall(process, number);
    const marks = await this.#run(
      FINISH(parts.map(({ limit }) => limit)),
      [key, ...parts.flatMap(({ limit }) => limitKeys(limit))],
      [
        field,
        placeName(process, check),
        ...parts.flatMap(({ limit, cost, mark }) => [...limitArguments(limit), cost, mark]),
      ],
      call,
    );
    return marks.map(String);
  }

  async renew(
    { process, places, placeLastsMs }: StoreRenew,
    call: StoreCall,
  ): Promise<readonly number[]> {
    const gone = await this.#run(
      RENEW,
      places.flatMap(({ limit }) => limitKeys(limit)),
      [
        placeLastsMs,
        ...places.flatMap(({ limit, check, putBack }) => [
          ...limitArguments(limit),
          placeName(process, check),
          putBack ? 1 : 0,
        ]),
      ],
      call,
    );
    return gone.map((position) => Number(position) - 1);
  }

  async pause({ process, number, limit, ms }: StorePause, call: StoreCall): Promise<void> {
    const { key, field } = placeOfCall(process, number);
    await this.#run(PAUSE, [key, ...limitKeys(limit)], [field, ms, ...limitArguments(limit)], call);
  }

  async inspect(
    limits: readonly StoreLimit[],
    call: StoreCall,
  ): Promise<readonly StoreLimitAnswer[]> {
    const answers = await this.#run(
      INSPECT(limits, true),
      limits.flatMap(limitKeys),
      [...this.#turnArguments(limits), ...limits.flatMap(limitArguments)],
      call,
    );
    return readLimitAnswers(limits, answers);
  }

  async reset({ process, number, limits }: StoreReset, call: StoreCall): Promise<boolean> {
    const { key, field } = placeOfCall(process, number);
    const [found] = await this.#run(
      RESET(limits),
      [key, ...limits.flatMap(limitKeys)],
      [field, ...limits.flatMap(limitArguments)],
      call,
    );
    return String(found) === "1";
  }

  #turnArguments(limits: readonly StoreLimit[]): readonly string[] {
    if (!limits.some(hasLine)) return [];
    this.#server ??= randomId();
    return turnArguments(limits, this.#server);
  }

  keptIn() {
    return this.#keptIn;
  }

  onNotice(tell: StoreNotice): void {
    this.#tell = tell;
  }

  async findNotices(): Promise<readonly string[]> {
    const droppedKeys = await warnOfDroppedKeys(this.#connection, this.#keyFor("data"));
    // At the end, since it says so only once.
    const isLost = await this.#lostData.look();
    const notices = droppedKeys === undefined ? [] : [droppedKeys];
    return isLost ? [...notices, LOST_DATA] : notices;
  }

  #run(
    script: string,
    keys: readonly string[],
    values: readonly (string | number)[],
    call: StoreCall,
  ): Promise<readonly unknown[]> {
    return this.#runWith(script, keys.map(this.#keyFor), values, call);
  }

  /** `keys` are whole, with what stands before each key of the app. */
  #runWith(
    script: string,
    keys: readonly string[],
    values: readonly (string | number)[],
    call: StoreCall,
  ): Promise<readonly unknown[]> {
    const command = this.#scripts.begin(script);
    command.push(String(keys.length), ...keys, ...values.map(String));
    return this.#scripts.run(script, command, call, asList);
  }

  /** One look at a time, since after a restart many requests find out at once. */
  async #lookAfterForgottenScript(): Promise<void> {
    if (this.#isLooking) return;
    this.#isLooking = true;
    try {
      if (await this.#lostData.look()) this.#tell(LOST_DATA);
    } catch {
      // The connection broke, so the core asks for notices once it is back.
    } finally {
      this.#isLooking = false;
    }
  }
}

function asList(said: unknown): readonly unknown[] {
  return Array.isArray(said) ? said : [said];
}
