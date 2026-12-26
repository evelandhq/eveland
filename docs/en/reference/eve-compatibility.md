---
title: Eve compatibility
description: Which Eve versions Eveland hosts, how a project declares Eve, and how the window is enforced.
---

Eveland hosts Eve `>=1.0.0 <1.29.0`, verified at `1.28.0`. The floor stays at `1.0.0` for the whole 1.x line; verifying a newer minor raises the ceiling, so a Release that was inside the window when it was built stays inside it. A new Eve minor is not hosted until Eveland has reviewed it and rerun its compatibility suites against it, even though Eve keeps its stable APIs compatible across 1.x.

## Declaring Eve

Declare `eve` in the project's `package.json` `dependencies` (or `devDependencies`) with any npm range that can resolve inside the window. The caret range `eve init` writes, `"^1.28.0"`, is accepted, as are `"~1.28.0"`, `"1.28.0"`, `"1.0.0"`, and `"1.x"`. A range that cannot resolve inside the window (`"0.83.3"`, `"1.0.0-rc.2"`, `"^2.0.0"`) and a specifier that is not a version range (`"latest"`, a git URL, `workspace:`) are refused.

Commit a lockfile. A range such as `^1.28.0` resolves to the newest matching Eve at build time, and once Eve publishes a minor that Eveland has not verified yet, a build without a lockfile installs it and fails. Pin `~1.28.0` instead if you want builds without a lockfile to stay on the verified minor.

## Enforcement

- **Import and preflight.** The declared specifier must be able to resolve inside the window. The `eveland deploy` CLI runs the same check locally against the range the instance reports at `GET /api/instance` (`eve.supportedRange`), before uploading anything.
- **Build.** The build reads the Eve version it actually installed (`node_modules/eve`). If it is outside the window, or cannot be read, the build fails and no Release is recorded. The installed version is stored on the Release and shown in the Dashboard.

Nothing after the build re-checks the version: every Release is inside the window by construction.

## Version pairing

| Component                                       | Version                              |
| ----------------------------------------------- | ------------------------------------ |
| Eve, in Agent projects                          | `>=1.0.0 <1.29.0`, verified `1.28.0` |
| `eveland` SDK, in Agent projects                | peer dependency `eve >=1.0.0 <2.0.0` |
| Workflow World, injected into every new Release | `@evelandhq/workflow-world@2.4.0`    |
| Sandbox, run by the worker                      | `@evelandhq/sandbox-bwrap` `^2.0.2`  |

## Protocol baseline

These are the Eve surfaces Eveland reads. The architecture tests assert them against the installed Eve, so raising the ceiling reruns them.

| Surface                                 | Value                                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Session stream                          | v27 (`x-eve-stream-version: 27`); the Playground bundles the `eve/client` that reads it, and the Agent Gateway forwards the stream verbatim |
| Discovery manifest                      | 16, read only for Extension mounts before the build; the build summary reads `eve info --json`                                              |
| Workflow storage                        | spec 9 (single orchestrator), the only generation the shared World creates                                                                  |
| Workflow World capabilities Eve keys on | `atomicStartHook`, `deploymentAffinity`, `hookForceClaim` with active `hookRetention`                                                       |
| OpenTelemetry agent trace schema        | 4                                                                                                                                           |

Notes for Agent authors:

- `localDev()` admits nothing under `eve start`; authenticate deployed Agents with `evelandIdentity()`, `httpBasic()`, or OIDC.
- Eveland injects its bwrap sandbox into every Release. An authored sandbox module keeps its `prepare` and selector, but `DefaultSandbox`, `DockerSandbox`, `VercelSandbox`, and `JustBashSandbox` build the bwrap environment, so provider-specific options such as images and Dockerfiles are ignored. Eve 1.6 added `HostSandbox`, which runs commands on the host without isolation; a build that uses it fails. Eve 1.1 added the standard sandbox option `idleTimeoutMs`; Eveland keeps it along with `prepare`, and the bwrap provider stops an idle session's sandbox processes while keeping its `/workspace`.
- Since Eve 1.10 a session's channel routes answer only the callers recorded when it was created. A session an Eveland schedule starts belongs to the Agent's runtime principal, so to let people continue or watch it over HTTP, admit them with `eveChannel({ sessionAccess })`. The Playground and open-access callers keep one principal per project and are unaffected. Since Eve 1.19 the rule also receives `channelAddress`, the address the session was created with; a session an Eveland schedule starts was created by the platform's Scheduler Channel, not by `eveChannel`, so a rule that admits by address must deny one it does not recognise.
- Eve 1.26 to 1.28 give a directory-form subagent the root agent's config, model and description included, when the subagent's own config cannot be written as JSON (a model object, a function, a schema) and both files are named `agent.ts`. Releases Eveland builds are not affected, because Eveland generates the root config as `agent.mts`; `eve dev` and your own `eve build` are. Name the root config `agent.mts` to avoid it there. A subagent config named `agent.mts` would meet the same problem on Eveland, so keep those `agent.ts`.
- `chatgpt()` models are local-only: there is no Codex sign-in inside a deployment. Use an AI Gateway or a server-authenticated model.
- A prebuilt Extension must be built against Eve 1.x.
- Eveland sets `EVE_TELEMETRY_DISABLED` for every build and Deployment it runs.

## Behavior the Model Gateway relies on

The [Model Gateway](/docs/reference/model-gateway) depends on Eve behavior that no Eve API promises, so raising the ceiling also reruns `pnpm --filter @evelandhq/worker smoke:model-gateway` (with `EVE_VERSION` set to the candidate) against a real install:

- `eve build` trusts a seeded `.eve/cache/model-catalog.json` (`kind: "eve-model-catalog-cache"`, `version: 2`) whose `fetchedAt` is under five minutes old;
- an instrumentation's `setup` runs after every instrumentation module has loaded, and `eve start` and `eve dev` resolve a string model ID through `globalThis.AI_SDK_DEFAULT_PROVIDER`;
- Eve records `providerMetadata.gateway.cost` as `usage.recorded` `costUsd`.

## Deeper reference

- [Known limitations](/docs/reference/known-limitations): Eve features Eveland does not host
- [Source import](/docs/reference/source-import): preflight validation and dependency scanning
- [Deploy your first agent](/docs/agents/first-deployment): project import and build quickstart
- [Upgrade and rollback](/docs/operations/upgrades): platform updates and Eve dependency lifecycle
