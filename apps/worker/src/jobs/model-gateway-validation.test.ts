import { MODEL_GATEWAY_ENV } from "@evelandhq/core/model-gateway";
import { ModelGatewayRequestError } from "@evelandhq/core/server/model-gateway-client";
import { describe, expect, test, vi } from "vitest";

import agentEntryGraph from "../runtime/__fixtures__/agent-entry.eve-1.11.0.json" with { type: "json" };
import agentEntryDataGraph from "../runtime/__fixtures__/agent-entry.eve-1.20.0.json" with { type: "json" };
import agentEntrySlotsGraph from "../runtime/__fixtures__/agent-entry.eve-1.28.0.json" with { type: "json" };
import compiledManifest from "../runtime/__fixtures__/compiled-agent-manifest.eve-1.0.0.json" with { type: "json" };
import {
  agentEntryDataModule,
  agentEntryModule,
  FIXTURE_STRING_MODELS,
} from "../runtime/compiled-agent-output.test-support.js";
import { staticModelsFromBuildOutput } from "../runtime/discovery-artifacts.js";
import {
  modelGatewayValidationError,
  modelGatewayValidationFails,
  modelGatewayValidationLog,
  validateModelGatewayModels,
} from "./model-gateway-validation.js";

const active = {
  [MODEL_GATEWAY_ENV.kind]: "litellm",
  [MODEL_GATEWAY_ENV.url]: "https://llm.example/v1",
  [MODEL_GATEWAY_ENV.key]: "sk-project",
};

// Every fixture is trimmed from a real `eve build` of the same Agent: the
// root names "vendor/root" with compaction model "vendor/compact", and its
// subagents are child ("vendor/child"), its nested grand ("vendor/grand"),
// custom (an authored model object with provider "custom"), and gw (an
// authored model object with provider "gateway").
const STRING_MODELS = FIXTURE_STRING_MODELS;

describe("staticModelsFromBuildOutput", () => {
  test("reads every string model from the compiled agent manifest of eve 1.0 to 1.10", () => {
    // eve flattens nested subagents into the root's `subagents` list and keeps
    // each one's compiled config under `agent`.
    expect(
      staticModelsFromBuildOutput({
        compiledManifest: JSON.stringify(compiledManifest),
        agentEntry: null,
      }),
    ).toEqual({ ids: STRING_MODELS, unnamed: [] });
  });

  test("reads every string model from the agent entry of eve 1.11", () => {
    // eve 1.11 stopped writing the manifest; the same compiled configs are
    // the `nodes` of the graph its agent entry module embeds, root first.
    expect(
      staticModelsFromBuildOutput({
        compiledManifest: null,
        agentEntry: agentEntryModule(agentEntryGraph),
      }),
    ).toEqual({ ids: STRING_MODELS, unnamed: [] });
  });

  test("reads every string model from the agent entry data of eve 1.12 to 1.25", () => {
    // eve 1.12 moved the graph out of the `createAgentEntry` call into its own
    // `agentEntryData` export; the compiled configs are unchanged.
    expect(
      staticModelsFromBuildOutput({
        compiledManifest: null,
        agentEntry: agentEntryDataModule(agentEntryDataGraph),
      }),
    ).toEqual({ ids: STRING_MODELS, unnamed: [] });
  });

  test("reads every string model from the slots and static configs of eve 1.26 and later", () => {
    // Bundle format 2 keeps only configs that are plain JSON, with the model as
    // a bare string. It names a file-form subagent's module, never its model.
    expect(
      staticModelsFromBuildOutput({
        compiledManifest: null,
        agentEntry: agentEntryDataModule(agentEntrySlotsGraph, 2),
      }),
    ).toEqual({
      ids: STRING_MODELS,
      unnamed: ["subagents/custom.ts", "subagents/filechild.ts", "subagents/gw.ts"],
    });
  });

  test("names the agents whose config eve 1.26 and later leave out, with the models it kept", () => {
    // What a model object, a function or a schema in a config does to it.
    const { "subagents/child::agent.ts": _child, ...kept } = agentEntrySlotsGraph.staticResources;
    const { "agent.ts": _root, ...withoutRoot } = kept;
    const read = (staticResources: unknown) =>
      staticModelsFromBuildOutput({
        compiledManifest: null,
        agentEntry: agentEntryDataModule({ ...agentEntrySlotsGraph, staticResources }, 2),
      });
    expect(read(kept)).toMatchObject({
      ids: ["vendor/root", "vendor/compact", "vendor/grand"],
      unnamed: expect.arrayContaining(["subagents/child"]),
    });
    expect(read(withoutRoot)).toMatchObject({
      ids: ["vendor/grand"],
      unnamed: expect.arrayContaining(["root agent", "subagents/child"]),
    });
  });

  test("reads the models of subagents written inside an eve 1.26 agent config", () => {
    expect(
      staticModelsFromBuildOutput({
        compiledManifest: null,
        agentEntry: agentEntryDataModule(
          {
            nodeSlots: { __root__: { configSourceId: "agent.mts", subagents: {} } },
            staticResources: {
              "agent.mts": {
                model: "vendor/root",
                subagents: { inl: { description: "i", model: "vendor/inline" } },
              },
            },
          },
          2,
        ),
      }),
    ).toEqual({ ids: ["vendor/root", "vendor/inline"], unnamed: [] });
  });

  test("leaves out authored model objects, which never call the injected provider", () => {
    // Both carry a `source`: eve loads the object from the Agent's module and
    // calls it directly, whether its provider is external or AI Gateway.
    for (const output of [
      { compiledManifest: JSON.stringify(compiledManifest), agentEntry: null },
      { compiledManifest: null, agentEntry: agentEntryModule(agentEntryGraph) },
      { compiledManifest: null, agentEntry: agentEntryDataModule(agentEntryDataGraph) },
      { compiledManifest: null, agentEntry: agentEntryDataModule(agentEntrySlotsGraph, 2) },
    ]) {
      const { ids } = staticModelsFromBuildOutput(output)!;
      expect(ids).not.toContain("custom/private-model");
      expect(ids).not.toContain("gateway/vendor/gw-object");
    }
  });

  test("finds no models in an Agent whose models are all chosen at run time", () => {
    expect(
      staticModelsFromBuildOutput({
        compiledManifest: null,
        agentEntry: agentEntryModule({ nodes: { __root__: { config: { dynamicModel: true } } } }),
      }),
    ).toEqual({ ids: [], unnamed: [] });
  });

  test("cannot read build output it does not recognize, rather than finding no models", () => {
    for (const output of [
      { compiledManifest: null, agentEntry: null },
      { compiledManifest: "{", agentEntry: null },
      { compiledManifest: JSON.stringify({ kind: "something-else" }), agentEntry: null },
      { compiledManifest: null, agentEntry: "export default {};\n" },
      { compiledManifest: null, agentEntry: agentEntryModule({ graph: {} }) },
      {
        compiledManifest: null,
        agentEntry: agentEntryModule(agentEntryGraph).replace(
          "createAgentEntry({",
          "createAgentEntry({,",
        ),
      },
      { compiledManifest: null, agentEntry: agentEntryDataModule({ graph: {} }) },
      { compiledManifest: null, agentEntry: agentEntryDataModule({ nodeSlots: {} }, 2) },
      {
        compiledManifest: null,
        agentEntry: agentEntryDataModule(agentEntryDataGraph).replace(
          "agentEntryData = {",
          "agentEntryData = {,",
        ),
      },
      {
        // Two graphs cannot both be the one the build ran.
        compiledManifest: null,
        agentEntry:
          agentEntryDataModule(agentEntryDataGraph) +
          `export const agentEntryData = ${JSON.stringify(agentEntryDataGraph)};\n`,
      },
    ]) {
      expect(staticModelsFromBuildOutput(output)).toBeNull();
    }
  });
});

