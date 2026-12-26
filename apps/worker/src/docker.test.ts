import { describe, expect, test, vi } from "vitest";
import { execa } from "execa";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildDockerBuildArgs,
  buildDockerEnvFileContent,
  buildDockerRunArgs,
  buildDockerSandboxVerifyArgs,
  buildDockerStartCommand,
  createDockerAdapter,
  isBenignDockerStopFailure,
  parseDockerPublishOwnership,
  readImageDiscovery,
  verifyDockerSandbox,
  writeGeneratedDockerfile,
} from "./runtime/docker.js";
import {
  ensureAgentTelemetryNetwork,
  listOrphanAgentTelemetryNetworks,
  removeOrphanAgentTelemetryNetwork,
  resolveAgentTelemetryNetworkName,
} from "./runtime/docker/agent-network.js";
import agentEntryGraph from "./runtime/__fixtures__/agent-entry.eve-1.11.0.json" with { type: "json" };
import compiledManifest from "./runtime/__fixtures__/compiled-agent-manifest.eve-1.0.0.json" with { type: "json" };
import {
  agentEntryModule,
  FIXTURE_STRING_MODELS,
} from "./runtime/compiled-agent-output.test-support.js";
import { injectSandboxModules } from "./runtime/sandbox-inject.js";
import { resolveDockerStopGraceSeconds } from "./runtime/shutdown-budget.js";
import { processSafeName } from "./runtime/types.js";

// Module-scoped: every test in this file runs against the mocked execa. This is safe
// because every other suite here exercises pure functions (buildDockerBuildArgs,
// buildDockerRunArgs, writeGeneratedDockerfile — which only writes a file, no execa).
vi.mock("execa", () => ({
  execa: vi.fn(async () => ({ all: "" })),
}));

vi.mock("@evelandhq/agent-scheduler", () => ({
  injectSchedulerAdapter: vi.fn().mockResolvedValue({
    eveVersion: "1.0.0",
    channelPath: "agent/channels/eveland-scheduler.ts",
    definitions: [],
  }),
  parseSchedulerDefinitions: vi.fn((value: unknown) => (Array.isArray(value) ? value : undefined)),
}));

vi.mock("./runtime/sandbox-inject.js", () => ({
  injectSandboxModules: vi.fn(async () => ({
    generated: ["agent/sandbox.js"],
    replaced: [],
    rewritten: [],
  })),
}));

// A real (temporary) data dir: startProcess writes the deployment's 0600 env
// file before invoking the mocked docker CLI, so this must be writable.
const dockerAdapterDataDir = await mkdtemp(path.join(os.tmpdir(), "eveland-docker-data-"));
const dockerAdapterConfig = {
  internalPort: 3000,
  dataDir: dockerAdapterDataDir,
  providerDistDir: () => "/opt/eveland/sandbox-bwrap",
};

test("the Worker dev process restarts when the shared .env changes", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    scripts: Record<string, string>;
  };

  expect(manifest.scripts.dev).toContain("--include ../../.env");
});

describe("parseDockerPublishOwnership", () => {
  test("maps the daemon's publish records onto the shared PortOwnership vocabulary", () => {
    expect(parseDockerPublishOwnership("", "eveland-proj-dep_a1")).toEqual({
      status: "unbound",
    });
    expect(parseDockerPublishOwnership("eveland-proj-dep_a1\n", "eveland-proj-dep_a1")).toEqual({
      status: "owned",
    });
    expect(
      parseDockerPublishOwnership(
        "eveland-other-dep_b2\neveland-third-dep_c3\n",
        "eveland-proj-dep_a1",
      ),
    ).toEqual({
      status: "foreign",
      holder: "eveland-other-dep_b2, eveland-third-dep_c3",
    });
  });
});

describe("buildDockerBuildArgs", () => {
  test("builds with a generated Dockerfile outside the source tree", () => {
    const args = buildDockerBuildArgs({
      contextDir: "/workspace/source",
      dockerfilePath: "/workspace/builds/Dockerfile",
      imageTag: "eveland/proj_123:rel_456",
    });

    expect(args).toEqual([
      "build",
      "--file",
      "/workspace/builds/Dockerfile",
      "--tag",
      "eveland/proj_123:rel_456",
      "/workspace/source",
    ]);
  });

  test("passes the Agent's non-secret variables to the build as build args", () => {
    const args = buildDockerBuildArgs({
      contextDir: "/workspace/source",
      dockerfilePath: "/workspace/builds/Dockerfile",
      imageTag: "eveland/proj_123:rel_456",
      variables: { OPENAI_BASE_URL: "https://x/v1", MODEL_NAME: "configured-model" },
    });

    expect(args).toEqual([
      "build",
      "--file",
      "/workspace/builds/Dockerfile",
      "--build-arg",
      "MODEL_NAME=configured-model",
      "--build-arg",
      "OPENAI_BASE_URL=https://x/v1",
      "--tag",
      "eveland/proj_123:rel_456",
      "/workspace/source",
    ]);
  });
});

