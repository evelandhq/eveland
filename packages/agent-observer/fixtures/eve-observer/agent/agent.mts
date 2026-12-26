import { defineAgent } from "eve";

// A string model id, resolved by the default provider that
// instrumentation/provider.ts installs: the provider serves a model whose own
// id differs from the reference eve selects, as a gateway can.
//
// Named `agent.mts` as the root config Eveland generates is: under `agent.ts`,
// eve 1.26 to 1.28 run the `dirchild` subagent, whose model is an object, with
// this config instead of its own.
export default defineAgent({
  model: "fixture/root-requested",
  modelContextWindowTokens: 100_000,
});