describe("validateModelGatewayModels", () => {
  test("skips a project that uses no Model Gateway", async () => {
    const listModels = vi.fn();
    await expect(
      validateModelGatewayModels({
        env: { ...active, [MODEL_GATEWAY_ENV.kind]: "" },
        models: { ids: ["a/b"], unnamed: [] },
        listModels,
      }),
    ).resolves.toEqual({ status: "skipped" });
    expect(listModels).not.toHaveBeenCalled();
  });

  test("fails the deploy when the Agent's models could not be read from the build", async () => {
    // An unreadable build output is not an Agent with no models: skipping
    // the check would let every model the gateway does not offer reach a
    // live turn unchecked.
    const listModels = vi.fn();
    const result = await validateModelGatewayModels({ env: active, models: null, listModels });
    expect(result).toEqual({ status: "unreadable", baseUrl: "https://llm.example/v1" });
    expect(listModels).not.toHaveBeenCalled();
    expect(modelGatewayValidationFails(result)).toBe(true);
    expect(modelGatewayValidationLog(result)).toEqual([
      "ERROR: could not read the Agent's model IDs from eve's build output, so they cannot be checked against the Model Gateway at https://llm.example/v1. This is an Eveland defect for an eve version it hosts; report it with the build log.",
    ]);
    expect(modelGatewayValidationFails(result) && modelGatewayValidationError(result).message).toBe(
      "Could not read the Agent's model IDs to check them against the Model Gateway at https://llm.example/v1. See the build log.",
    );
  });

  test("deploys an Agent whose models are not named, and says which were not checked", async () => {
    // Its models may be objects that call their own provider, so neither a key
    // nor the gateway's list says anything about them.
    const listModels = vi.fn();
    const result = await validateModelGatewayModels({
      env: active,
      models: { ids: [], unnamed: ["root agent", "subagents/quick.ts"] },
      listModels,
    });
    expect(listModels).not.toHaveBeenCalled();
    expect(modelGatewayValidationFails(result)).toBe(false);
    expect(modelGatewayValidationLog(result)).toEqual([
      expect.stringMatching(
        /^Not checked against the Model Gateway: root agent, subagents\/quick\.ts\./,
      ),
    ]);
  });

  test("needs no model IDs from a project that uses no Model Gateway", async () => {
    await expect(
      validateModelGatewayModels({
        env: { ...active, [MODEL_GATEWAY_ENV.kind]: "" },
        models: null,
      }),
    ).resolves.toEqual({ status: "skipped" });
  });

  test("checks the models with the project's own key", async () => {
    const listModels = vi.fn(async () => ["anthropic/claude-sonnet-4.5"]);
    await expect(
      validateModelGatewayModels({
        env: active,
        models: { ids: ["anthropic/claude-sonnet-4.5"], unnamed: [] },
        listModels,
      }),
    ).resolves.toEqual({ status: "ok", checked: ["anthropic/claude-sonnet-4.5"], unnamed: [] });
    expect(listModels).toHaveBeenCalledWith({
      baseUrl: "https://llm.example/v1",
      apiKey: "sk-project",
    });
  });

  test("lists Vercel AI Gateway's models at its fixed address for the vercel kind", async () => {
    const listModels = vi.fn(async () => ["anthropic/claude-sonnet-4.5"]);
    await expect(
      validateModelGatewayModels({
        env: {
          [MODEL_GATEWAY_ENV.kind]: "vercel",
          [MODEL_GATEWAY_ENV.url]: "",
          [MODEL_GATEWAY_ENV.key]: "vck",
        },
        models: { ids: ["anthropic/claude-sonnet-4.5"], unnamed: [] },
        listModels,
      }),
    ).resolves.toEqual({ status: "ok", checked: ["anthropic/claude-sonnet-4.5"], unnamed: [] });
    expect(listModels).toHaveBeenCalledWith({
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      apiKey: "vck",
    });
  });

  test("cannot check without the project's key, and only warns: the call fails on its own", async () => {
    const listModels = vi.fn();
    const result = await validateModelGatewayModels({
      env: { ...active, [MODEL_GATEWAY_ENV.key]: "" },
      models: { ids: ["anthropic/claude-sonnet-4.5"], unnamed: [] },
      listModels,
    });
    expect(result).toEqual({ status: "no-key", baseUrl: "https://llm.example/v1" });
    expect(listModels).not.toHaveBeenCalled();
    expect(modelGatewayValidationLog(result)).toEqual([
      "WARNING: AI_GATEWAY_API_KEY is not set, so model calls to the Model Gateway at https://llm.example/v1 will fail. Set it in the project's environment.",
    ]);
  });

  test("reports a key the gateway rejects, naming the gateway", async () => {
    const result = await validateModelGatewayModels({
      env: active,
      models: { ids: ["anthropic/claude-sonnet-4.5"], unnamed: [] },
      listModels: async () => {
        throw new ModelGatewayRequestError("Model Gateway responded with HTTP 401", 401);
      },
    });
    expect(result).toEqual({ status: "rejected", baseUrl: "https://llm.example/v1" });
    expect(modelGatewayValidationLog(result)).toEqual([
      "ERROR: the Model Gateway at https://llm.example/v1 rejected this project's AI_GATEWAY_API_KEY (HTTP 401). Set a key issued by that gateway, or opt the project out of the Model Gateway.",
    ]);
  });

  test("names each missing model with the closest IDs the gateway does offer", async () => {
    const result = await validateModelGatewayModels({
      env: active,
      models: { ids: ["anthropic/claude-sonnet-4.5", "openai/gpt-5"], unnamed: [] },
      listModels: async () => [
        "anthropic/claude-sonnet-4-5",
        "anthropic/claude-opus-4.1",
        "openai/gpt-5",
      ],
    });
    expect(result).toEqual({
      status: "missing",
      baseUrl: "https://llm.example/v1",
      missing: [
        { id: "anthropic/claude-sonnet-4.5", suggestions: ["anthropic/claude-sonnet-4-5"] },
      ],
    });
    expect(modelGatewayValidationLog(result).join("\n")).toMatch(
      /anthropic\/claude-sonnet-4\.5 .*not offered by the Model Gateway at https:\/\/llm\.example\/v1 .*did you mean anthropic\/claude-sonnet-4-5/,
    );
  });

  test("warns instead of failing when the gateway cannot list its models", async () => {
    const result = await validateModelGatewayModels({
      env: active,
      models: { ids: ["anthropic/claude-sonnet-4.5"], unnamed: [] },
      listModels: async () => {
        throw new Error("Model Gateway responded with HTTP 503");
      },
    });
    expect(result).toEqual({
      status: "unavailable",
      baseUrl: "https://llm.example/v1",
      error: "Model Gateway responded with HTTP 503",
    });
    expect(modelGatewayValidationLog(result)).toEqual([
      "WARNING: could not check the Agent's models against the Model Gateway at https://llm.example/v1 (Model Gateway responded with HTTP 503); deploying anyway.",
    ]);
  });
});