describe("Docker sandbox self-check", () => {
  test("runs the generated TypeScript probe under the same bwrap permissions as a deployment", async () => {
    expect(buildDockerSandboxVerifyArgs("eveland/proj_123:rel_456")).toEqual([
      "run",
      "--rm",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "SYS_ADMIN",
      "--cap-add",
      "NET_ADMIN",
      "--cap-add",
      "SYS_CHROOT",
      "--security-opt",
      "no-new-privileges",
      "--security-opt",
      "seccomp=unconfined",
      "--network",
      "none",
      "--tmpfs",
      "/tmp",
      "--env",
      "EVELAND_SANDBOX_CACHE_DIR=/tmp",
      "eveland/proj_123:rel_456",
      "node",
      "/app/.eveland/verify-sandbox.mjs",
    ]);

    vi.mocked(execa).mockResolvedValueOnce({ exitCode: 0, all: "SANDBOX VERIFY OK" } as never);
    await expect(verifyDockerSandbox("eveland/proj_123:rel_456")).resolves.toBeUndefined();
  });

  test("rejects a release when the Docker sandbox probe cannot execute", async () => {
    vi.mocked(execa).mockResolvedValueOnce({
      exitCode: 1,
      all: "bwrap: Operation not permitted",
    } as never);
    await expect(verifyDockerSandbox("eveland/proj_123:rel_456")).rejects.toThrow(
      /Operation not permitted/,
    );
  });
});

describe("buildDockerRunArgs", () => {
  test("creates a local-only docker run command with env injection and runtime command", () => {
    const args = buildDockerRunArgs({
      containerName: "eveland-proj_123",
      imageTag: "eveland/proj_123:rel_456",
      internalPort: 3000,
      hostPort: 43123,
      sandboxCacheDir: "/host/eveland/sandbox/proj_123",
      memoryRootDir: "/host/eveland/memory/proj_123",
      observabilityPolicyDir: "/host/eveland/observability/proj_123/dep_456",
      envFilePath: "/var/lib/eveland-data/deployment-env/eveland-proj_123.env",
      command: "npm run start",
    });

    expect(args).toEqual([
      "run",
      "--detach",
      "--name",
      "eveland-proj_123",
      "--restart",
      "unless-stopped",
      "--init",
      "--memory",
      "2G",
      "--cpus",
      "2",
      "--pids-limit",
      "512",
      "--network",
      resolveAgentTelemetryNetworkName("eveland-proj_123"),
      "--cap-drop",
      "ALL",
      "--cap-add",
      "SYS_ADMIN",
      "--cap-add",
      "NET_ADMIN",
      "--cap-add",
      "SYS_CHROOT",
      "--security-opt",
      "no-new-privileges",
      "--security-opt",
      "seccomp=unconfined",
      "--add-host",
      "host.docker.internal:host-gateway",
      "--publish",
      "127.0.0.1:43123:3000",
      "--volume",
      "/host/eveland/observability/proj_123/dep_456:/run/eveland/observability:ro",
      "--volume",
      "/host/eveland/sandbox/proj_123:/var/lib/eveland-sandbox",
      "--volume",
      "/host/eveland/memory/proj_123:/var/lib/eveland-memory",
      "--env",
      "EVELAND_SANDBOX_CACHE_DIR=/var/lib/eveland-sandbox",
      "--env-file",
      "/var/lib/eveland-data/deployment-env/eveland-proj_123.env",
      "eveland/proj_123:rel_456",
      "sh",
      "-lc",
      "npm run start",
    ]);
  });

  test("applies configured memory, CPU, and PID limits", () => {
    const args = buildDockerRunArgs({
      containerName: "eveland-proj_123",
      imageTag: "eveland/proj_123:rel_456",
      internalPort: 3000,
      hostPort: 43123,
      memoryMax: "1G",
      cpuQuota: "50%",
      tasksMax: 64,
      sandboxCacheDir: "/host/eveland/sandbox/proj_123",
      memoryRootDir: "/host/eveland/memory/proj_123",
      observabilityPolicyDir: "/host/eveland/observability/proj_123/dep_456",
      envFilePath: "/var/lib/eveland-data/deployment-env/eveland-proj_123.env",
      command: "npm run start",
    });

    expect(args).toContain("1G");
    expect(args).toContain("0.5");
    expect(args).toContain("64");
  });
});

describe("writeGeneratedDockerfile", () => {
  test("creates a Node runtime image definition without modifying source files", async () => {
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const dockerfilePath = await writeGeneratedDockerfile(buildDir);
    const contents = await readFile(dockerfilePath, "utf8");

    expect(dockerfilePath).toBe(path.join(buildDir, "Dockerfile"));
    expect(contents).toContain("FROM node:26-alpine");
    expect(contents).toContain(
      "apk add --no-cache bash bubblewrap ca-certificates curl findutils git grep iproute2 jq nftables openssl py3-pip python3 ripgrep socat unzip zstd",
    );
    expect(contents).toContain("ln -sf /usr/bin/python3 /usr/local/bin/python");
    expect(contents).toContain("ln -sf /usr/bin/pip3 /usr/local/bin/pip");
    expect(contents).toContain("npm install --global pnpm@11.7.0");
    expect(contents).toContain("mkdir -p /workspace");
    expect(contents).toContain(
      "COPY package*.json pnpm-lock.yaml* pnpm-workspace.yaml* .npmrc* ./",
    );
    expect(contents.indexOf("pnpm-workspace.yaml*")).toBeLessThan(
      contents.indexOf("pnpm install --frozen-lockfile"),
    );
    expect(contents).toContain(
      "if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile --config.minimum-release-age=0",
    );
    expect(contents).toContain("COPY . .");
    expect(contents).toContain("npx eve build");
    expect(contents).toContain("EXPOSE 3000");
  });

  test("installs the platform-owned world without changing the project package manifest or lock", async () => {
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const dockerfilePath = await writeGeneratedDockerfile(buildDir, {
      packageName: "@evelandhq/workflow-world",
      packageVersion: "2.4.0",
    });
    const contents = await readFile(dockerfilePath, "utf8");

    expect(contents).toContain(
      "npm install --no-save --package-lock=false --ignore-scripts @evelandhq/workflow-world@2.4.0",
    );
    expect(contents.indexOf("npm install --no-save")).toBeLessThan(
      contents.indexOf("npx eve build"),
    );
  });

  test("declares the Agent's non-secret variables so eve build can read them", async () => {
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const dockerfilePath = await writeGeneratedDockerfile(buildDir, undefined, [
      "MODEL_NAME",
      "OPENAI_BASE_URL",
    ]);
    const contents = await readFile(dockerfilePath, "utf8");

    expect(contents).toContain("ARG MODEL_NAME\nARG OPENAI_BASE_URL\n");
    expect(contents.indexOf("ARG MODEL_NAME")).toBeGreaterThan(contents.indexOf("COPY . ."));
    expect(contents.indexOf("ARG MODEL_NAME")).toBeLessThan(contents.indexOf("npx eve build"));
    expect(contents).not.toContain("ENV MODEL_NAME");
  });

  test("declares no build args when the Agent has no non-secret variables", async () => {
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const dockerfilePath = await writeGeneratedDockerfile(buildDir, undefined, []);

    expect(await readFile(dockerfilePath, "utf8")).not.toContain("ARG ");
  });
});

