import {
  MODEL_GATEWAY_ENV,
  isModelGatewayKind,
  modelGatewayModelsBaseUrl,
} from "@evelandhq/core/model-gateway";
import {
  ModelGatewayRequestError,
  listGatewayModelIds,
} from "@evelandhq/core/server/model-gateway-client";
import type { StaticModels } from "../runtime/types.js";

/**
 * Deploy-time check that the gateway accepts the project's key and offers
 * every model the Agent names.
 *
 * Runs only for a Release that carries the injected provider: without it no
 * model call reaches the gateway, so nothing about the gateway can fail one.
 *
 * Static model IDs come from eve's compiled build output: every model the
 * root agent and its declared subagents name as a string, the ones the
 * injected provider serves (see staticModelsFromBuildOutput). An authored model
 * object calls its own provider and is not checked; a dynamically selected
 * model cannot be known before it runs and is not checked. Nor is an agent
 * whose model the build output does not name, which the log says. The list is
 * asked for with the project's own AI_GATEWAY_API_KEY, so a per-key model
 * restriction on the gateway counts too.
 *
 * Fails the deploy: a key the gateway rejects (HTTP 401), a model the
 * gateway explicitly does not offer (with the closest IDs it does offer), and
 * a build output the model IDs could not be read from -- that is a platform
 * defect for a hosted eve, and skipping the check would hide it.
 * Only warns: a project with no key -- Eveland never supplies one, and the
 * model call then fails on its own -- and a gateway that cannot list its
 * models, since the list is a reference rather than a fact Eveland can prove.
 * Every outcome names the gateway's address.
 */

export type ModelGatewayValidationResult =
  | { status: "skipped" }
  | { status: "ok"; checked: string[]; unnamed: string[] }
  | { status: "no-key"; baseUrl: string }
  | { status: "rejected"; baseUrl: string }
  | { status: "missing"; baseUrl: string; missing: Array<{ id: string; suggestions: string[] }> }
  | { status: "unavailable"; baseUrl: string; error: string }
  | { status: "unreadable"; baseUrl: string };

type FailingResult = Extract<
  ModelGatewayValidationResult,
  { status: "rejected" | "missing" | "unreadable" }
>;

export async function validateModelGatewayModels(input: {
  env: Readonly<Record<string, string>>;
  /** Null when the build output could not be read; see staticModelsFromBuildOutput. */
  models: StaticModels | null;
  listModels?: (input: { baseUrl: string; apiKey: string }) => Promise<string[]>;
}): Promise<ModelGatewayValidationResult> {
  const kind = input.env[MODEL_GATEWAY_ENV.kind];
  if (!isModelGatewayKind(kind)) return { status: "skipped" };
  const baseUrl = modelGatewayModelsBaseUrl({
    kind,
    baseUrl: input.env[MODEL_GATEWAY_ENV.url] ?? null,
  });
  if (!baseUrl) return { status: "skipped" };
  if (input.models === null) return { status: "unreadable", baseUrl };
  const { ids, unnamed } = input.models;
  if (ids.length === 0) {
    return unnamed.length === 0 ? { status: "skipped" } : { status: "ok", checked: [], unnamed };
  }
  const apiKey = input.env[MODEL_GATEWAY_ENV.key]?.trim();
  if (!apiKey) return { status: "no-key", baseUrl };

  let offered: string[];
  try {
    offered = await (input.listModels ?? listGatewayModelIds)({ baseUrl, apiKey });
  } catch (error) {
    if (error instanceof ModelGatewayRequestError && error.status === 401) {
      return { status: "rejected", baseUrl };
    }
    return {
      status: "unavailable",
      baseUrl,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const available = new Set(offered);
  const missing = ids
    .filter((id) => !available.has(id))
    .map((id) => ({ id, suggestions: closestIds(id, offered) }));
  return missing.length === 0
    ? { status: "ok", checked: [...ids], unnamed }
    : { status: "missing", baseUrl, missing };
}

/** Whether the result must fail the deploy before anything is recorded or started. */
export function modelGatewayValidationFails(
  result: ModelGatewayValidationResult,
): result is FailingResult {
  return (
    result.status === "rejected" || result.status === "missing" || result.status === "unreadable"
  );
}

export function modelGatewayValidationLog(result: ModelGatewayValidationResult): string[] {
  switch (result.status) {
    case "skipped":
      return [];
    case "ok":
      return [
        ...(result.checked.length > 0
          ? [`Model Gateway offers the Agent's models: ${result.checked.join(", ")}`]
          : []),
        ...(result.unnamed.length > 0
          ? [
              `Not checked against the Model Gateway: ${result.unnamed.join(", ")}. eve's build output does not name the model of an agent whose config holds a model object, a function or a schema, or of a single-file subagent.`,
            ]
          : []),
      ];
    case "no-key":
      return [
        `WARNING: ${MODEL_GATEWAY_ENV.key} is not set, so model calls to the Model Gateway at ${result.baseUrl} will fail. Set it in the project's environment.`,
      ];
    case "rejected":
      return [
        `ERROR: the Model Gateway at ${result.baseUrl} rejected this project's ${MODEL_GATEWAY_ENV.key} (HTTP 401). Set a key issued by that gateway, or opt the project out of the Model Gateway.`,
      ];
    case "unavailable":
      return [
        `WARNING: could not check the Agent's models against the Model Gateway at ${result.baseUrl} (${result.error}); deploying anyway.`,
      ];
    case "unreadable":
      return [
        `ERROR: could not read the Agent's model IDs from eve's build output, so they cannot be checked against the Model Gateway at ${result.baseUrl}. This is an Eveland defect for an eve version it hosts; report it with the build log.`,
      ];
    case "missing":
      return result.missing.map(
        ({ id, suggestions }) =>
          `ERROR: model ${id} is not offered by the Model Gateway at ${result.baseUrl} to this project's key${
            suggestions.length > 0 ? `; did you mean ${suggestions.join(", ")}?` : "."
          } Add it (or an alias with this name) on the gateway, or change the Agent's model.`,
      );
  }
}

/** The deploy failure for a result that fails it; the build log has the detail. */
export function modelGatewayValidationError(result: FailingResult): Error {
  switch (result.status) {
    case "rejected":
      return new Error(
        `The Model Gateway at ${result.baseUrl} rejected this project's ${MODEL_GATEWAY_ENV.key}. See the build log.`,
      );
    case "unreadable":
      return new Error(
        `Could not read the Agent's model IDs to check them against the Model Gateway at ${result.baseUrl}. See the build log.`,
      );
    case "missing":
      return new Error(
        `The Model Gateway at ${result.baseUrl} does not offer ${result.missing.map(({ id }) => id).join(", ")} to this project. See the build log.`,
      );
  }
}

function closestIds(id: string, offered: readonly string[]): string[] {
  const normalized = normalize(id);
  return offered
    .map((candidate) => ({ candidate, distance: editDistance(normalized, normalize(candidate)) }))
    .filter(({ distance }) => distance <= Math.max(2, Math.floor(normalized.length / 8)))
    .sort((left, right) => left.distance - right.distance)
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

function normalize(id: string): string {
  return id.toLowerCase().replace(/[._-]/g, "");
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = previous[j]!;
      previous[j] = Math.min(
        above + 1,
        previous[j - 1]! + 1,
        diagonal + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[right.length]!;
}
