import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { injectObserverHooks } from "@evelandhq/agent-observer";
import { injectSchedulerAdapter, readSchedulerDefinitions } from "@evelandhq/agent-scheduler";
import { afterEach, expect, test } from "vitest";
import {
  parseEveInfoOutput,
  schedulesOutsideFiles,
  staticModelsFromBuildOutput,
} from "./discovery-artifacts.js";
import { injectExtensionIntegrator } from "./extension-integration.js";
import { injectSandboxModules } from "./sandbox-inject.js";
import { resolveProviderDistDir } from "./select.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const evePackageRoot = path.resolve(
  import.meta.dirname,
  "../../../../packages/agent-scheduler/node_modules/eve",
);
const eveBin = path.join(evePackageRoot, "bin/eve.js");

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("builds Extension schedules and observed Extension subagents with the real Eve compiler", async () => {
  const releaseDir = await mkdtemp(path.join(os.tmpdir(), "eveland-extension-release-"));
  roots.push(releaseDir);
  const extensionPackageRoot = path.join(releaseDir, "packages/crm");
  await writeFixtureExtension(extensionPackageRoot);
  await execFileAsync(process.execPath, [eveBin, "extension", "build"], {
    cwd: extensionPackageRoot,
  });
  await writeConsumer(releaseDir, extensionPackageRoot);
  const builtSchedule = path.join(extensionPackageRoot, "dist/extension/schedules/sync.mjs");
  const authoredSchedule = await readFile(builtSchedule, "utf8");

  await injectObserverHooks({ releaseDir });
  await injectSchedulerAdapter({ releaseDir });
  const integratorPath = await injectExtensionIntegrator(releaseDir);
  await execFileAsync(process.execPath, [eveBin, "info", "--json"], { cwd: releaseDir });
  const integration = await execFileAsync(process.execPath, [integratorPath], {
    cwd: releaseDir,
  });

  expect(integration.stdout).toContain("[eveland-extensions]");
  expect(integration.stdout).toContain('"observerCoverageGaps":[');
  expect(integration.stdout).toContain('"scheduleDefinitions":2');
  await expect(
    readFile(
      path.join(releaseDir, ".eveland/observability/extension-coverage-gaps.json"),
      "utf8",
    ).then((value) => JSON.parse(value)),
  ).resolves.toEqual([
    {
      kind: "file-form-subagent",
      path: "node_modules/@fixture/crm/dist/extension/subagents/quick.mjs",
      reason: expect.stringContaining("no independent hooks slot"),
    },
  ]);
  await expect(readSchedulerDefinitions(releaseDir)).resolves.toEqual([
    expect.objectContaining({
      key: "crm__digest",
      kind: "markdown",
      cron: "30 2 * * *",
      sourcePath: "agent/extensions/crm/schedules/digest.md",
    }),
    expect.objectContaining({
      key: "crm__sync",
      kind: "handler",
      cron: "0 2 * * *",
      sourcePath: "agent/extensions/crm/schedules/sync.mjs",
    }),
  ]);
  // The Channel imports the Extension's schedule as published; the package is
  // not rewritten.
  await expect(readFile(builtSchedule, "utf8")).resolves.toBe(authoredSchedule);
  // The hook shim loads the observer runtime from the platform mount; the
  // package gets no runtime copy.
  await expect(
    readFile(
      path.join(
        extensionPackageRoot,
        "dist/extension/subagents/reviewer/hooks/eveland-observer.js",
      ),
      "utf8",
    ),
  ).resolves.toContain("file:///run/eveland/observability/runtime.mjs");
  await expect(
    access(path.join(extensionPackageRoot, "dist/extension/lib/eveland-observer-runtime.mjs")),
  ).rejects.toThrow();

  await execFileAsync(process.execPath, [eveBin, "build", "--skip-sandbox-prewarm"], {
    cwd: releaseDir,
  });
  await execFileAsync(process.execPath, [eveBin, "info", "--json"], { cwd: releaseDir });
  const finalManifest = JSON.parse(
    await readFile(path.join(releaseDir, ".eve/discovery/agent-discovery-manifest.json"), "utf8"),
  ) as {
    resolvedExtensions: Array<{
      manifest: {
        subagents: Array<{
          subagentId: string;
          // Discovery manifest v16 lists hooks among every authored source.
          manifest: { sources: Array<{ logicalPath: string }> };
        }>;
      };
    }>;
  };
  expect(
    finalManifest.resolvedExtensions[0]?.manifest.subagents
      .find((subagent) => subagent.subagentId === "reviewer")
      ?.manifest.sources.map((source) => source.logicalPath),
  ).toContain("hooks/eveland-observer.js");

  const runtimePort = await availablePort();
  const reports: Array<{ phase?: string }> = [];
  const redeemServer = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    reports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { phase?: string });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => redeemServer.listen(0, "127.0.0.1", resolve));
  const redeemAddress = redeemServer.address();
  if (!redeemAddress || typeof redeemAddress === "string") {
    throw new Error("Expected the Extension schedule redeem server to bind a port.");
  }
  const child = spawn(
    process.execPath,
    [eveBin, "start", "--host", "127.0.0.1", "--port", String(runtimePort)],
    {
      cwd: releaseDir,
      env: {
        ...process.env,
        EVE_SCHEDULES_DISABLED: "1",
        EVELAND_SCHEDULER_RUNTIME_SECRET: "extension-runtime-secret",
        EVELAND_SCHEDULER_REDEEM_URL: `http://127.0.0.1:${redeemAddress.port}/internal/scheduler/dispatch`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let childOutput = "";
  child.stdout.on("data", (chunk) => {
    childOutput += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    childOutput += String(chunk);
  });
  try {
    await waitUntilReachable(`http://127.0.0.1:${runtimePort}/health`).catch((error) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${childOutput}`);
    });
    const dispatch = await fetch(
      `http://127.0.0.1:${runtimePort}/eveland/scheduler/srun_extension`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer extension-dispatch",
          "content-type": "application/json",
          "x-eveland-runtime-secret": "extension-runtime-secret",
        },
        body: JSON.stringify({ scheduleKey: "crm__sync" }),
      },
    );
    expect(dispatch.status).toBe(200);
    await expect(dispatch.json()).resolves.toMatchObject({
      scheduleRunId: "srun_extension",
      scheduleKey: "crm__sync",
      sessionIds: [],
    });
    expect(reports.map((report) => report.phase)).toEqual(["claim", "complete"]);
  } finally {
    await stopEveStart(child);
    await new Promise<void>((resolve) => redeemServer.close(() => resolve()));
  }
}, 120_000);