describe("processSafeName", () => {
  test("lowercases and replaces unsafe characters", () => {
    expect(processSafeName("Proj_ABC/9.x")).toBe("proj_abc-9.x");
  });

  test("never returns a path-traversal segment for dots-only input", () => {
    expect(processSafeName("..")).not.toBe("..");
    expect(processSafeName(".")).not.toBe(".");
    expect(processSafeName("...")).not.toBe("...");
  });
});

describe("buildDockerStartCommand", () => {
  test("bridges Ollama and executes eve start", () => {
    const command = buildDockerStartCommand({ hasLockfile: true }, 3000);
    expect(command).toContain("socat TCP-LISTEN:11434");
    expect(command).toContain("exec npx eve start --host 0.0.0.0 --port 3000");
  });
});

describe("createDockerAdapter listProcesses", () => {
  test("lists running containers whose name starts with the prefix", async () => {
    const adapter = createDockerAdapter(dockerAdapterConfig);
    vi.mocked(execa).mockResolvedValueOnce({
      failed: false,
      stdout: "eveland-proj_alpha-dep_one\neveland-proj_beta-dep_two\n",
    } as never);

    await expect(adapter.listProcesses!("eveland-")).resolves.toEqual([
      "eveland-proj_alpha-dep_one",
      "eveland-proj_beta-dep_two",
    ]);
    expect(execa).toHaveBeenLastCalledWith(
      "docker",
      ["ps", "--format", "{{.Names}}", "--filter", "name=^eveland-"],
      expect.objectContaining({ reject: false }),
    );
  });

  test("throws when the docker CLI cannot list containers", async () => {
    const adapter = createDockerAdapter(dockerAdapterConfig);
    vi.mocked(execa).mockResolvedValueOnce({
      failed: true,
      all: "Cannot connect to the Docker daemon",
    } as never);

    await expect(adapter.listProcesses!("eveland-")).rejects.toThrow(/docker ps/);
  });
});

