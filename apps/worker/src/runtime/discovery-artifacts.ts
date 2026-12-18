import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  isSupportedEveVersion,
  unsupportedEveVersionMessage,
} from "@evelandhq/core/eve-compatibility";
import type { ReleaseDiscovery } from "./types.js";
import {
  parseSchedulerDefinitions,
  SCHEDULER_DEFINITIONS_RELEASE_PATH,
  type SchedulerDefinition,
} from "@evelandhq/agent-scheduler";

/**
 * Where the build keeps the output of the `eve info --json` it runs after
 * `eve build`, on the same installed tree. Once a Release is built this output
 * -- not the platform's pre-install static file scan -- is the authority on
 * what the agent contains. The summary is informational; scheduler definitions
 * are read separately below and are a required deployment artifact.
 */
export const EVE_INFO_RELEASE_PATH = ".eveland/eve-info.json";

/** The build's `eve info --json` command, saving its output for the summary. */
export const EVE_INFO_SAVE_COMMAND = `npx eve info --json > ${EVE_INFO_RELEASE_PATH}`;

/**
 * Parses saved `eve info --json` output. eve prints one JSON object, which a
 * line of CLI output may precede, so parsing starts at the first `{`.
 * Unparseable output is null: the summary is informational.
 */
export function parseEveInfoOutput(output: string): unknown {
  const start = output.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(output.slice(start)) as unknown;
  } catch {
    return null;
  }
}

/**
 * Where `eve build` leaves the compiled configuration of the root agent and
 * every subagent, read only for the static model IDs they name: eve 1.0 to
 * 1.10 write it as a JSON manifest, eve 1.11 and later embed it in the agent
 * entry module. A build writes exactly one of them.
 */
export const COMPILED_AGENT_MANIFEST_RELEASE_PATH =
  ".output/.eve/compile/compiled-agent-manifest.json";
export const AGENT_ENTRY_RELEASE_PATH = ".output/.eve/compile/agent-entry.mjs";

/** The raw build output the static model IDs are read from; null where absent. */
export type CompiledAgentOutput = {
  compiledManifest: string | null;
  agentEntry: string | null;
};

export async function readReleaseStaticModelIds(releaseDir: string): Promise<string[] | null> {
  const read = (relativePath: string) =>
    readFile(path.join(releaseDir, relativePath), "utf8").catch(() => null);
  return staticModelIdsFromBuildOutput({
    compiledManifest: await read(COMPILED_AGENT_MANIFEST_RELEASE_PATH),
    agentEntry: await read(AGENT_ENTRY_RELEASE_PATH),
  });
}

/**
 * Refuses a build whose installed eve is outside the hosted window. The
 * declared specifier only had to be able to resolve inside it (`^1.0.0` may
 * install a newer, unverified minor), so the version the build actually
 * installed is what decides whether the Release can exist. An unreadable
 * version cannot be verified and is refused too.
 */
export function assertHostedEveVersion(resolvedEveVersion: string | null): void {
  if (!isSupportedEveVersion(resolvedEveVersion)) {
    throw new Error(unsupportedEveVersionMessage(resolvedEveVersion));
  }
}

export async function readReleaseDiscovery(releaseDir: string): Promise<ReleaseDiscovery> {
  const resolvedEveVersion = await readResolvedEveVersion(releaseDir);
  assertHostedEveVersion(resolvedEveVersion);
  let eveInfo: unknown = null;
  try {
    eveInfo = parseEveInfoOutput(
      await readFile(path.join(releaseDir, EVE_INFO_RELEASE_PATH), "utf8"),
    );
  } catch {
    // Informational: absent output records no build summary.
  }
  return { eveInfo, resolvedEveVersion };
}