test("puts an installed Extension's directory-form subagents on the platform sandbox", async () => {
  const releaseDir = await mkdtemp(path.join(os.tmpdir(), "eveland-extension-sandbox-"));
  roots.push(releaseDir);
  const extensionPackageRoot = path.join(releaseDir, "packages/crm");
  await writeFixtureExtension(extensionPackageRoot);
  await execFileAsync(process.execPath, [eveBin, "extension", "build"], {
    cwd: extensionPackageRoot,
  });
  await writeConsumer(releaseDir, extensionPackageRoot);
  await write(
    releaseDir,
    "agent/schedules/billing/sweep.md",
    '---\ncron: "0 3 * * *"\n---\nSweep the ledger.\n',
  );

  // The release tree's own slots, then the installed Extension, as a build runs them.
  await injectSandboxModules({ releaseDir, providerDistDir: resolveProviderDistDir() });
  await injectObserverHooks({ releaseDir });
  await injectSchedulerAdapter({ releaseDir });
  const integratorPath = await injectExtensionIntegrator(releaseDir);
  await execFileAsync(process.execPath, [eveBin, "info", "--json"], { cwd: releaseDir });
  await execFileAsync(process.execPath, [integratorPath], { cwd: releaseDir });
  const readSchedulesOutsideFiles = async () => {
    const info = await execFileAsync(process.execPath, [eveBin, "info", "--json"], {
      cwd: releaseDir,
    });
    const definitions = await readSchedulerDefinitions(releaseDir);
    return schedulesOutsideFiles(
      parseEveInfoOutput(info.stdout),
      definitions!.map((definition) => definition.key),
    );
  };
  // eve lists the schedule files, the Extension's included, and nothing else.
  await expect(readSchedulesOutsideFiles()).resolves.toEqual([]);

  // The graph eve's agent entry exports as `agentEntryData` names, for every
  // directory-form agent, the module its sandbox comes from.
  const entry = await readFile(path.join(releaseDir, ".eve/compile/agent-entry.mjs"), "utf8");
  const opening = "export const agentEntryData = ";
  const start = entry.indexOf(opening) + opening.length;
  const graph = JSON.parse(entry.slice(start, entry.indexOf(";\n", start))) as {
    hostMetadata: { subagents: Array<{ name: string; nodeId: string }> };
    nodeSlots: Record<string, { sandboxSourceId?: string }>;
  };
  // The Model Gateway's deploy-time check reads the same real module.
  expect(staticModelsFromBuildOutput({ compiledManifest: null, agentEntry: entry })).not.toBeNull();
  const nodeOf = (name: string) =>
    graph.hostMetadata.subagents.find((subagent) => subagent.name === name)?.nodeId;
  expect(graph.nodeSlots.__root__?.sandboxSourceId).toBe("sandbox.js");
  // The directory-form subagent now loads the generated module; without it,
  // eve gives it its own default sandbox, which the Release check refuses.
  expect(graph.nodeSlots[nodeOf("crm__reviewer") ?? ""]?.sandboxSourceId).toBe("sandbox.js");
  await expect(
    readFile(
      path.join(extensionPackageRoot, "dist/extension/subagents/reviewer/sandbox.js"),
      "utf8",
    ),
  ).resolves.toContain("../../../../../../.eveland/sandbox-platform/platform.js");
  // A file-form subagent is not an agent of its own in the graph, so eve
  // prepares no default sandbox for it.
  expect(nodeOf("crm__quick")).toBeUndefined();

  // A schedule inside agent.ts has no file the platform scheduler would find.
  await write(
    releaseDir,
    "agent/agent.ts",
    'export default { model: "openai/gpt-6", schedules: { nightly: { cron: "0 2 * * *", markdown: "Report." } } };\n',
  );
  await expect(readSchedulesOutsideFiles()).resolves.toEqual(["nightly"]);
}, 120_000);

