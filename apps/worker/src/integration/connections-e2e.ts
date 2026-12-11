import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { GATEWAY_PORT } from "@evelandhq/core/ports";
import { sealSecret } from "@evelandhq/core/server/sealed-secret";
import { materializeEveFixtureDirectory } from "@evelandhq/core/server/eve-fixture";
import type { DeploymentRecord, ReleaseRecord } from "@evelandhq/core/contracts";
import { createPgliteTestStore } from "@evelandhq/db/test";
import { execa } from "execa";
import { processNextJob } from "../jobs/process.js";
import { createRuntimeAdapterFromEnv } from "../runtime/select.js";
import {
  isCompletedTurnEvent,
  sessionStreamLineEvents,
  watchDelegatedTurn,
} from "./delegated-turn.js";

/**
 * One budget for a whole session read. It has to cover the delegated child
 * run too, which eve holds the root turn for.
 */
const SESSION_STREAM_BUDGET_MS = 60_000;

const APP_SECRET_KEY = process.env.APP_SECRET_KEY ?? "eveland-dev-secret-key-000000000";
const OPENAPI_TOKEN = "managed-openapi-secret-do-not-leak";
const MCP_TOKEN = "managed-mcp-secret-do-not-leak";
const FIXTURE_SOURCE_PATH = fileURLToPath(new URL("./fixtures/connections-e2e", import.meta.url));
const CONNECTION_MODULES = [
  "agent/connections/warehouse.ts",
  "agent/connections/knowledge.ts",
  "agent/connections/signin.ts",
  "agent/subagents/researcher/connections/research.ts",
  "agent/subagents/remote.ts",
] as const;
/** The code the stand-in OAuth provider hands back, and the token it becomes. */
const SIGNIN_CODE = "connections-e2e-code";
const SIGNIN_TOKEN = `signin-${SIGNIN_CODE}`;
const REMOTE_SESSION_ID = "connections-e2e-remote-session";
const SDK_DIR = fileURLToPath(new URL("../../../../packages/eveland", import.meta.url));
/** The user the sign-in and memory proofs act as; memory is scoped per user. */
// Since eve 1.10 a session's routes answer only the callers recorded when it
// was created, so every read of a session sends the headers that created it.
const SMOKE_USER = { "x-connections-e2e-user": "connections-e2e-user" };
const MEMORY_FACT = `memory fact ${randomUUID().slice(0, 8)}`;

type ConnectionServerCounts = {
  openapiCalls: number;
  mcpInitializes: number;
  mcpLists: number;
  mcpCalls: number;
  rejectedAuth: number;
  signinCalls: number;
  /** The callback each remote-agent create request carried. */
  remoteCallbacks: RemoteCallback[];
};

type RemoteCallback = { callId: string; subagentName: string; token: string; url: string };

type PublicGateway = { request: (url: string, init?: RequestInit) => Promise<Response> };

type SessionEvent = { type?: string; data?: unknown };