describe("createDockerAdapter", () => {
  test("exposes the docker adapter name", () => {
    const adapter = createDockerAdapter(dockerAdapterConfig);
    expect(adapter.name).toBe("docker");
  });

  test("buildRelease writes a Dockerfile and shells out to docker build with the derived image tag", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(injectSandboxModules).mockClear();
    vi.mocked(execa)
      .mockResolvedValueOnce({ all: "" } as never)
      .mockResolvedValueOnce({ all: "docker build ok" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ entries: [{ nodeId: "__root__", providerName: "bwrap" }] }),
      } as never)
      .mockResolvedValueOnce({ exitCode: 0, all: "SANDBOX VERIFY OK" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          eveInfo: 'eve: compiling\n{"status":"ready","tools":["bash"]}',
          resolvedEveVersion: "1.0.0",
          schedulerDefinitions: [
            {
              key: "crm__sync",
              kind: "handler",
              cron: "0 2 * * *",
              timezone: "UTC",
              sourcePath: "agent/extensions/crm/schedules/sync.mjs",
              definitionHash: "a".repeat(64),
              modulePath: "node_modules/@acme/crm/dist/extension/schedules/sync.mjs",
            },
          ],
        }),
      } as never);
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const adapter = createDockerAdapter(dockerAdapterConfig);

    const result = await adapter.buildRelease({
      projectId: "Proj_123",
      releaseId: "Rel_456",
      sourcePath: "/workspace/source",
      buildDir,
      commandContext: { hasLockfile: true },
    });

    const dockerfilePath = path.join(buildDir, "Dockerfile");
    const contents = await readFile(dockerfilePath, "utf8");
    expect(contents).toContain("FROM node:26-alpine");
    expect(contents).toContain("RUN npx eve build && npx eve info --json > .eveland/eve-info.json");
    // eve CLI telemetry: off for the build RUN and for the deployed process.
    expect(contents).toContain("ENV EVE_TELEMETRY_DISABLED=1");
    await expect(
      readFile(path.join(buildDir, ".eveland", "verify-sandbox.mjs"), "utf8"),
    ).resolves.toContain("node eveland-verify.ts");

    expect(result.releaseRef).toBe("eveland/proj_123:rel_456");
    expect(injectSandboxModules).toHaveBeenCalledWith({
      releaseDir: buildDir,
      providerDistDir: "/opt/eveland/sandbox-bwrap",
    });
    expect(result.log).toContain("Injected eve sandbox modules: agent/sandbox.js");
    expect(result.log).toContain("Docker sandbox self-check passed");
    expect(result.discovery).toEqual({
      eveInfo: { status: "ready", tools: ["bash"] },
      resolvedEveVersion: "1.0.0",
      schedulerDefinitions: [
        {
          key: "crm__sync",
          kind: "handler",
          cron: "0 2 * * *",
          timezone: "UTC",
          sourcePath: "agent/extensions/crm/schedules/sync.mjs",
          definitionHash: "a".repeat(64),
          modulePath: "node_modules/@acme/crm/dist/extension/schedules/sync.mjs",
        },
      ],
      // The fake image carries no compiled agent output.
      staticModels: null,
    });
    expect(result.schedulerDefinitions?.map((definition) => definition.key)).toEqual(["crm__sync"]);
    expect(vi.mocked(execa).mock.calls).toEqual([
      ["cp", ["-a", "/workspace/source/.", buildDir]],
      [
        "docker",
        ["build", "--file", dockerfilePath, "--tag", "eveland/proj_123:rel_456", buildDir],
        { all: true },
      ],
      [
        "docker",
        [
          "run",
          "--rm",
          "--network",
          "none",
          "eveland/proj_123:rel_456",
          "node",
          "-e",
          expect.stringContaining("sandbox-prepared-artifacts.json"),
        ],
        { reject: false },
      ],
      [
        "docker",
        buildDockerSandboxVerifyArgs("eveland/proj_123:rel_456"),
        { all: true, reject: false },
      ],
      [
        "docker",
        [
          "run",
          "--rm",
          "--network",
          "none",
          "eveland/proj_123:rel_456",
          "node",
          "-e",
          expect.any(String),
        ],
        { reject: false },
      ],
    ]);
  });

  test("removes the Docker image and build directory when post-build verification fails", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(execa)
      .mockResolvedValueOnce({ all: "" } as never)
      .mockResolvedValueOnce({ all: "docker build ok" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ entries: [{ nodeId: "__root__", providerName: "bwrap" }] }),
      } as never)
      .mockResolvedValueOnce({
        exitCode: 1,
        all: "bwrap: Operation not permitted",
      } as never)
      .mockResolvedValueOnce({ failed: false, exitCode: 0, all: "" } as never);
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(
      adapter.buildRelease({
        projectId: "Proj_123",
        releaseId: "Rel_456",
        sourcePath: "/workspace/source",
        buildDir,
        commandContext: { hasLockfile: true },
      }),
    ).rejects.toThrow(/Operation not permitted/);

    await expect(access(buildDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(vi.mocked(execa).mock.calls.at(-1)).toEqual([
      "docker",
      ["image", "rm", "eveland/proj_123:rel_456"],
      { all: true, reject: false },
    ]);
  });

  test("warns when an Eve release has no agent root to receive the sandbox module", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(injectSandboxModules).mockResolvedValueOnce({
      rewritten: [],
      generated: [],
      replaced: [],
    });
    vi.mocked(execa)
      .mockResolvedValueOnce({ all: "" } as never)
      .mockResolvedValueOnce({ all: "docker build ok" } as never)
      .mockResolvedValueOnce({ exitCode: 0, all: "SANDBOX VERIFY OK" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          eveInfo: null,
          resolvedEveVersion: "1.0.0",
          schedulerDefinitions: [],
        }),
      } as never);
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const adapter = createDockerAdapter(dockerAdapterConfig);

    const result = await adapter.buildRelease({
      projectId: "Proj_123",
      releaseId: "Rel_456",
      sourcePath: "/workspace/source",
      buildDir,
      commandContext: { hasLockfile: true },
    });

    expect(result.log).toMatch(/WARNING.*no agent\/ directory/i);
    expect(result.log).toContain("fall back to eve's default sandbox");
  });

  test("checks the image's prepared sandboxes before the self-check", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(injectSandboxModules).mockResolvedValueOnce({
      generated: [],
      rewritten: ["agent/sandbox.ts"],
      replaced: [],
    });
    vi.mocked(execa)
      .mockResolvedValueOnce({ all: "" } as never)
      .mockResolvedValueOnce({ all: "docker build ok" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ entries: [{ nodeId: "__root__", providerName: "bwrap" }] }),
      } as never)
      .mockResolvedValueOnce({ exitCode: 0, all: "SANDBOX VERIFY OK" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          eveInfo: null,
          resolvedEveVersion: "1.0.0",
          schedulerDefinitions: [],
        }),
      } as never);
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const adapter = createDockerAdapter(dockerAdapterConfig);

    const result = await adapter.buildRelease({
      projectId: "Proj_123",
      releaseId: "Rel_456",
      sourcePath: "/workspace/source",
      buildDir,
      commandContext: { hasLockfile: true },
    });

    const reader = vi.mocked(execa).mock.calls[2]!;
    expect(reader[1]).toEqual(expect.arrayContaining(["run", "--rm", "--network", "none"]));
    expect(String((reader[1] as string[]).at(-1))).toContain(
      "/app/.output/.eve/compile/sandbox-prepared-artifacts.json",
    );
    expect(result.log).toContain("Redirected the project's authored sandbox (agent/sandbox.ts)");
    expect(result.log).not.toContain("no agent/ directory");
  });

  test("refuses an image whose sandbox was prepared by another provider", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(injectSandboxModules).mockResolvedValueOnce({
      generated: ["agent/sandbox.js"],
      rewritten: [],
      replaced: [],
    });
    vi.mocked(execa)
      .mockResolvedValueOnce({ all: "" } as never)
      .mockResolvedValueOnce({ all: "docker build ok" } as never)
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ entries: [{ nodeId: "__root__", providerName: "default" }] }),
      } as never);
    const buildDir = await mkdtemp(path.join(os.tmpdir(), "eveland-build-"));
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(
      adapter.buildRelease({
        projectId: "Proj_123",
        releaseId: "Rel_456",
        sourcePath: "/workspace/source",
        buildDir,
        commandContext: { hasLockfile: true },
      }),
    ).rejects.toThrow(/__root__ \(default\)/);
  });

  test("startProcess publishes the configured internal port and runs the eve start command", async () => {
    vi.mocked(execa).mockClear();
    const adapter = createDockerAdapter(dockerAdapterConfig);
    const sandboxCacheDir = "/var/lib/eveland-data/sandbox/proj_123";

    const result = await adapter.startProcess({
      processName: "eveland-proj_123",
      releaseRef: "eveland/proj_123:rel_456",
      port: 43123,
      env: { OPENAI_API_KEY: "sk-test-123456" },
      commandContext: { hasLockfile: true },
      sandboxCacheDir,
      memoryRootDir: "/var/lib/eveland-data/memory/proj_123",
      observabilityPolicyDir: "/var/lib/eveland-data/observability/proj_123/dep_456",
    });

    expect(result.internalPort).toBe(3000);
    const networkName = resolveAgentTelemetryNetworkName("eveland-proj_123");
    expect(vi.mocked(execa).mock.calls[0]).toEqual([
      "docker",
      ["network", "inspect", networkName],
      { all: true, reject: false },
    ]);
    expect(vi.mocked(execa).mock.calls[1]).toEqual([
      "docker",
      [
        "network",
        "connect",
        "--alias",
        "eveland-otel-collector",
        networkName,
        "eveland-otel-collector",
      ],
      { all: true, reject: false },
    ]);
    expect(vi.mocked(execa).mock.calls).toHaveLength(3);
    const [command, args] = vi.mocked(execa).mock.calls[2]!;
    expect(command).toBe("docker");
    expect(args).toContain("--publish");
    expect(args).toContain("127.0.0.1:43123:3000");
    expect(args).toContain("eveland/proj_123:rel_456");
    expect(args as string[]).toContain(`${sandboxCacheDir}:/var/lib/eveland-sandbox`);
    expect(args as string[]).toContain("EVELAND_SANDBOX_CACHE_DIR=/var/lib/eveland-sandbox");
    const runCommand = (args as string[]).at(-1);
    expect(runCommand).toContain("exec npx eve start --host 0.0.0.0 --port 3000");
  });

  test("creates and connects a deployment-isolated Agent telemetry network when it is missing", async () => {
    vi.mocked(execa).mockClear();
    const processName = "eveland-proj_123-dep_456";
    const networkName = resolveAgentTelemetryNetworkName(processName);
    vi.mocked(execa)
      .mockResolvedValueOnce({
        failed: true,
        all: `Error: No such network: ${networkName}`,
      } as never)
      .mockResolvedValueOnce({ failed: false, all: "" } as never)
      .mockResolvedValueOnce({ failed: false, all: "" } as never);

    await expect(
      ensureAgentTelemetryNetwork(processName, "custom-otel-collector"),
    ).resolves.toBeUndefined();

    expect(vi.mocked(execa).mock.calls).toEqual([
      ["docker", ["network", "inspect", networkName], { all: true, reject: false }],
      [
        "docker",
        [
          "network",
          "create",
          "--label",
          "com.eveland.managed=agent-telemetry",
          "--label",
          `com.eveland.process=${processName}`,
          networkName,
        ],
        { all: true, reject: false },
      ],
      [
        "docker",
        [
          "network",
          "connect",
          "--alias",
          "eveland-otel-collector",
          networkName,
          "custom-otel-collector",
        ],
        { all: true, reject: false },
      ],
    ]);
  });

  test("starts without the Collector and leaves the network for reconciliation", async () => {
    vi.mocked(execa).mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(execa)
      .mockResolvedValueOnce({ failed: false, all: "" } as never)
      .mockResolvedValueOnce({
        failed: true,
        all: "Error response from daemon: No such container: eveland-otel-collector",
      } as never)
      .mockResolvedValueOnce({ failed: false, all: "agent started" } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(
      adapter.startProcess({
        processName: "eveland-proj_123-dep_456",
        releaseRef: "eveland/proj_123:rel_456",
        port: 43123,
        env: {},
        commandContext: {
          hasLockfile: true,
        },
        sandboxCacheDir: "/var/lib/eveland-data/sandbox/proj_123",
        memoryRootDir: "/var/lib/eveland-data/memory/proj_123",
        observabilityPolicyDir: "/var/lib/eveland-data/observability/proj_123/dep_456",
      }),
    ).resolves.toMatchObject({ log: "agent started" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Collector"));
    warn.mockRestore();
  });

  test("finds and removes a managed network only while its Agent container is absent", async () => {
    vi.mocked(execa).mockClear();
    const processName = "eveland-proj_orphan-dep_orphan";
    const networkName = resolveAgentTelemetryNetworkName(processName);
    vi.mocked(execa)
      .mockResolvedValueOnce({
        failed: false,
        stdout: `${networkName}\t${processName}\n`,
      } as never)
      .mockResolvedValueOnce({
        failed: true,
        all: `Error: No such container: ${processName}`,
      } as never);

    await expect(listOrphanAgentTelemetryNetworks()).resolves.toEqual([
      { name: networkName, processName },
    ]);

    vi.mocked(execa)
      .mockResolvedValueOnce({
        failed: true,
        all: `Error: No such container: ${processName}`,
      } as never)
      .mockResolvedValueOnce({ failed: false, all: "" } as never)
      .mockResolvedValueOnce({ failed: false, all: "" } as never);

    await expect(
      removeOrphanAgentTelemetryNetwork({
        name: networkName,
        processName,
      }),
    ).resolves.toBe(true);
  });

  test("ensureProcess reuses a running container only after the daemon attests it publishes the port", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(execa)
      .mockResolvedValueOnce({ failed: false, stdout: "running\n", all: "running\n" } as never)
      .mockResolvedValueOnce({
        failed: false,
        stdout: "eveland-proj_123\n",
        all: "eveland-proj_123\n",
      } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    const result = await adapter.ensureProcess!({
      processName: "eveland-proj_123",
      releaseRef: "eveland/proj_123:rel_456",
      port: 43123,
      env: {},
      commandContext: { hasLockfile: true },
      sandboxCacheDir: "/var/lib/eveland-data/sandbox/proj_123",
      memoryRootDir: "/var/lib/eveland-data/memory/proj_123",
      observabilityPolicyDir: "/var/lib/eveland-data/observability/proj_123/dep_456",
    });

    expect(result.log).toContain("Reused ready Docker process");
    expect(vi.mocked(execa).mock.calls).toEqual([
      [
        "docker",
        ["inspect", "--format", "{{.State.Status}}", "eveland-proj_123"],
        { all: true, reject: false },
      ],
      [
        "docker",
        ["ps", "--filter", "publish=43123", "--format", "{{.Names}}"],
        { all: true, reject: false },
      ],
    ]);
  });

  test("ensureProcess stops a live container whose port is published by another container", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(execa)
      .mockResolvedValueOnce({ failed: false, stdout: "running\n", all: "running\n" } as never)
      .mockResolvedValueOnce({
        failed: false,
        stdout: "eveland-proj_other\n",
        all: "eveland-proj_other\n",
      } as never)
      .mockResolvedValueOnce({ failed: false, stdout: "", all: "" } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(
      adapter.ensureProcess!({
        processName: "eveland-proj_123",
        releaseRef: "eveland/proj_123:rel_456",
        port: 43123,
        env: {},
        commandContext: { hasLockfile: true },
        sandboxCacheDir: "/var/lib/eveland-data/sandbox/proj_123",
        memoryRootDir: "/var/lib/eveland-data/memory/proj_123",
        observabilityPolicyDir: "/var/lib/eveland-data/observability/proj_123/dep_456",
      }),
    ).rejects.toThrow(/published by eveland-proj_other/);
    expect(vi.mocked(execa).mock.calls[2]?.[1]).toEqual(["rm", "--force", "eveland-proj_123"]);
  });

  test("collects bounded container state and recent logs before cleanup", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(execa)
      .mockResolvedValueOnce({
        failed: false,
        stdout: "status=restarting restarting=true exitCode=1 oomKilled=false restartCount=4",
        all: "status=restarting restarting=true exitCode=1 oomKilled=false restartCount=4",
      } as never)
      .mockResolvedValueOnce({ failed: false, all: "Eve startup failed\nstack trace" } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig) as ReturnType<
      typeof createDockerAdapter
    > & {
      getProcessDiagnostics(processName: string): Promise<{ state: string; logs: string }>;
    };

    await expect(adapter.getProcessDiagnostics("eveland-proj_123")).resolves.toEqual({
      state: "status=restarting restarting=true exitCode=1 oomKilled=false restartCount=4",
      logs: "Eve startup failed\nstack trace",
    });
    expect(vi.mocked(execa).mock.calls).toEqual([
      [
        "docker",
        [
          "inspect",
          "--format",
          "status={{.State.Status}} restarting={{.State.Restarting}} exitCode={{.State.ExitCode}} oomKilled={{.State.OOMKilled}} restartCount={{.RestartCount}} error={{json .State.Error}}",
          "eveland-proj_123",
        ],
        { all: true, reject: false },
      ],
      ["docker", ["logs", "--tail", "200", "eveland-proj_123"], { all: true, reject: false }],
    ]);
  });

  test("stopProcess drains with docker stop before docker rm --force", async () => {
    vi.mocked(execa).mockClear();
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await adapter.stopProcess("eveland-proj_123");

    const networkName = resolveAgentTelemetryNetworkName("eveland-proj_123");
    expect(vi.mocked(execa).mock.calls).toEqual([
      // Without this first call `rm --force` is a bare SIGKILL and the Docker
      // runtime cuts in-flight requests that systemd's units would have
      // drained.
      [
        "docker",
        ["stop", "--time", String(resolveDockerStopGraceSeconds({})), "eveland-proj_123"],
        { reject: false },
      ],
      ["docker", ["rm", "--force", "eveland-proj_123"], { reject: false }],
      [
        "docker",
        ["network", "disconnect", "--force", networkName, "eveland-otel-collector"],
        { all: true, reject: false },
      ],
      ["docker", ["network", "rm", networkName], { all: true, reject: false }],
    ]);
  });

  test("stopProcess tolerates 'No such container' as a benign not-found (idempotent re-run)", async () => {
    vi.mocked(execa).mockClear();
    // The drain attempt fails the same way and is deliberately unchecked; the
    // `rm --force` below it stays the single authority.
    vi.mocked(execa)
      .mockResolvedValueOnce({
        failed: true,
        exitCode: 1,
        stderr: "Error: No such container: eveland-proj_123",
        all: "",
      } as never)
      .mockResolvedValueOnce({
        failed: true,
        exitCode: 1,
        stderr: "Error: No such container: eveland-proj_123",
        all: "",
      } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.stopProcess("eveland-proj_123")).resolves.toBeUndefined();
  });

  test("stopProcess succeeds when telemetry network cleanup still has active endpoints", async () => {
    vi.mocked(execa).mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(execa)
      .mockResolvedValueOnce({ failed: false } as never)
      .mockResolvedValueOnce({ failed: false } as never)
      .mockResolvedValueOnce({ failed: false, all: "" } as never)
      .mockResolvedValueOnce({
        failed: true,
        all: "Error response from daemon: network has active endpoints",
      } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.stopProcess("eveland-proj_123")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("orphan sweep will retry"));
    warn.mockRestore();
  });

  test("stopProcess throws naming the command and stderr when the docker daemon is unreachable", async () => {
    vi.mocked(execa).mockClear();
    const stderr =
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
    const unreachable = { failed: true, exitCode: 1, stderr, all: "" };
    // Once for the drain attempt, once for the `rm --force` that reports it.
    vi.mocked(execa)
      .mockResolvedValueOnce(unreachable as never)
      .mockResolvedValueOnce(unreachable as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.stopProcess("eveland-proj_123")).rejects.toThrow(
      /docker rm --force eveland-proj_123 failed/,
    );
    vi.mocked(execa)
      .mockResolvedValueOnce(unreachable as never)
      .mockResolvedValueOnce(unreachable as never);
    await expect(adapter.stopProcess("eveland-proj_123")).rejects.toThrow(stderr);
  });

  test("stopProcess throws when the docker CLI itself cannot be spawned (ENOENT)", async () => {
    vi.mocked(execa).mockClear();
    const unspawnable = { failed: true, exitCode: undefined, stderr: "", all: "" };
    vi.mocked(execa)
      .mockResolvedValueOnce(unspawnable as never)
      .mockResolvedValueOnce(unspawnable as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.stopProcess("eveland-proj_123")).rejects.toThrow(
      /docker rm --force eveland-proj_123 failed/,
    );
  });

  test("stopProcess throws on an unknown non-zero exit", async () => {
    vi.mocked(execa).mockClear();
    const denied = { failed: true, exitCode: 1, stderr: "permission denied", all: "" };
    vi.mocked(execa)
      .mockResolvedValueOnce(denied as never)
      .mockResolvedValueOnce(denied as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.stopProcess("eveland-proj_123")).rejects.toThrow(/permission denied/);
  });

  test("removeRelease tolerates an image that was already removed by a deletion retry", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(execa).mockResolvedValueOnce({
      failed: true,
      exitCode: 1,
      stderr: "Error response from daemon: No such image: eveland/proj_123:rel_456",
      all: "",
    } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.removeRelease!("eveland/proj_123:rel_456")).resolves.toBeUndefined();
    expect(vi.mocked(execa).mock.calls).toEqual([
      ["docker", ["image", "rm", "eveland/proj_123:rel_456"], { all: true, reject: false }],
    ]);
  });

  test("removeRelease still fails when Docker is unavailable", async () => {
    vi.mocked(execa).mockClear();
    const stderr = "Cannot connect to the Docker daemon";
    vi.mocked(execa).mockResolvedValueOnce({ failed: true, exitCode: 1, stderr, all: "" } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await expect(adapter.removeRelease!("eveland/proj_123:rel_456")).rejects.toThrow(stderr);
  });
});

