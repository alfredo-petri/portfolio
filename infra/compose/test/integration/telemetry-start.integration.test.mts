// The whole production stack with a sound telemetry (Spec 004, 10.1, 10.2, T18): the evaluator stays
// silent, the metrics arrive without visits and a late job becomes an e-mail. The faults are in
// telemetry-failure.integration.test.mts, so that the two run side by side in the CI.
import { describe } from "node:test"

import { startsProduct } from "../helpers/product-start.mts"

describe("product start with a sound telemetry (T18)", { timeout: 3_600_000 }, () => {
  startsProduct("starts the product and reports a late job", [{ name: "no fault" }])
})