async function main(): Promise<void> {
  const runtime = createRuntimeAdapterFromEnv();
  const sourceRoot = await mkdtemp(path.join(os.tmpdir(), "eveland-connections-source-"));
  const connectionServer = await startConnectionServer(
    runtime.name === "docker" ? "0.0.0.0" : "127.0.0.1",
    sourceRoot,
  );
  const fixtureOrigin = `${runtime.name === "docker" ? "https://host.docker.internal" : "https://127.0.0.1"}:${connectionServer.port}`;
  const sourcePath = path.join(sourceRoot, "source");
  await materializeEveFixtureDirectory(FIXTURE_SOURCE_PATH, sourcePath);
  await materializeConnectionOrigin(sourcePath, fixtureOrigin);
  // The fixture's `eveland` dependency is the workspace SDK, packed fresh and
  // unpacked into a `file:` directory (source import records text files only),
  // as identity-e2e does.
  const packedSdk = path.join(sourceRoot, "eveland-sdk.tgz");
  await execa("pnpm", ["-C", SDK_DIR, "pack", "--out", packedSdk]);
  await mkdir(path.join(sourcePath, "eveland-sdk"));
  await execa("tar", [
    "-xzf",
    packedSdk,
    "-C",
    path.join(sourcePath, "eveland-sdk"),
    "--strip-components",
    "1",
  ]);

  const { store, close } = await createPgliteTestStore();
  // Turns execute only via the external dispatcher. The helper
  // lives with the infra smokes; the computed specifier keeps this app's
  // typecheck out of the cross-tree import while tsx resolves it at runtime.
  const { startWorkflowRuntime } = (await import(
    new URL("../../../../infra/integration/workflow-runtime.mts", import.meta.url).href
  )) as {
    startWorkflowRuntime: (store: unknown) => Promise<{ stop: () => Promise<void> }>;
  };
  const workflowRuntime = await startWorkflowRuntime(store);
  const project = await store.createProject({
    name: `Managed Connections E2E ${Date.now()}`,
    importKind: "zip",
    sourcePath,
  });
  for (const [key, value] of [
    ["CONNECTION_OPENAPI_TOKEN", OPENAPI_TOKEN],
    ["CONNECTION_MCP_TOKEN", MCP_TOKEN],
    // The fixture uses an ephemeral self-signed certificate. This setting is
    // scoped to the disposable test Agent and never changes platform TLS.
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
  ] as const) {
    await store.upsertSecret(project.id, key, sealSecret(value, APP_SECRET_KEY, "project-secret"));
  }

  const deployments = new Map<string, DeploymentRecord>();
  const releases = new Map<string, ReleaseRecord>();
  const processOptions = { appSecretKey: APP_SECRET_KEY, runtime };
  try {
    assert.equal(
      await processNextJob(store, "connections-e2e", processOptions),
      true,
      "import_source job did not run",
    );
    assert.equal(
      (await store.getProject(project.id))?.status,
      "imported",
      "Connection fixture import failed",
    );

    await store.enqueueJob(project.id, "build_deploy");
    assert.equal(
      await processNextJob(store, "connections-e2e", processOptions),
      true,
      "first build_deploy job did not run",
    );
    const deployment1 = await requireCurrentDeployment(store, project.id, "first deploy");
    deployments.set(deployment1.id, deployment1);
    releases.set(deployment1.releaseId, await requireRelease(store, deployment1.releaseId));
    assertReleaseSummary(releases.get(deployment1.releaseId)!);

    await verifyRootConnections(deployment1.hostPort, connectionServer.counts);
    await verifySubagentConnection(deployment1.hostPort, connectionServer.counts);

    // eve starts its sign-in and remote-agent callback URLs at
    // WORKFLOW_LOCAL_BASE_URL, which the worker sets to the project's public
    // Agent origin (default scheme, base domain, and port here). Both are
    // followed back through the Agent Gateway, as a browser or a remote
    // deployment would.
    const { startPublicGateway } = (await import(
      new URL("../../../../infra/integration/public-gateway.mts", import.meta.url).href
    )) as {
      startPublicGateway: (
        store: unknown,
        options: { allowedBaseDomains: string[] },
      ) => PublicGateway;
    };
    const gateway = startPublicGateway(store, { allowedBaseDomains: ["agent.localhost"] });
    const publicOrigin = `http://${project.slug}.agent.localhost:${GATEWAY_PORT}`;
    await verifySignIn(deployment1.hostPort, gateway, publicOrigin, connectionServer.counts);
    await verifyRemoteCallback(
      deployment1.hostPort,
      gateway,
      publicOrigin,
      connectionServer.counts,
    );
    await saveMemory(deployment1.hostPort);

    const beforeRestart = { ...connectionServer.counts };
    await store.enqueueJob(project.id, "restart_deployment");
    assert.equal(
      await processNextJob(store, "connections-e2e", processOptions),
      true,
      "restart_deployment job did not run",
    );
    await expectMemory(deployment1.hostPort, "after a restart");
    await verifyRootConnections(deployment1.hostPort, connectionServer.counts);
    assert.ok(
      connectionServer.counts.openapiCalls > beforeRestart.openapiCalls,
      "OpenAPI Connection was not usable after restart",
    );
    assert.ok(
      connectionServer.counts.mcpCalls > beforeRestart.mcpCalls,
      "MCP Connection was not usable after restart",
    );

    const knownDeploymentIds = new Set(
      (await store.listDeployments(project.id)).map((deployment) => deployment.id),
    );
    await store.enqueueJob(project.id, "build_deploy");
    assert.equal(
      await processNextJob(store, "connections-e2e", processOptions),
      true,
      "second build_deploy job did not run",
    );
    const newDeployments = (await store.listDeployments(project.id)).filter(
      (deployment) => !knownDeploymentIds.has(deployment.id),
    );
    assert.equal(
      newDeployments.length,
      1,
      "second build must create one concurrent preview Deployment",
    );
    const deployment2 = newDeployments[0]!;
    deployments.set(deployment2.id, deployment2);
    releases.set(deployment2.releaseId, await requireRelease(store, deployment2.releaseId));
    assert.notEqual(
      deployment2.releaseId,
      deployment1.releaseId,
      "second build did not create a new immutable Release",
    );
    assertReleaseSummary(releases.get(deployment2.releaseId)!);

    // A fresh Eve workflow world can report HTTP health before its first
    // model loop has completed initialization under a heavily loaded systemd
    // smoke host. Settle one no-tool turn before timing Connection actions.
    await runWarmupTurn(deployment2.hostPort);
    await expectMemory(deployment2.hostPort, "from a second Release");
    const beforeSecondRelease = { ...connectionServer.counts };
    await verifyRootConnections(deployment2.hostPort, connectionServer.counts);
    assert.ok(
      connectionServer.counts.openapiCalls > beforeSecondRelease.openapiCalls,
      "OpenAPI Connection was not usable in the new Release",
    );
    assert.ok(
      connectionServer.counts.mcpCalls > beforeSecondRelease.mcpCalls,
      "MCP Connection was not usable in the new Release",
    );

    assert.equal(
      connectionServer.counts.rejectedAuth,
      0,
      "a Connection request used a missing or incorrect Project Secret",
    );
    const logs = await store.listLogs(project.id);
    const persistedText = JSON.stringify({
      logs,
      summaries: await store.listReleaseSummaries(project.id),
    });
    assert.ok(
      !persistedText.includes(OPENAPI_TOKEN),
      "OpenAPI Project Secret leaked into logs or Release summaries",
    );
    assert.ok(
      !persistedText.includes(MCP_TOKEN),
      "MCP Project Secret leaked into logs or Release summaries",
    );

    console.log(
      `MANAGED CONNECTIONS E2E OK runtime=${runtime.name} releases=2 restart=1 openapiCalls=${connectionServer.counts.openapiCalls} mcpLists=${connectionServer.counts.mcpLists} mcpCalls=${connectionServer.counts.mcpCalls} subagent=1 signIn=1 remoteCallback=1 secretLeaks=0`,
    );
  } catch (error) {
    const diagnostics = runtime.getProcessDiagnostics
      ? await Promise.all(
          [...deployments.values()].map(async (deployment) => ({
            deploymentId: deployment.id,
            diagnostics: await runtime.getProcessDiagnostics!(deployment.containerName).catch(
              () => null,
            ),
          })),
        )
      : [];
    throw new Error(
      `Managed Connections E2E failed: ${JSON.stringify({ counts: connectionServer.counts, diagnostics })}`,
      { cause: error },
    );
  } finally {
    for (const deployment of deployments.values()) {
      await runtime.stopProcess(deployment.containerName).catch(() => undefined);
    }
    if (runtime.removeRelease) {
      for (const release of releases.values()) {
        await runtime.removeRelease(release.imageTag).catch(() => undefined);
      }
    }
    await connectionServer.close();
    await workflowRuntime.stop().catch(() => {});
    await close();
    await rm(sourceRoot, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function materializeConnectionOrigin(sourcePath: string, origin: string): Promise<void> {
  for (const relativePath of CONNECTION_MODULES) {
    const filePath = path.join(sourcePath, relativePath);
    const source = await readFile(filePath, "utf8");
    assert.ok(
      source.includes("__EVELAND_CONNECTION_TEST_ORIGIN__"),
      `${relativePath} has no Connection origin placeholder`,
    );
    await writeFile(
      filePath,
      source.replaceAll("__EVELAND_CONNECTION_TEST_ORIGIN__", origin),
      "utf8",
    );
  }
}

async function requireCurrentDeployment(
  store: Awaited<ReturnType<typeof createPgliteTestStore>>["store"],
  projectId: string,
  label: string,
): Promise<DeploymentRecord> {
  const deployment = await store.getCurrentDeployment(projectId);
  if (!deployment || deployment.status !== "running") {
    throw new Error(
      `${label} failed: ${JSON.stringify({ deployment, logs: await store.listLogs(projectId, "runtime") })}`,
    );
  }
  return deployment;
}

async function requireRelease(
  store: Awaited<ReturnType<typeof createPgliteTestStore>>["store"],
  releaseId: string,
): Promise<ReleaseRecord> {
  const release = await store.getRelease(releaseId);
  assert.ok(release, `Release ${releaseId} was not recorded`);
  return release;
}

function assertReleaseSummary(release: ReleaseRecord): void {
  assert.ok(release.summary, `Release ${release.id} has no Eve discovery summary`);
  // `eve info` names subagents and lists no connections, so the summary
  // carries the subagent's name and nothing about where connections live.
  const subagents = release.summary.subagents;
  assert.ok(
    Array.isArray(subagents) && subagents.some((name) => String(name).includes("researcher")),
    `Release ${release.id} summary does not name the researcher subagent: ${JSON.stringify(subagents)}`,
  );
  assert.ok(
    !JSON.stringify(release.summary).includes("agent/subagents/researcher/connections/research.ts"),
    "root Release summary must not flatten a subagent-owned Connection into the root",
  );
}

async function verifyRootConnections(port: number, counts: ConnectionServerCounts): Promise<void> {
  const beforeOpenapi = counts.openapiCalls;
  await runConnectionFlow({
    port,
    message:
      'Search connection "warehouse" for "connection status", then call getConnectionStatus.',
  });
  assert.equal(
    counts.openapiCalls,
    beforeOpenapi + 1,
    "root OpenAPI operation was not called exactly once",
  );

  const beforeMcpLists = counts.mcpLists;
  const beforeMcpCalls = counts.mcpCalls;
  await runConnectionFlow({
    port,
    message:
      'Search connection "knowledge" for "connection record", then call lookupConnectionRecord.',
  });
  assert.ok(counts.mcpLists > beforeMcpLists, "root MCP tools were not discovered");
  assert.equal(counts.mcpCalls, beforeMcpCalls + 1, "root MCP tool was not called exactly once");
}

async function verifySubagentConnection(
  port: number,
  counts: ConnectionServerCounts,
): Promise<void> {
  const beforeMcpLists = counts.mcpLists;
  const beforeMcpCalls = counts.mcpCalls;
  const session = await startSession(
    port,
    'delegate to a subagent: Search connection "research" for "connection record".',
    // The read settles once the root turn settles after the child was
    // reported (`child.opened`), by which time the child's Connection calls
    // this check counts have happened.
    { subagentName: "researcher" },
  );
  assert.ok(
    session.subagentCalled,
    `root did not invoke the directory-form researcher; events=${JSON.stringify(
      session.events.map((event) => event.type),
    )}`,
  );
  assert.ok(
    counts.mcpLists > beforeMcpLists,
    "subagent-owned MCP Connection did not discover its tools",
  );
  assert.equal(
    counts.mcpCalls,
    beforeMcpCalls + 1,
    "subagent-owned MCP Connection did not call its tool exactly once",
  );
}

async function runConnectionFlow(input: { port: number; message: string }): Promise<void> {
  const session = await startSession(input.port, input.message);
  // A tool result settles its call.
  assert.ok(
    session.events.some((event) => event.type === "call.settled"),
    `Connection tool produced no tool result: ${input.message}; events=${JSON.stringify(session.events)}`,
  );
}

async function runWarmupTurn(port: number): Promise<void> {
  const session = await startSession(port, "Return ready without using tools.");
  assert.ok(session.events.some(isCompletedTurnEvent), "new Release warm-up turn did not complete");
}

/**
 * A user-scoped Connection asks the user to sign in; the authorize URL its
 * challenge carries holds the callback URL eve minted. The smoke plays the
 * provider: it sends the browser back to that URL, through the Gateway, with a
 * code, and the parked tool call then runs with the token the code became.
 */
async function verifySignIn(
  port: number,
  gateway: PublicGateway,
  publicOrigin: string,
  counts: ConnectionServerCounts,
): Promise<void> {
  const sessionId = await createSession(
    port,
    'Search connection "signin" for "signin status", then call getSigninStatus.',
    SMOKE_USER,
  );
  const opened = await readUntilEvent(
    port,
    sessionId,
    (event) => event.type === "interaction.opened" && signInUrl(event) !== null,
    SMOKE_USER,
  );
  const authorizeUrl = new URL(signInUrl(opened)!);
  const redirect = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? "");
  assert.equal(
    redirect.origin,
    publicOrigin,
    `sign-in callback left the public origin: ${redirect}`,
  );
  assert.match(redirect.pathname, /^\/eve\/v1\/connections\/signin\/callback\//u);

  redirect.searchParams.set("code", SIGNIN_CODE);
  const returned = await gateway.request(redirect.toString());
  const returnedBody = await returned.text();
  assert.ok(
    returned.status < 400,
    `sign-in return through the Gateway failed (${returned.status}): ${returnedBody}`,
  );

  const { events } = await readUntilWaiting(port, sessionId, 0, { headers: SMOKE_USER });
  assert.ok(
    events.some((event) => event.type === "interaction.settled"),
    `sign-in interaction never settled: ${JSON.stringify(events.map((event) => event.type))}`,
  );
  assert.equal(counts.signinCalls, 1, "signed-in Connection was not called exactly once");
}

/**
 * eve hands a remote agent a callback URL for the child's result. The smoke
 * is the remote agent: it records that URL and answers through it, via the
 * Gateway, and the parent's delegating turn then completes.
 */
async function verifyRemoteCallback(
  port: number,
  gateway: PublicGateway,
  publicOrigin: string,
  counts: ConnectionServerCounts,
): Promise<void> {
  const before = counts.remoteCallbacks.length;
  const sessionId = await createSession(port, "Ask the remote agent: report the remote status.");
  const deadline = Date.now() + SESSION_STREAM_BUDGET_MS;
  while (counts.remoteCallbacks.length === before && Date.now() < deadline) {
    await delay(250);
  }
  const callback = counts.remoteCallbacks[before];
  assert.ok(callback, "parent never created the remote agent's session");
  const callbackUrl = new URL(callback.url);
  assert.equal(
    callbackUrl.origin,
    publicOrigin,
    `remote callback left the public origin: ${callbackUrl}`,
  );
  assert.equal(callbackUrl.pathname, `/eve/v1/callback/${encodeURIComponent(callback.token)}`);

  const zeroUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const answered = await gateway.request(callbackUrl.toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      callId: callback.callId,
      kind: "turn.completed",
      outcome: {
        kind: "parked",
        result: { kind: "succeeded", output: "remote status ok" },
        usageDelta: zeroUsage,
      },
      output: "remote status ok",
      sessionId: REMOTE_SESSION_ID,
      subagentName: callback.subagentName,
    }),
  });
  const answeredBody = await answered.text();
  assert.equal(
    answered.status,
    202,
    `remote callback through the Gateway failed (${answered.status}): ${answeredBody}`,
  );

  const { events } = await readUntilWaiting(port, sessionId, 0);
  assert.ok(
    events.some((event) => event.type === "call.settled"),
    `remote agent call never settled: ${JSON.stringify(events.map((event) => event.type))}`,
  );
}

