import type { Address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { whileProvisionFails } from "../src/scenarios/10-resource-outage.js";
import type { StackControl } from "../src/types.js";

/** A stack that records what is done to its gate. */
const recording = (calls: string[]): StackControl => ({
  rentPayer: "RENT" as Address,
  stopGate: async () => void calls.push("stop gate"),
  startGate: async (options) => void calls.push(options?.provisionFails ? "start failing gate" : "start gate"),
  stopFacilitator: async () => void calls.push("stop facilitator"),
  startFacilitator: async () => void calls.push("start facilitator"),
  reportOutage: async () => "unknown",
  closeByResource: async () => ({ status: 404, body: { error: "unknown_session" } }),
});

describe("whileProvisionFails", () => {
  it("runs the work on a gate whose resource cannot start, then starts an ordinary gate, and returns what the work returned", async () => {
    const calls: string[] = [];
    expect(await whileProvisionFails(recording(calls), async () => calls.push("work"))).toBe(3);
    expect(calls).toEqual(["stop gate", "start failing gate", "work", "stop gate", "start gate"]);
  });

  it("starts an ordinary gate again when the work fails", async () => {
    const calls: string[] = [];
    await expect(
      whileProvisionFails(recording(calls), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls).toEqual(["stop gate", "start failing gate", "stop gate", "start gate"]);
  });

  it("starts an ordinary gate again when the failing one does not start", async () => {
    const calls: string[] = [];
    const stack: StackControl = {
      ...recording(calls),
      startGate: async (options) => {
        if (options?.provisionFails) throw new Error("EADDRINUSE");
        calls.push("start gate");
      },
    };
    await expect(whileProvisionFails(stack, async () => calls.push("work"))).rejects.toThrow("EADDRINUSE");
    expect(calls).toEqual(["stop gate", "stop gate", "start gate"]);
  });
});
