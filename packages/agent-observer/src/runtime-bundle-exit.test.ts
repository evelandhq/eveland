import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentRuntimePolicy } from "@evelandhq/core/observability";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { bundleObserverRuntimeEntry } from "./injector.js";

const packageRoot = path.resolve(import.meta.dirname, "..");
const TEST_POLICY_ENV = "EVELAND_OBSERVER_TEST_POLICY_PATH";

/**
 * When a Deployment stops, its server closes and the process exits once
 * nothing else keeps Node's event loop alive. The delivered observer runtime
 * must never be that something: with the Collector down, its exports fail and
 * retry, and their pending timers would otherwise hold the stopping Agent
 * until `eve start` SIGKILLs it.
 */
describe("the delivered observer runtime", () => {
  let workDir: string;
  let runtimePath: string;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(os.tmpdir(), "eveland-observer-exit-"));
    runtimePath = path.join(workDir, "runtime.mjs");
    await writeFile(
      runtimePath,
      await bundleObserverRuntimeEntry(
        path.join(packageRoot, "fixtures/eve-observer-runtime-entry.ts"),
      ),
    );
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("does not keep the process alive while its exports to a down Collector retry", async () => {
    // A Collector that is down in the way that retries: every connection is
    // accepted and reset before a response.
    let connections = 0;
    const collector = createServer();
    collector.on("connection", (socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const { port } = collector.address() as AddressInfo;
    try {
      const policyPath = path.join(workDir, "agent-policy.json");
      await writeFile(policyPath, JSON.stringify(policy(`http://127.0.0.1:${String(port)}`)));
      const driverPath = path.join(workDir, "driver.mjs");
      // A session's facts reach the hook as they do in an Agent. session.ended
      // flushes, which puts the exports on the wire; the driver then ends,
      // the way an Agent's server does once it has closed.
      await writeFile(
        driverPath,
        `const { default: hook } = await import(${JSON.stringify(pathToFileURL(runtimePath).href)});
const context = (line) => ({
  session: { id: "eve_exit" },
  agent: { name: "Exit", nodeId: "root" },
  channel: { kind: "channel:eve" },
  position: { line, index: 0 },
  now: new Date(),
});
await hook.events["*"]({ type: "session.started", data: { runtime: { agentId: "a", eveVersion: "1.11.0" } } }, context(0));
void hook.events["*"]({ type: "session.ended", data: {} }, context(1));
console.log("captured");
`,
      );

      const started = Date.now();
      const child = spawn(process.execPath, [driverPath], {
        env: { ...process.env, [TEST_POLICY_ENV]: policyPath },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      const exitCode = await new Promise<number | null | "running">((resolve) => {
        const deadline = setTimeout(() => resolve("running"), 15_000);
        child.once("exit", (code) => {
          clearTimeout(deadline);
          resolve(code);
        });
      });
      const elapsed = Date.now() - started;
      if (exitCode === "running") child.kill("SIGKILL");

      expect(output).toContain("captured");
      expect(connections, "the runtime never tried to export").toBeGreaterThan(0);
      expect(exitCode, output).toBe(0);
      // Well under the OTLP exporter's 10s retry window and the batch
      // processors' 30s export timeout, either of which would otherwise
      // hold the process.
      expect(elapsed).toBeLessThan(3_000);
    } finally {
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
  }, 30_000);
});

function policy(endpoint: string): AgentRuntimePolicy {
  return {
    schemaVersion: 1,
    revision: 1,
    capture: { enabled: true, sampleRatio: 1, recordInputs: false, recordOutputs: false },
    deploymentCredential: "credential.signature",
    otlp: { endpoint },
    resource: {
      teamId: "team_1",
      projectId: "proj_1",
      releaseId: "rel_1",
      deploymentId: "dep_1",
      runtimeKind: "systemd",
      environment: "production",
    },
  };
}