/**
 * `fileMemory()` on the Eveland backend: the model saves a fact through the
 * memory tool, and a later session for the same user is handed it back.
 */
async function saveMemory(port: number): Promise<void> {
  const sessionId = await createSession(port, `Remember: ${MEMORY_FACT}`, SMOKE_USER);
  const { events } = await readUntilWaiting(port, sessionId, 0, { headers: SMOKE_USER });
  assert.ok(
    events.some((event) => event.type === "call.settled"),
    `memory save never ran: ${JSON.stringify(events.map((event) => event.type))}`,
  );
  await expectMemory(port, "in a second session");
}

async function expectMemory(port: number, label: string): Promise<void> {
  const sessionId = await createSession(port, "What do you remember?", SMOKE_USER);
  const { events } = await readUntilWaiting(port, sessionId, 0, { headers: SMOKE_USER });
  assert.ok(
    JSON.stringify(events).includes(`I remember ${MEMORY_FACT}`),
    `memory was not recalled ${label}: ${JSON.stringify(events)}`,
  );
}

function signInUrl(event: SessionEvent): string | null {
  const request = (event.data as { request?: { kind?: unknown; signIn?: { url?: unknown } } })
    ?.request;
  return request?.kind === "sign-in" && typeof request.signIn?.url === "string"
    ? request.signIn.url
    : null;
}