export async function readReleaseSchedulerDefinitions(
  releaseDir: string,
): Promise<SchedulerDefinition[]> {
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(path.join(releaseDir, SCHEDULER_DEFINITIONS_RELEASE_PATH), "utf8"),
    ) as unknown;
  } catch (error) {
    throw new Error(
      `Required scheduler definitions could not be read from ${SCHEDULER_DEFINITIONS_RELEASE_PATH}.`,
      { cause: error },
    );
  }
  const definitions = parseSchedulerDefinitions(value);
  if (!definitions) {
    throw new Error(
      `Invalid scheduler definitions in ${SCHEDULER_DEFINITIONS_RELEASE_PATH}; refusing to deploy untrusted build output.`,
    );
  }
  return definitions;
}

async function readResolvedEveVersion(releaseDir: string): Promise<string | null> {
  try {
    const pkg = JSON.parse(
      await readFile(path.join(releaseDir, "node_modules", "eve", "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * The string model IDs the build compiled, root first, deduplicated: each
 * agent's `config.model` and `config.compaction.model`, for the root and for
 * every declared subagent, nested ones included.
 *
 * Only a model authored as a string reaches the injected default provider.
 * An authored model object -- whatever its provider, AI Gateway included --
 * is loaded from the Agent's module and called directly; eve marks it with a
 * `source`, and it is left out. A dynamically selected model compiles to
 * `dynamicModel` and cannot be known before it runs.
 *
 * Null when neither output is there in a shape recognized here: that is not
 * an Agent without models, and the caller must not treat it as one.
 */
export function staticModelIdsFromBuildOutput(output: CompiledAgentOutput): string[] | null {
  const configs =
    output.compiledManifest !== null
      ? manifestAgentConfigs(parseJson(output.compiledManifest))
      : output.agentEntry !== null
        ? agentEntryConfigs(output.agentEntry)
        : null;
  if (configs === null) return null;
  const ids = new Set<string>();
  for (const config of configs) {
    for (const model of [config.model, recordField(config.compaction, "model")]) {
      const id = stringModelIdOf(model);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

/**
 * eve 1.0 to 1.10: the root's config, then each subagent's, which eve
 * flattens into the root's `subagents` list with its config under `agent`.
 */
function manifestAgentConfigs(manifest: unknown): Record<string, unknown>[] | null {
  if (!isRecord(manifest) || !isRecord(manifest.config)) return null;
  const configs = [manifest.config];
  for (const subagent of Array.isArray(manifest.subagents) ? manifest.subagents : []) {
    const config = recordField(recordField(subagent, "agent"), "config");
    if (isRecord(config)) configs.push(config);
  }
  return configs;
}

/**
 * The agent entry module's compiled graph is one JSON literal, whose `nodes`
 * hold every agent's config keyed by node ID, the root as `__root__` and
 * first. eve 1.11 passes it to `createAgentEntry` inline; eve 1.12 and later
 * export it as `agentEntryData` for the portable bundle to call
 * `createAgentEntry` with. The graph is the same either way.
 */
const AGENT_ENTRY_GRAPH_LAYOUTS = [
  { opening: "export const agentEntry = createAgentEntry(", closing: ");\n" },
  { opening: "export const agentEntryData = ", closing: ";\n" },
] as const;

function agentEntryConfigs(source: string): Record<string, unknown>[] | null {
  const graphs = AGENT_ENTRY_GRAPH_LAYOUTS.flatMap(({ opening, closing }) => {
    const start = source.indexOf(opening);
    if (start < 0) return [];
    // A module naming its graph twice cannot say which one the build runs.
    if (source.indexOf(opening, start + 1) >= 0) return [undefined];
    const end = source.indexOf(closing, start + opening.length);
    return [end < 0 ? undefined : parseJson(source.slice(start + opening.length, end))];
  });
  if (graphs.length !== 1) return null;
  const nodes = recordField(graphs[0], "nodes");
  if (!isRecord(nodes) || !isRecord(recordField(nodes.__root__, "config"))) return null;
  return Object.values(nodes)
    .map((node) => recordField(node, "config"))
    .filter((config): config is Record<string, unknown> => isRecord(config));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function stringModelIdOf(model: unknown): string | undefined {
  if (!isRecord(model) || model.source !== undefined) return undefined;
  return typeof model.id === "string" && model.id.length > 0 ? model.id : undefined;
}

function recordField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