/**
 * Stops an `eve start` spawned with `detached: true` the way systemd stops a
 * unit: SIGTERM to the whole process group, so the server it spawned is
 * signalled too, then waits for `eve start` to exit (SIGKILL to the group
 * after 30s). Signalling only `eve start` can orphan its server: eve installs
 * that process's signal handler only after the server already answers, and a
 * SIGTERM in between kills `eve start` alone.
 */
async function stopEveStart(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // The group is already gone.
    }
  };
  signalGroup("SIGTERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 30_000).unref()),
  ]);
  signalGroup("SIGKILL");
  if (timedOut) await exited;
}

async function writeFixtureExtension(
  extensionPackageRoot: string,
  installedEveRoot = evePackageRoot,
  eveVersion = "1.0.0",
  includeScheduleSubagents = true,
): Promise<void> {
  await write(
    extensionPackageRoot,
    "package.json",
    JSON.stringify({
      name: "@fixture/crm",
      version: "0.0.0",
      type: "module",
      eve: { extension: { source: "./extension", dist: "./dist/extension" } },
      files: ["dist"],
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.mjs" },
      },
      peerDependencies: { eve: "*" },
      devDependencies: { eve: eveVersion },
    }),
  );
  await write(
    extensionPackageRoot,
    "extension/extension.ts",
    'import { defineExtension } from "eve/extension";\nexport default defineExtension();\n',
  );
  if (includeScheduleSubagents) {
    await write(
      extensionPackageRoot,
      "extension/schedules/digest.md",
      '---\ncron: "30 2 * * *"\n---\nSummarize the CRM changes.\n',
    );
    await write(
      extensionPackageRoot,
      "extension/schedules/sync.ts",
      'import { defineSchedule } from "eve/schedules";\nexport default defineSchedule({ cron: "0 2 * * *", async run() {} });\n',
    );
    await write(
      extensionPackageRoot,
      "extension/subagents/reviewer/agent.ts",
      'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Review CRM records.", model: "anthropic/claude-sonnet-5" });\n',
    );
    await write(
      extensionPackageRoot,
      "extension/subagents/quick.ts",
      'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Quick CRM review.", model: "anthropic/claude-sonnet-5" });\n',
    );
  }
  await mkdir(path.join(extensionPackageRoot, "node_modules"), { recursive: true });
  await symlink(installedEveRoot, path.join(extensionPackageRoot, "node_modules/eve"));
}

async function writeConsumer(
  releaseDir: string,
  extensionPackageRoot: string,
  installedEveRoot = evePackageRoot,
  eveVersion = "1.0.0",
): Promise<void> {
  await write(
    releaseDir,
    "package.json",
    JSON.stringify({
      name: "extension-consumer",
      type: "module",
      dependencies: { eve: eveVersion, "@fixture/crm": "0.0.0" },
    }),
  );
  await write(releaseDir, "agent/instructions.md", "Use the CRM extension.");
  await write(releaseDir, "agent/extensions/crm.ts", 'export { default } from "@fixture/crm";\n');
  await mkdir(path.join(releaseDir, "node_modules/@fixture"), { recursive: true });
  await symlink(installedEveRoot, path.join(releaseDir, "node_modules/eve"));
  await symlink(extensionPackageRoot, path.join(releaseDir, "node_modules/@fixture/crm"));
}

async function write(root: string, relativePath: string, content: string): Promise<void> {
  const target = path.join(root, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function availablePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port.");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function waitUntilReachable(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // Eve has not bound the production server yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${url}.`);
}
