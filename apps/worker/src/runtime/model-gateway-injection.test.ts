import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { MODEL_GATEWAY_ENV, MODEL_GATEWAY_KINDS } from "@evelandhq/core/model-gateway";
import { describe, expect, test } from "vitest";

import {
  MODEL_GATEWAY_INSTRUMENTATION_FILE,
  MODEL_GATEWAY_RUNTIME_FILE,
  bundleModelGatewayRuntime,
  injectModelGateway,
} from "./model-gateway-injection.js";

const execFileAsync = promisify(execFile);

async function releaseWithAgentDir(): Promise<string> {
  const releaseDir = await mkdtemp(path.join(tmpdir(), "eveland-model-gateway-"));
  await mkdir(path.join(releaseDir, "agent"), { recursive: true });
  await writeFile(path.join(releaseDir, "agent", "instructions.md"), "Be brief.\n");
  return releaseDir;
}

describe("injectModelGateway", () => {
  test("writes the instrumentation shim and the bundled runtime into an eve 1.0 release", async () => {
    const releaseDir = await releaseWithAgentDir();

    const result = await injectModelGateway({ releaseDir });

    expect(result).toEqual({
      status: "injected",
      injectedFiles: [`agent/instrumentation/${MODEL_GATEWAY_INSTRUMENTATION_FILE}`],
      runtimeFile: MODEL_GATEWAY_RUNTIME_FILE,
    });
    const shim = await readFile(
      path.join(releaseDir, "agent", "instrumentation", MODEL_GATEWAY_INSTRUMENTATION_FILE),
      "utf8",
    );
    expect(shim).toContain('import { defineInstrumentation } from "eve/instrumentation";');
    expect(shim).toContain('from "../../.eveland/model-gateway/runtime.mjs"');
    expect(shim).toContain("setup()");
    await expect(
      readFile(path.join(releaseDir, MODEL_GATEWAY_RUNTIME_FILE), "utf8"),
    ).resolves.toContain("installModelGateway");
  });

  test("uses the release root as the agent root when there is no agent/ directory", async () => {
    const releaseDir = await mkdtemp(path.join(tmpdir(), "eveland-model-gateway-root-"));
    await writeFile(path.join(releaseDir, "instructions.md"), "Be brief.\n");

    const result = await injectModelGateway({ releaseDir });

    expect(result).toMatchObject({
      status: "injected",
      injectedFiles: [`instrumentation/${MODEL_GATEWAY_INSTRUMENTATION_FILE}`],
    });
    const shim = await readFile(
      path.join(releaseDir, "instrumentation", MODEL_GATEWAY_INSTRUMENTATION_FILE),
      "utf8",
    );
    expect(shim).toContain('from "../.eveland/model-gateway/runtime.mjs"');
  });

  test.each(["eveland-model-gateway.ts", "eveland-model-gateway.js", "eveland-model-gateway.mts"])(
    "refuses to overwrite an authored instrumentation file named %s",
    async (authored) => {
      const releaseDir = await releaseWithAgentDir();
      await mkdir(path.join(releaseDir, "agent", "instrumentation"));
      await writeFile(path.join(releaseDir, "agent", "instrumentation", authored), "export {};\n");

      await expect(injectModelGateway({ releaseDir })).rejects.toThrow(
        /Reserved instrumentation file .*eveland-model-gateway.* already exists/,
      );
    },
  );
});

describe("bundled Model Gateway runtime", () => {
  test("is self-contained: no bare imports left for the release to resolve", async () => {
    const bundle = await bundleModelGatewayRuntime();
    const bareImports = [
      ...bundle.matchAll(/(?:^|[\s;])import\s*(?:[^"';]*?from\s*)?["']([^"']+)["']/g),
    ]
      .map((match) => match[1]!)
      .filter((specifier) => !specifier.startsWith("node:"));
    expect(bareImports).toEqual([]);
  });

  test("loads as native ES module code, where no global require exists", async () => {
    // The bundle inlines CommonJS dependencies (@vercel/oidc, through
    // @ai-sdk/gateway) that call require() for Node builtins. eve 1.7+ dev
    // loads instrumentation natively rather than re-bundling it, and native
    // ES module scope has no require. Vitest and `node -e` both provide a
    // global one, so the import has to run in a plain module child process.
    const releaseDir = await releaseWithAgentDir();
    await injectModelGateway({ releaseDir });
    const entry = path.join(releaseDir, "load-runtime.mjs");
    await writeFile(
      entry,
      [
        `const runtime = await import(${JSON.stringify(pathToFileURL(path.join(releaseDir, MODEL_GATEWAY_RUNTIME_FILE)).href)});`,
        "const target = {};",
        `const result = runtime.installModelGateway({ env: ${JSON.stringify({
          [MODEL_GATEWAY_ENV.kind]: "vercel",
          [MODEL_GATEWAY_ENV.key]: "sk-project",
        })}, target });`,
        "if (result.status !== 'installed' || target.AI_SDK_DEFAULT_PROVIDER == null) process.exit(3);",
        "",
      ].join("\n"),
    );

    const child = await execFileAsync(process.execPath, [entry], { cwd: releaseDir }).then(
      () => ({ code: 0, stderr: "" }),
      (error: { code?: number; stderr?: string }) => ({
        code: error.code ?? 1,
        stderr: error.stderr ?? "",
      }),
    );
    expect(child).toEqual({ code: 0, stderr: "" });
  });

  // The Worker writes these variable names and the runtime reads them; this is
  // the one place both sides meet, so a rename on either side fails here.
  test.each(MODEL_GATEWAY_KINDS)(
    "installs a %s provider from the reserved variables the Worker delivers",
    async (kind) => {
      const releaseDir = await releaseWithAgentDir();
      await injectModelGateway({ releaseDir });
      const runtime = (await import(
        pathToFileURL(path.join(releaseDir, MODEL_GATEWAY_RUNTIME_FILE)).href
      )) as {
        installModelGateway(options: { env: Record<string, string>; target: object }): unknown;
      };

      const target: Record<string, unknown> = {};
      const env = {
        [MODEL_GATEWAY_ENV.kind]: kind,
        [MODEL_GATEWAY_ENV.url]: "https://gateway.example/v1",
        [MODEL_GATEWAY_ENV.key]: "sk-project",
      };
      expect(runtime.installModelGateway({ env, target })).toEqual({ status: "installed", kind });
      expect(target.AI_SDK_DEFAULT_PROVIDER).toBeDefined();
    },
  );
});
