import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  isSupportedEveVersion,
  unsupportedEveVersionMessage,
} from "@evelandhq/core/eve-compatibility";
import type { ReleaseDiscovery, StaticModels } from "./types.js";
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

export async function readReleaseStaticModels(releaseDir: string): Promise<StaticModels | null> {
  const read = (relativePath: string) =>
    readFile(path.join(releaseDir, relativePath), "utf8").catch(() => null);
  return staticModelsFromBuildOutput({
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

/**
 * The schedules `eve info --json` lists that no schedule file accounts for:
 * the ones written inside `agent.ts` (eve 1.26), named as eve names them.
 *
 * The platform scheduler dispatches the schedules it finds as files, whose
 * keys are `definitionKeys`, and eve's own scheduler is off in a Deployment,
 * so nothing would ever run these. eve names a file in a folder by its path
 * or, in 1.28, by its file name, behind the mount's name for an Extension's.
 */
export function schedulesOutsideFiles(eveInfo: unknown, definitionKeys: string[]): string[] {
  const listed = recordField(eveInfo, "schedules");
  if (!Array.isArray(listed)) return [];
  const names = listed.filter((name): name is string => typeof name === "string");
  const take = (matches: (name: string) => boolean): boolean => {
    const index = names.findIndex(matches);
    if (index >= 0) names.splice(index, 1);
    return index >= 0;
  };
  const renamed = definitionKeys.filter((key) => !take((name) => name === key));
  for (const key of renamed) {
    const file = path.posix.basename(key);
    take((name) => name === file || name.endsWith(`__${file}`));
  }
  return names;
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

/** Compiled agent configs, and the agents whose config the output leaves out. */
type AgentConfigs = { configs: Record<string, unknown>[]; unnamed: string[] };

/**
 * The string models the build compiled, root first, deduplicated: each
 * agent's `model` and `compaction.model`, for the root and for every declared
 * subagent, nested ones included.
 *
 * Only a model authored as a string reaches the injected default provider.
 * An authored model object -- whatever its provider, AI Gateway included --
 * is loaded from the Agent's module and called directly, and it is left out.
 * A dynamically selected model cannot be known before it runs. Up to eve 1.25
 * the output marks both (`source`, `dynamicModel`). From eve 1.26 it holds a
 * config only when all of it can be written as JSON, so an agent that has a
 * model object, a function or a schema anywhere in its config is reported as
 * `unnamed`, even if its model is a string.
 *
 * Null when neither output is there in a shape recognized here: that is not
 * an Agent without models, and the caller must not treat it as one.
 */
export function staticModelsFromBuildOutput(output: CompiledAgentOutput): StaticModels | null {
  const agents =
    output.compiledManifest !== null
      ? manifestAgentConfigs(parseJson(output.compiledManifest))
      : output.agentEntry !== null
        ? agentEntryConfigs(output.agentEntry)
        : null;
  if (agents === null) return null;
  const ids = agents.configs.flatMap(configModelIds);
  return { ids: [...new Set(ids)], unnamed: agents.unnamed };
}

/** The string models of one config and, from eve 1.26, of the subagents written inside it. */
function configModelIds(config: Record<string, unknown>): string[] {
  const own = [config.model, recordField(config.compaction, "model")].flatMap(
    (model) => stringModelIdOf(model) ?? [],
  );
  const inline = isRecord(config.subagents) ? Object.values(config.subagents) : [];
  return [...own, ...inline.filter(isRecord).flatMap(configModelIds)];
}

/**
 * eve 1.0 to 1.10: the root's config, then each subagent's, which eve
 * flattens into the root's `subagents` list with its config under `agent`.
 */
function manifestAgentConfigs(manifest: unknown): AgentConfigs | null {
  if (!isRecord(manifest) || !isRecord(manifest.config)) return null;
  const configs = [manifest.config];
  for (const subagent of Array.isArray(manifest.subagents) ? manifest.subagents : []) {
    const config = recordField(recordField(subagent, "agent"), "config");
    if (isRecord(config)) configs.push(config);
  }
  return { configs, unnamed: [] };
}

/**
 * The agent entry module's compiled graph is one JSON literal. eve 1.11 passes
 * it to `createAgentEntry` inline; eve 1.12 and later export it as
 * `agentEntryData` for the portable bundle to call `createAgentEntry` with.
 */
const AGENT_ENTRY_GRAPH_LAYOUTS = [
  { opening: "export const agentEntry = createAgentEntry(", closing: ");\n" },
  { opening: "export const agentEntryData = ", closing: ";\n" },
] as const;

function agentEntryConfigs(source: string): AgentConfigs | null {
  const graphs = AGENT_ENTRY_GRAPH_LAYOUTS.flatMap(({ opening, closing }) => {
    const start = source.indexOf(opening);
    if (start < 0) return [];
    // A module naming its graph twice cannot say which one the build runs.
    if (source.indexOf(opening, start + 1) >= 0) return [undefined];
    const end = source.indexOf(closing, start + opening.length);
    return [end < 0 ? undefined : parseJson(source.slice(start + opening.length, end))];
  });
  if (graphs.length !== 1) return null;
  return nodeConfigs(graphs[0]) ?? slotConfigs(graphs[0]);
}

const ROOT_NODE_ID = "__root__";

/** eve 1.11 to 1.25: `nodes` holds every agent's config by node ID, the root first. */
function nodeConfigs(graph: unknown): AgentConfigs | null {
  const nodes = recordField(graph, "nodes");
  if (!isRecord(nodes) || !isRecord(recordField(nodes[ROOT_NODE_ID], "config"))) return null;
  const configs = Object.values(nodes)
    .map((node) => recordField(node, "config"))
    .filter(isRecord);
  return { configs, unnamed: [] };
}

/**
 * eve 1.26 and later (bundle format 2): `nodeSlots` names each directory-form
 * agent's config module, and `staticResources` holds the ones that are plain
 * JSON, keyed by that module, prefixed with the node ID for a subagent. A
 * file-form subagent is never a node, only a module its parent's slots name.
 */
function slotConfigs(graph: unknown): AgentConfigs | null {
  const slots = recordField(graph, "nodeSlots");
  const resources = recordField(graph, "staticResources");
  if (!isRecord(slots) || !isRecord(slots[ROOT_NODE_ID]) || !isRecord(resources)) return null;
  const found: AgentConfigs = { configs: [], unnamed: [] };
  const subagentIds = Object.keys(slots)
    .filter((nodeId) => nodeId !== ROOT_NODE_ID)
    .sort();
  for (const nodeId of [ROOT_NODE_ID, ...subagentIds]) {
    const isRoot = nodeId === ROOT_NODE_ID;
    const slot = slots[nodeId];
    const sourceId = String(recordField(slot, "configSourceId"));
    const config = resources[isRoot ? sourceId : `${nodeId}::${sourceId}`];
    if (isRecord(config)) found.configs.push(config);
    // A subagent that sets no model runs its parent's; a root without one runs
    // eve's default, which the output does not name.
    if (!isRecord(config) || (isRoot && config.model === undefined)) {
      found.unnamed.push(isRoot ? "root agent" : agentPath(nodeId));
    }
    const subagents = recordField(slot, "subagents");
    for (const subagent of isRecord(subagents) ? Object.values(subagents) : []) {
      const file = recordField(subagent, "sourceId");
      if (recordField(subagent, "kind") !== "module" || typeof file !== "string") continue;
      found.unnamed.push(isRoot ? file : `${agentPath(nodeId)}/${file}`);
    }
  }
  return found;
}

/** A node ID joins nested agents with `::`; the owner knows them as a path. */
function agentPath(nodeId: string): string {
  return nodeId.replaceAll("::", "/");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function stringModelIdOf(model: unknown): string | undefined {
  // A string from eve 1.26 on; before, a record that says where it came from.
  if (typeof model === "string") return model || undefined;
  if (!isRecord(model) || model.source !== undefined) return undefined;
  return typeof model.id === "string" && model.id.length > 0 ? model.id : undefined;
}

function recordField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
