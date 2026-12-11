import { createTestStore } from "@evelandhq/db/vitest";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { RuntimeAdapter } from "../runtime/types.js";
import { processNextJob } from "./process.js";
import { createFixtureEveProject, sharedWorkflowWorldAttestation } from "./process.test-support.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("trigger_schedule on a scaled-to-zero Deployment", () => {
  test("starts the RuntimeInstance another activation queued behind it instead of waiting for it", async () => {
    // Short enough that waiting out the timeout fails the test quickly.
    vi.stubEnv("EVELAND_HEALTH_TIMEOUT_MS", "500");
    const store = createTestStore();
    const sourcePath = await createFixtureEveProject();
    const project = await store.createProject({ name: "Racing Wake", importKind: "zip" });
    const importJob = await store.claimNextJob("fixture-import");
    await store.completeJob(importJob!.id);
    const revision = await store.recordSourceRevision({
      projectId: project.id,
      kind: "zip",
      sourcePath,
      summary: {},
      envVars: [],
      files: [
        {
          path: "package.json",
          content: JSON.stringify({
            dependencies: { eve: "~1.0.0" },
            scripts: { start: "eve start" },
          }),
        },
        { path: "package-lock.json", content: "{}" },
      ],
    });
    const [version] = await store.recordScheduleVersions({
      projectId: project.id,
      sourceRevisionId: revision.id,
      definitions: [
        {
          key: "digest",
          kind: "handler",
          cron: "0 3 * * *",
          sourcePath: "agent/schedules/digest.ts",
          definitionHash: "b".repeat(64),
        },
      ],
    });
    const deployment = await store.recordDeployment({
      projectId: project.id,
      sourceRevisionId: revision.id,
      imageTag: "fixture:racing-wake",
      observerContract: 3,
      containerName: "fixture-racing-wake",
      internalPort: 3000,
      hostPort: 41993,
      runtimeKind: "docker",
      workflowWorld: sharedWorkflowWorldAttestation,
    });
    await store.setProjectSchedulerTarget(project.id, deployment.id);
    await rm(sourcePath, { recursive: true, force: true });
    const run = await store.createManualScheduleRun(project.id, version!.schedule.id);
    await store.enqueueJob(project.id, "trigger_schedule", { scheduleRunId: run.id });

    // A wake arrives through the API at the cron instant: it wins the lease as
    // the starter and queues the start. The job queue runs one Deployment-
    // scoped job per Deployment at a time, so that start cannot run while the
    // trigger_schedule claimed next is waiting for its instance.
    const wake = await store.acquireActivationLease({
      deploymentId: deployment.id,
      kind: "public_request",
      ownerId: "req_racing_wake",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(wake).toMatchObject({ starter: true, runtimeInstance: { status: "starting" } });
    await store.enqueueDeploymentActivation(project.id, deployment.id, wake.runtimeInstance.id);

    const ensureProcess = vi.fn(async () => ({ internalPort: 3000, log: "started" }));
    const runtime: RuntimeAdapter = {
      name: "docker",
      async buildRelease() {
        throw new Error("not used");
      },
      async startProcess() {
        throw new Error("not used");
      },
      ensureProcess,
      async stopProcess() {},
    };
    const options = {
      runtime,
      waitForDeployment: async () => {},
      schedulerDispatchSecret: "schedule-dispatch-secret-at-least-32-bytes",
      schedulerRuntimeSecret: "runtime-secret-at-least-32-bytes-long",
      dispatchSchedule: async () => {
        await store.redeemScheduleRunDispatch(run.id, deployment.id);
        await store.completeScheduleRun(run.id, {
          status: "succeeded",
          eveSessionIds: ["eve_racing_wake"],
        });
        return { sessionIds: ["eve_racing_wake"] };
      },
    };

    await expect(processNextJob(store, "schedule-worker", options)).resolves.toBe(true);
    const triggered = await store.getScheduleRun(run.id);
    expect(triggered?.error ?? null).toBeNull();
    expect(triggered?.status).toBe("running");
    await expect(store.getRuntimeInstance(wake.runtimeInstance.id)).resolves.toMatchObject({
      status: "ready",
    });
    expect(ensureProcess).toHaveBeenCalledTimes(1);

    // The queued start then finds its instance ready and starts nothing.
    await expect(processNextJob(store, "schedule-worker", options)).resolves.toBe(true);
    expect(ensureProcess).toHaveBeenCalledTimes(1);
    await expect(store.getRuntimeInstance(wake.runtimeInstance.id)).resolves.toMatchObject({
      status: "ready",
    });
  });
});
