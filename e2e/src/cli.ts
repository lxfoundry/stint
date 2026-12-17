import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogue, exitCodeFor, renderReport, runScenarios, writeReport, type Scenario, type ScenarioContext, type Target } from "@lxfoundry/stint-conformance";
import { overrun, tallyRun } from "./budget.js";
import { loadDevnetConfig } from "./devnet/config.js";
import { BUYER_POOL } from "./devnet/keys.js";
import { parseOnly } from "./only.js";
import { REPO_ROOT, REPORT_DIR } from "./paths.js";
import { redactOutcomes } from "./redact.js";
import { DEVNET_CAPABILITIES, MINIMUM_FUNDS, cleanDevnet, devnetFunds, startDevnetStack } from "./targets/devnet.js";
import { startLocalStack } from "./targets/local.js";

/**
 * A scenario that runs longer than this fails: a hung run must not hang the person who started it. The
 * scenario's work is not cancelled, so it can still open a session after its time-out; the clean-up finds
 * sessions on the chain, not by what the scenario reported, so it closes that one too.
 */
const SCENARIO_TIMEOUT_MS = 180_000;

interface Running {
  readonly target: Target;
  context(): ScenarioContext;
  stop(): Promise<void>;
  /** Kora's log, kept with the report of a failing run, with its URLs reduced to their host (the RPC URL can carry a key). */
  logs(): string;
}

/** The devnet target's settings from `.env.devnet` (git-ignored; `.env.example` lists the names). */
function devnetSettings() {
  const envFile = join(REPO_ROOT, ".env.devnet");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  return loadDevnetConfig(process.env);
}

async function start(name: string, forced: boolean): Promise<Running> {
  if (name === "local") {
    const stack = await startLocalStack();
    return { target: stack.target, context: () => stack.context(), stop: () => stack.stop(), logs: () => stack.kora.logs() };
  }
  if (name === "devnet") {
    const config = devnetSettings();
    const stack = await startDevnetStack({ ...config, force: forced });
    return { target: stack.target, context: () => stack.context(), stop: () => stack.stop(), logs: () => stack.services.kora.logs() };
  }
  throw new Error(`Unknown target "${name}": use local or devnet`);
}

// `pnpm e2e:devnet [mode] [--force] [--only=4,34]`: the flags are taken out first, so that their position does not
// matter. `--force` goes on when the start-up clean-up fails (see `startDevnetStack`). `--only` limits a run to the
// scenarios it names.
const args = process.argv.slice(2);
const force = args.includes("--force");
const [targetName = "local", mode = "run"] = args.filter((arg) => !arg.startsWith("--"));
const MODES = ["run", "serve", "funds", "clean"];
// A flag that is not one of these would be ignored, and a mistyped `--onyl=4` would run every scenario.
const unknownFlags = args.filter((arg) => arg.startsWith("--") && arg !== "--force" && arg !== "--only" && !arg.startsWith("--only="));
if (unknownFlags.length > 0) {
  console.error(`Unknown flag ${unknownFlags.join(", ")}: use --force or --only=4,34`);
  process.exit(2);
}
let only: Set<number> | undefined;
try {
  only = parseOnly(args, catalogue.map((scenario) => scenario.id));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
if (!MODES.includes(mode)) {
  console.error(`Unknown mode "${mode}": use ${MODES.join(", ")}`);
  process.exit(2);
}
if (force && targetName !== "devnet") {
  console.error("--force exists only for the devnet target");
  process.exit(2);
}
if (only && mode !== "run") {
  console.error("--only exists only for a run of the scenarios");
  process.exit(2);
}
const scenarios = only ? catalogue.filter((scenario) => only.has(scenario.id)) : catalogue;

// `pnpm e2e:devnet funds` prints the funding key's address and balances; `pnpm e2e:devnet clean` does the
// clean-up alone. Neither starts a service.
if (mode === "funds" || mode === "clean") {
  if (targetName !== "devnet") {
    console.error(`"${mode}" exists only for the devnet target`);
    process.exit(2);
  }
  const config = devnetSettings();
  if (mode === "funds") {
    console.error(await devnetFunds(config));
    process.exit(0);
  }
  const problems = await cleanDevnet(config);
  console.error(problems.length === 0 ? "clean: nothing is left on the harness's keys" : `clean-up problems\n- ${problems.join("\n- ")}`);
  process.exit(problems.length === 0 ? 0 : 1);
}

// Installed before anything is started or funded. An interrupted run stops its services and cleans up. One
// interrupted while it starts just exits: every key is the seed's, so the next start-up cleans up whatever
// it left. A second signal, during the clean-up, ends the process at once.
let running: Running | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (running) {
      void running.stop().finally(() => process.exit(130));
      return;
    }
    process.exit(130);
  });
}
const stack = (running = await start(targetName, force));