describe("readImageDiscovery", () => {
  test("fails closed when the image is missing post-integration scheduler definitions", async () => {
    vi.mocked(execa).mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        eveInfo: '{"status":"ready"}',
        resolvedEveVersion: "1.0.0",
      }),
    } as never);

    await expect(readImageDiscovery("fixture:missing-definitions")).rejects.toThrow(
      /required scheduler definitions/i,
    );
  });

  /**
   * Runs the reader script the adapter hands `docker run` against a directory
   * standing in for the image's /app, so the paths it reads are the real ones.
   */
  async function readDiscoveryFrom(files: Record<string, string>) {
    const app = await mkdtemp(path.join(os.tmpdir(), "eveland-image-app-"));
    for (const [relativePath, content] of Object.entries({
      "node_modules/eve/package.json": JSON.stringify({ version: "1.11.0" }),
      ".eveland/scheduler/definitions.json": "[]",
      ...files,
    })) {
      await mkdir(path.dirname(path.join(app, relativePath)), { recursive: true });
      await writeFile(path.join(app, relativePath), content);
    }
    vi.mocked(execa).mockImplementationOnce((async (_command: string, args: string[]) => ({
      exitCode: 0,
      stdout: execFileSync(process.execPath, ["-e", args.at(-1)!.replaceAll("/app/", `${app}/`)], {
        encoding: "utf8",
      }),
    })) as never);
    return readImageDiscovery("fixture:image");
  }

  test("reads the Agent's string models from the image, whichever eve build wrote", async () => {
    await expect(
      readDiscoveryFrom({
        ".output/.eve/compile/agent-entry.mjs": agentEntryModule(agentEntryGraph),
      }),
    ).resolves.toMatchObject({ staticModels: { ids: FIXTURE_STRING_MODELS, unnamed: [] } });
    await expect(
      readDiscoveryFrom({
        ".output/.eve/compile/compiled-agent-manifest.json": JSON.stringify(compiledManifest),
      }),
    ).resolves.toMatchObject({ staticModels: { ids: FIXTURE_STRING_MODELS, unnamed: [] } });
  });

  test("reports models it cannot read from the image as unreadable, not as none", async () => {
    await expect(readDiscoveryFrom({})).resolves.toMatchObject({ staticModels: null });
  });

  test("fails closed when the image artifact reader cannot run", async () => {
    vi.mocked(execa).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "image read failed",
    } as never);

    await expect(readImageDiscovery("fixture:unreadable")).rejects.toThrow(
      /could not read build artifacts/i,
    );
  });
});