async function startSession(
  port: number,
  message: string,
  options: { subagentName?: string } = {},
): Promise<{
  sessionId: string;
  nextIndex: number;
  events: SessionEvent[];
  subagentCalled: boolean;
}> {
  const sessionId = await createSession(port, message);
  return { sessionId, ...(await readUntilWaiting(port, sessionId, 0, options)) };
}

async function createSession(
  port: number,
  message: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/eve/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ message }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.text();
  assert.ok(response.ok, `session creation failed (${response.status}): ${body}`);
  const parsed = JSON.parse(body) as { sessionId?: unknown };
  const sessionId =
    typeof parsed.sessionId === "string"
      ? parsed.sessionId
      : response.headers.get("x-eve-session-id");
  assert.ok(sessionId, `session creation returned no session id: ${body}`);
  return sessionId;
}

/** Reads a session's stream from the start until one event matches. */
async function readUntilEvent(
  port: number,
  sessionId: string,
  matches: (event: SessionEvent) => boolean,
  headers: Record<string, string> = {},
): Promise<SessionEvent> {
  const response = await fetch(
    `http://127.0.0.1:${port}/eve/v1/session/${encodeURIComponent(sessionId)}/stream?startIndex=0`,
    { headers, signal: AbortSignal.timeout(SESSION_STREAM_BUDGET_MS) },
  );
  assert.ok(response.ok && response.body, `session stream failed (${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const seen: SessionEvent[] = [];
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        for (const event of sessionStreamLineEvents(JSON.parse(line)) as SessionEvent[]) {
          seen.push(event);
          if (matches(event)) return event;
          if (event.type === "turn.settled") {
            throw new Error(`turn settled before the expected event: ${JSON.stringify(seen)}`);
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new Error(`session ${sessionId} stream ended early: ${JSON.stringify(seen)}`);
}

/**
 * Reads until the turn settles. eve runs a delegated child inside the root
 * turn, so when a subagent is expected, the root `turn.settled` after
 * `child.opened` settles the delegation too.
 */
async function readUntilWaiting(
  port: number,
  sessionId: string,
  startIndex: number,
  options: { subagentName?: string; headers?: Record<string, string> } = {},
): Promise<{ nextIndex: number; events: SessionEvent[]; subagentCalled: boolean }> {
  const response = await fetch(
    `http://127.0.0.1:${port}/eve/v1/session/${encodeURIComponent(sessionId)}/stream?startIndex=${startIndex}`,
    { headers: options.headers ?? {}, signal: AbortSignal.timeout(SESSION_STREAM_BUDGET_MS) },
  );
  assert.ok(response.ok && response.body, `session stream failed (${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: SessionEvent[] = [];
  const watch = watchDelegatedTurn(
    options.subagentName === undefined ? {} : { subagentName: options.subagentName },
  );
  const deadline = Date.now() + SESSION_STREAM_BUDGET_MS;
  let buffer = "";
  let lines = 0;
  let waiting = false;
  // A delegating session is read until the delegation settles.
  const done = () => (options.subagentName === undefined ? waiting : watch.settled);
  try {
    while (!done() && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as { $eve?: unknown };
        // `startIndex` counts every stream line except transport heartbeats
        // (`$eve`); progress lines hold an index too.
        if (parsed.$eve === undefined) lines += 1;
        for (const event of sessionStreamLineEvents(parsed) as SessionEvent[]) {
          events.push(event);
          watch.observe(event);
          if (event.type === "turn.settled" && !isCompletedTurnEvent(event)) {
            throw new Error(`managed Connection turn failed: ${line}`);
          }
          // A settled turn leaves the session idle.
          if (event.type === "turn.settled") waiting = true;
        }
      }
    }
  } catch (error) {
    throw new Error(`session ${sessionId} stream aborted; events=${JSON.stringify(events)}`, {
      cause: error,
    });
  }
  await reader.cancel().catch(() => undefined);
  assert.ok(waiting, `session ${sessionId} never settled its turn: ${JSON.stringify(events)}`);
  assert.ok(events.some(isCompletedTurnEvent), `session ${sessionId} never completed its turn`);
  return { nextIndex: startIndex + lines, events, subagentCalled: watch.subagentCalled };
}

async function startConnectionServer(
  host: string,
  tlsRoot: string,
): Promise<{
  port: number;
  counts: ConnectionServerCounts;
  close: () => Promise<void>;
}> {
  const keyPath = path.join(tlsRoot, "connection-test-key.pem");
  const certificatePath = path.join(tlsRoot, "connection-test-certificate.pem");
  await execa("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certificatePath,
    "-days",
    "1",
    "-subj",
    "/CN=eveland-connections-e2e",
    "-addext",
    "subjectAltName=DNS:host.docker.internal,IP:127.0.0.1",
  ]);
  const counts: ConnectionServerCounts = {
    openapiCalls: 0,
    mcpInitializes: 0,
    mcpLists: 0,
    mcpCalls: 0,
    rejectedAuth: 0,
    signinCalls: 0,
    remoteCallbacks: [],
  };
  const server = createServer(
    {
      key: await readFile(keyPath),
      cert: await readFile(certificatePath),
    },
    (request, response) => {
      void handleConnectionRequest(request, response, counts).catch((error) => {
        response.statusCode = 500;
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
        );
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    counts,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function handleConnectionRequest(
  request: IncomingMessage,
  response: ServerResponse,
  counts: ConnectionServerCounts,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://connection.test");
  if (request.method === "GET" && url.pathname === "/openapi/status") {
    if (!authorize(request, response, OPENAPI_TOKEN, counts)) return;
    counts.openapiCalls += 1;
    json(response, 200, { status: "managed-openapi-ok" });
    return;
  }
  if (request.method === "GET" && url.pathname === "/openapi/signin-status") {
    if (!authorize(request, response, SIGNIN_TOKEN, counts)) return;
    counts.signinCalls += 1;
    json(response, 200, { status: "signed-in-ok" });
    return;
  }
  // The stand-in remote agent: it accepts the child and answers later
  // through the callback URL, and acknowledges whatever else eve sends the
  // child session (such as ending it).
  if (request.method === "POST" && url.pathname === "/eve/v1/session") {
    const body = JSON.parse(await readRequestBody(request)) as { callback?: RemoteCallback };
    assert.ok(body.callback, "remote agent create request carried no callback");
    counts.remoteCallbacks.push(body.callback);
    json(response, 202, {
      ok: true,
      protocolVersion: 3,
      sessionId: REMOTE_SESSION_ID,
      status: "accepted",
    });
    return;
  }
  if (url.pathname.startsWith(`/eve/v1/session/${REMOTE_SESSION_ID}`)) {
    await readRequestBody(request);
    json(response, 200, { ok: true, sessionId: REMOTE_SESSION_ID, status: "accepted" });
    return;
  }
  if (!["/mcp/knowledge", "/mcp/research"].includes(url.pathname)) {
    json(response, 404, { error: "not_found" });
    return;
  }
  if (!authorize(request, response, MCP_TOKEN, counts)) return;
  if (request.method === "GET") {
    response.statusCode = 405;
    response.setHeader("allow", "POST");
    response.end();
    return;
  }
  if (request.method !== "POST") {
    json(response, 405, { error: "method_not_allowed" });
    return;
  }
  const message = JSON.parse(await readRequestBody(request)) as {
    id?: string | number;
    method?: string;
    params?: Record<string, unknown>;
  };
  if (message.method === "notifications/initialized") {
    response.statusCode = 202;
    response.end();
    return;
  }
  if (message.method === "initialize") {
    counts.mcpInitializes += 1;
    jsonRpc(response, message.id, {
      protocolVersion:
        typeof message.params?.protocolVersion === "string"
          ? message.params.protocolVersion
          : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "eveland-managed-connections-e2e", version: "1.0.0" },
    });
    return;
  }
  if (message.method === "tools/list") {
    counts.mcpLists += 1;
    jsonRpc(response, message.id, {
      tools: [
        {
          name: "lookupConnectionRecord",
          description: "Look up a managed connection record",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    });
    return;
  }
  if (message.method === "tools/call") {
    counts.mcpCalls += 1;
    assert.equal(message.params?.name, "lookupConnectionRecord", "unexpected MCP tool name");
    jsonRpc(response, message.id, {
      content: [{ type: "text", text: "managed-mcp-ok" }],
      isError: false,
    });
    return;
  }
  json(response, 400, { error: `unsupported_method:${message.method ?? "missing"}` });
}

function authorize(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  counts: ConnectionServerCounts,
): boolean {
  if (request.headers.authorization === `Bearer ${token}`) return true;
  counts.rejectedAuth += 1;
  json(response, 401, { error: "unauthorized" });
  return false;
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function jsonRpc(response: ServerResponse, id: string | number | undefined, result: unknown): void {
  json(response, 200, { jsonrpc: "2.0", id, result });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}