if (mode === "serve") {
  // Leaves the stack running for a person's agent or MCP host: the gate's URL, and a token account that
  // someone pays every 30 s, to watch. The timer keeps the process alive; the signal handler installed
  // above stops the stack (sessions closed, everything returned to the funding key, as after a run) and exits.
  let timer: NodeJS.Timeout | undefined;
  let payment: Promise<unknown> = Promise.resolve();
  // The handler stops `running`: the timer is cleared and a payment in flight settles first, so that a
  // payment does not race the clean-up.
  running = {
    ...stack,
    stop: async () => {
      clearInterval(timer);
      await payment;
      await stack.stop();
    },
  };
  try {
    const context = stack.context();
    // 1 USDC pays 100 times, about 50 minutes: raise it for a longer session.
    const payer = await context.newBuyer(1_000_000n);
    const watched = await context.newBuyer(0n);
    process.stdout.write(`${JSON.stringify({ gateUrl: context.gateUrl, watchedAccount: watched.usdcAccount }, null, 2)}\n`);
    timer = setInterval(() => {
      payment = context.sendUsdc(payer, watched.usdcAccount, 10_000n).then(
        (signature) => console.error(`paid ${watched.usdcAccount}: ${signature}`),
        (error: unknown) => console.error(`payment failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }, 30_000);
  } catch (error) {
    // Nothing else would stop the stack: its services are up and its keys are funded.
    await stack.stop();
    throw error;
  }
} else {
  // `pnpm e2e:local` and `pnpm e2e:devnet`: runs every scenario on the target, or those `--only` names, writes the
  // report, and exits 1 when a required scenario fails (spec section 12.2). Kora's logs are kept with a failing
  // run's report.
  try {
    // On the local target, a run of every scenario also counts what its buyers take from the funding key and the key pool that a
    // devnet run has, so that a scenario that would not fit a devnet run fails here, where it is cheap to find. One that a
    // devnet run reports as not applicable is not counted.
    const tally = targetName === "local" && !only ? tallyRun(DEVNET_CAPABILITIES) : undefined;
    const contextOf = (scenario: Scenario) => (tally ? tally.watch(scenario, stack.context()) : stack.context());
    // A failing service can quote the RPC URL, key included, in the error a scenario reports: URLs are reduced to their host.
    const outcomes = redactOutcomes(await runScenarios(scenarios, stack.target, contextOf, undefined, { timeoutMs: SCENARIO_TIMEOUT_MS }));
    writeReport(REPORT_DIR, outcomes);
    process.stdout.write(renderReport(outcomes));
    process.exitCode = exitCodeFor(outcomes);
    if (only && outcomes.every((outcome) => outcome.result === "not applicable")) {
      console.error(`--only: none of the scenarios named runs on the ${targetName} target`);
      process.exitCode = 1;
    }
    if (tally) {
      console.error(`the scenarios lend ${tally.lent} of the ${MINIMUM_FUNDS.usdc} USDC base units and take ${tally.keys} of the ${BUYER_POOL} keys that a devnet run has`);
      const problems = overrun(tally, { usdc: MINIMUM_FUNDS.usdc, keys: BUYER_POOL });
      for (const problem of problems) console.error(problem);
      if (problems.length > 0) process.exitCode = 1;
    }
    if (process.exitCode !== 0) writeFileSync(join(REPORT_DIR, "kora.log"), stack.logs());
  } finally {
    await stack.stop();
  }
}