describe("isBenignDockerStopFailure", () => {
  test("tolerates a successful call", () => {
    expect(isBenignDockerStopFailure({ failed: false })).toBe(true);
  });

  test("tolerates 'No such container' -- the idempotent not-found case", () => {
    expect(
      isBenignDockerStopFailure({
        failed: true,
        exitCode: 1,
        stderr: "Error: No such container: eveland-proj_123",
      }),
    ).toBe(true);
  });

  test("does not tolerate a spawn failure (docker CLI missing, no exit code or stderr)", () => {
    expect(isBenignDockerStopFailure({ failed: true, exitCode: undefined, stderr: "" })).toBe(
      false,
    );
  });

  test("does not tolerate a daemon-unreachable error", () => {
    expect(
      isBenignDockerStopFailure({
        failed: true,
        exitCode: 1,
        stderr:
          "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      }),
    ).toBe(false);
  });

  test("does not tolerate an unknown non-zero exit", () => {
    expect(
      isBenignDockerStopFailure({ failed: true, exitCode: 1, stderr: "permission denied" }),
    ).toBe(false);
  });
});

describe("createDockerAdapter inspectProcess", () => {
  test("reports a paused container as failed so ensureProcess replaces it", async () => {
    vi.mocked(execa).mockClear();
    vi.mocked(execa).mockResolvedValueOnce({
      failed: false,
      stdout: "paused\n",
      all: "paused\n",
    } as never);
    const adapter = createDockerAdapter(dockerAdapterConfig);

    // A paused container never becomes ready on its own; "starting" made
    // activation poll health until timeout instead of replacing it.
    await expect(adapter.inspectProcess!("eveland-proj_p-dep_p1")).resolves.toBe("failed");
  });
});

describe("docker deployment secrets", () => {
  test("writes project secrets to a 0600 env file and keeps them off the argv", async () => {
    vi.mocked(execa).mockClear();
    const adapter = createDockerAdapter(dockerAdapterConfig);

    await adapter.startProcess({
      processName: "eveland-proj_sec-dep_sec1",
      releaseRef: "eveland/proj_sec:rel_1",
      port: 43200,
      env: { OPENAI_API_KEY: "sk-secret-value", WORKFLOW_WORLD_URL: "postgres://u:p@host/db" },
      commandContext: { hasLockfile: true },
      sandboxCacheDir: "/host/sandbox/proj_sec",
      memoryRootDir: "/host/memory/proj_sec",
      observabilityPolicyDir: "/host/observability/proj_sec",
    });

    // /proc/<pid>/cmdline and `docker inspect` must never carry the values.
    const runCall = vi
      .mocked(execa)
      .mock.calls.find(([, args]) => Array.isArray(args) && args[0] === "run");
    const runArgs = (runCall?.[1] ?? []) as string[];
    expect(runArgs.join(" ")).not.toContain("sk-secret-value");
    expect(runArgs.join(" ")).not.toContain("postgres://u:p@host/db");
    expect(runArgs).toContain("--env-file");

    const envFilePath = path.join(
      dockerAdapterDataDir,
      "deployment-env",
      "eveland-proj_sec-dep_sec1.env",
    );
    await expect(readFile(envFilePath, "utf8")).resolves.toBe(
      "OPENAI_API_KEY=sk-secret-value\nWORKFLOW_WORLD_URL=postgres://u:p@host/db\n",
    );
    const { mode } = await stat(envFilePath);
    expect(mode & 0o777).toBe(0o600);
  });

  test("deletes the decrypted env file when the container is stopped", async () => {
    vi.mocked(execa).mockClear();
    const adapter = createDockerAdapter(dockerAdapterConfig);
    await adapter.startProcess({
      processName: "eveland-proj_sec-dep_sec2",
      releaseRef: "eveland/proj_sec:rel_2",
      port: 43201,
      env: { OPENAI_API_KEY: "sk-secret-value" },
      commandContext: { hasLockfile: true },
      sandboxCacheDir: "/host/sandbox/proj_sec",
      memoryRootDir: "/host/memory/proj_sec",
      observabilityPolicyDir: "/host/observability/proj_sec",
    });
    const envFilePath = path.join(
      dockerAdapterDataDir,
      "deployment-env",
      "eveland-proj_sec-dep_sec2.env",
    );
    await expect(access(envFilePath)).resolves.toBeUndefined();

    await adapter.stopProcess("eveland-proj_sec-dep_sec2");

    await expect(access(envFilePath)).rejects.toThrow();
  });
});

describe("buildDockerEnvFileContent", () => {
  test("writes sorted unquoted assignments", () => {
    // Docker reads the value literally to end of line -- shell-style quotes
    // would become part of the value.
    expect(buildDockerEnvFileContent({ B_KEY: 'va"lue', A_KEY: "plain" })).toBe(
      'A_KEY=plain\nB_KEY=va"lue\n',
    );
  });

  test("rejects newline values a --env-file cannot represent", () => {
    expect(() => buildDockerEnvFileContent({ BAD: "line1\nline2" })).toThrow(/newline/);
  });
});
