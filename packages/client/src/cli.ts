import { readFileSync } from "node:fs";
import { runAllowanceCommand } from "./allowance-command.js";
import { runClaimCommand } from "./claim-command.js";
import { createNodeRpc, hideNodeUrl, isNodeUrl } from "./node.js";
import { sendInstructions } from "./send.js";

const [command, ...rest] = process.argv.slice(2);
const run = command === "allowance" ? runAllowanceCommand : command === "claim" ? runClaimCommand : undefined;
if (!run) {
  console.error("Usage: stint allowance grant | revoke | status | close …\n       stint claim …");
  process.exit(2);
}
// From the environment, not the command line: an RPC URL may carry an API key, and pnpm echoes the command line.
const rpcUrl = process.env.STINT_RPC_URL?.trim() ?? "";
if (!isNodeUrl(rpcUrl)) {
  // The value is not quoted, for the same reason.
  console.error("STINT_RPC_URL must be set to an http or https URL: the node the command reads from and sends through");
  process.exit(2);
}
// Its errors carry no part of the URL that may be a key, so neither does anything the command prints.
const rpc = createNodeRpc(rpcUrl);
process.exitCode = await run(rest, {
  rpc,
  readKeyFile: (path) => readFileSync(path, "utf8"),
  send: (payer, instructions) => sendInstructions(rpc, payer, instructions),
  // Every line goes through `hideNodeUrl`, so that none of the URL's user info, path, query or fragment is printed.
  print: (line) => console.log(hideNodeUrl(rpcUrl, line)),
});
