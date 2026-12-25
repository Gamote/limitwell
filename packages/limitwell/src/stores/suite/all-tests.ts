import { answerTests } from "./answer-tests.js";
import { blockTests } from "./block-tests.js";
import { changedLimitTests } from "./changed-limit-tests.js";
import { clockTests } from "./clock-tests.js";
import { comparisonTests } from "./comparison-tests.js";
import { costTests } from "./cost-tests.js";
import { decidingTests } from "./deciding-tests.js";
import { failureTests } from "./failure-tests.js";
import { pauseTests } from "./pause-tests.js";
import { placeTests } from "./place-tests.js";
import { quotaTests } from "./quota-tests.js";
import { randomCostTests } from "./random-cost-tests.js";
import { rateTests } from "./rate-tests.js";
import { repeatedCallTests } from "./repeated-call-tests.js";
import { resetTests } from "./reset-tests.js";
import type { StoreTest } from "./store-test.js";

export const allTests: readonly StoreTest[] = [
  ...decidingTests,
  ...answerTests,
  ...rateTests,
  ...costTests,
  ...quotaTests,
  ...changedLimitTests,
  ...placeTests,
  ...failureTests,
  ...pauseTests,
  ...blockTests,
  ...resetTests,
  ...repeatedCallTests,
  ...clockTests,
  ...randomCostTests,
  ...comparisonTests,
];
