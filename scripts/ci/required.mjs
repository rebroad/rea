import { CI_FLAGS, CI_LANES, testShardJob } from "./scopes.mjs";
import { recordQualification } from "./qualification.mjs";

const jobs = JSON.parse(process.env.CI_JOBS);
const outputs = jobs?.changes?.outputs;
if (!["fast", "full", "reused", "warm"].includes(outputs?.tier))
  throw new Error(
    "CI classification requires a valid tier: fast, full, reused, or warm",
  );
const invalidFlags = CI_FLAGS.filter(
  (flag) => outputs[flag] !== "true" && outputs[flag] !== "false",
);
if (invalidFlags.length)
  throw new Error(
    `CI classification requires explicit true/false scope outputs: ${invalidFlags.join(", ")}`,
  );
const selectedScopes = CI_FLAGS.filter((flag) => outputs[flag] === "true");
const reused = outputs.tier === "reused";
const warm = outputs.tier === "warm";
if (
  warm &&
  (process.env.GITHUB_EVENT_NAME !== "push" ||
    selectedScopes.length !== 1 ||
    selectedScopes[0] !== "code")
)
  throw new Error(
    "Warm main-push tier is only valid on push events with code-only cache warming",
  );
if (
  reused &&
  (process.env.GITHUB_EVENT_NAME !== "schedule" ||
    !/^[1-9]\d*$/.test(outputs.qualification_run_id ?? "") ||
    !Number.isSafeInteger(Number(outputs.qualification_run_id)) ||
    selectedScopes.length !== 0)
)
  throw new Error(
    "Reused qualification requires a scheduled admission receipt and no selected lanes",
  );
if (
  process.env.GITHUB_EVENT_NAME === "schedule" &&
  outputs.tier === "fast" &&
  outputs.code !== "true"
)
  throw new Error(
    "Scheduled fast sweep requires the complete portable test suite before issuing a receipt",
  );
if (outputs.tier === "full" && selectedScopes.length !== CI_FLAGS.length)
  throw new Error("Full qualification requires every canonical CI scope");
// Only a fast pull-request plan may run a selected test subset.
const testMode = outputs.test_mode;
if (
  !["full", "selected"].includes(testMode) ||
  (testMode === "selected" &&
    (outputs.tier !== "fast" ||
      process.env.GITHUB_EVENT_NAME !== "pull_request" ||
      outputs.code !== "true"))
)
  throw new Error(
    "CI classification requires a valid test mode: full, or selected on a fast pull request",
  );
const required = reused
  ? ["changes"]
  : warm
    ? ["changes", "static", "build"]
    : ["changes", "static"];
if (outputs.tier === "full") required.push("static-deep");
if (!warm)
  for (const scope of selectedScopes)
    required.push(
      ...((testMode === "selected" && CI_LANES[scope].selectedTests) ||
        CI_LANES[scope].required[outputs.tier]),
    );
const matrix = testShardJob(
  process.env.GITHUB_EVENT_NAME,
  outputs.tier,
  testMode,
);
// Cancelled or abandoned lanes may never have acquired a runner, so only
// actual failures fail the gate.
//
// The macOS arm64 lanes run under continue-on-error so a runner-acquisition
// cancellation cannot fail the whole run; their real outcomes arrive through
// job outputs and one retry job instead. A lane that acquired a runner and
// did not pass fails the gate; a lane that never acquired one is judged by
// its retry, whose own cancellation stays tolerated like any other lane.
const arm64LanePassed = (name) => {
  if (name === "apple-artifacts") {
    const retry = jobs["apple-artifacts-retry"];
    if (!retry) return undefined;
    const original = jobs[name];
    if (original?.outputs?.lane_passed === "true") return true;
    if (original?.outputs?.acquired === "true") return false;
    if (retry.outputs?.lane_passed === "true") return true;
    if (retry.result === "cancelled" || retry.result === "abandoned")
      return true;
    if (retry.result === "failure") return false;
    // No acquisition evidence: fixtures and pre-retry workflows report only
    // job results, so a successful original lane still satisfies the gate.
    return original?.result === "success";
  }
  if (name === "package-e2e") {
    const check = jobs["package-darwin-arm64-check"];
    if (!check) return undefined;
    if (jobs[name]?.result === "failure") return false;
    const retry = jobs["package-darwin-arm64-retry"];
    if (check.outputs?.lane_passed === "true") return true;
    if (check.outputs?.acquired === "true") return false;
    if (retry?.outputs?.lane_passed === "true") return true;
    if (
      retry?.result === "cancelled" ||
      retry?.result === "abandoned" ||
      check.result === "cancelled" ||
      check.result === "abandoned"
    )
      return true;
    if (retry?.result === "failure") return false;
    return jobs[name]?.result === "success";
  }
  return undefined;
};
const failed = [...new Set(required)]
  .map((name) => (name === "test-shard" ? matrix : name))
  .filter((name) => {
    const arm64 = arm64LanePassed(name);
    if (arm64 !== undefined) return !arm64;
    return (
      jobs[name]?.result !== "success" &&
      jobs[name]?.result !== "cancelled" &&
      jobs[name]?.result !== "abandoned"
    );
  });
for (const [name, job] of Object.entries(jobs)) {
  if (job.result === "failure" && !failed.includes(name)) failed.push(name);
}
if (failed.length)
  throw new Error(`CI lanes did not pass: ${failed.join(", ")}`);
console.log("Every selected CI lane passed");
if (reused)
  console.log(
    `Qualification reused from run ${outputs.qualification_run_id}; no fresh provider observation`,
  );
if (
  (outputs.tier === "full" ||
    (process.env.GITHUB_EVENT_NAME === "schedule" &&
      outputs.tier === "fast")) &&
  process.env.CI_QUALIFICATION_DIRECTORY
)
  recordQualification(process.env.CI_QUALIFICATION_DIRECTORY, outputs.tier);
