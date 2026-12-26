import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { injectWorkflowWorld } from "./workflow-world.js";

// The generated root config is what every shared-World Release builds from, so
// it must satisfy eve's real compiler. eve only accepts an agent config that
// carries defineAgent's brand, a non-enumerable symbol a plain object (or a
// spread of a branded one) lacks.
const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const eveRoot = path.join(repoRoot, "packages/agent-scheduler/node_modules/eve");
const worldPackageRoot = path.join(repoRoot, "apps/worker/node_modules/@evelandhq/workflow-world");
const worldConfig = { packageName: "@evelandhq/workflow-world", packageVersion: "2.4.0" };
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("the injected workflow-world config builds on the verified eve", () => {
  test("when the project has no agent config", async () => {
    const releaseDir = await release(eveRoot, {});
    const result = await injectWorkflowWorld({ releaseDir, config: worldConfig });

    expect(result).toEqual({ agentConfigPath: "agent/agent.mts" });
    await expect(
      readFile(path.join(releaseDir, result.agentConfigPath), "utf8"),
    ).resolves.toContain('world: "@evelandhq/workflow-world"');
    await build(eveRoot, releaseDir);
  }, 120_000);

  test("when the project authored a defineAgent config", async () => {
    const releaseDir = await release(eveRoot, {
      "agent/agent.ts": [
        'import { defineAgent } from "eve";',
        "",
        "// authored",
        'export default defineAgent({ model: "anthropic/claude-sonnet-5" });',
        "",
      ].join("\n"),
    });
    const result = await injectWorkflowWorld({ releaseDir, config: worldConfig });

    expect(result).toEqual({
      agentConfigPath: "agent/agent.mts",
      authoredConfigPath: "agent/eveland-authored-agent.ts",
    });
    await expect(
      readFile(path.join(releaseDir, result.authoredConfigPath!), "utf8"),
    ).resolves.toContain("// authored");
    const generated = await readFile(path.join(releaseDir, result.agentConfigPath), "utf8");
    expect(generated).toContain('from "./eveland-authored-agent.ts"');
    expect(generated).toContain('world: "@evelandhq/workflow-world"');
    await build(eveRoot, releaseDir);
  }, 120_000);
});

// eve 1.26 to 1.28 look a subagent's config up under the root's key when the
// subagent's own cannot be written as JSON (a model object, a function), so
// with both named `agent.ts` the subagent silently runs the root's config.
test("a subagent's authored model object is not replaced by the root's config", async () => {
  const releaseDir = await release(eveRoot, {
    "agent/agent.ts":
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "vendor/root", modelContextWindowTokens: 200000 });\n',
    "agent/subagents/child/instructions.md": "Child.\n",
    "agent/subagents/child/agent.ts": [
      'import { defineAgent } from "eve";',
      "const model = {",
      '  specificationVersion: "v4", provider: "custom", modelId: "child-model", supportedUrls: {},',
      '  doGenerate: async () => { throw new Error("unused"); },',
      '  doStream: async () => { throw new Error("unused"); },',
      "};",
      'export default defineAgent({ description: "The child.", model, modelContextWindowTokens: 200000 });',
      "",
    ].join("\n"),
  });
  await injectWorkflowWorld({ releaseDir, config: worldConfig });
  await build(eveRoot, releaseDir);

  await expect(builtAgentConfig(releaseDir)).resolves.toMatchObject({
    model: "vendor/root",
    child: { description: "The child.", model: "child-model" },
  });
}, 120_000);

test("a plain-object config builds on the verified eve and gets the World", async () => {
  // eve 1.26 dropped the defineAgent requirement for the config's default export.
  const releaseDir = await release(eveRoot, {
    "agent/agent.ts": 'export default { model: "anthropic/claude-sonnet-5" };\n',
  });
  await injectWorkflowWorld({ releaseDir, config: worldConfig });
  await build(eveRoot, releaseDir);

  await expect(builtAgentConfig(releaseDir)).resolves.toMatchObject({
    model: "anthropic/claude-sonnet-5",
    world: "@evelandhq/workflow-world",
  });
}, 120_000);

// eve 1.0 to 1.25 refuse a config without defineAgent's brand. The wrapper must
// not turn one they would refuse into one they accept.
test.each([
  { authored: "{ model: 'm' }", branded: false },
  { authored: "defineAgent({ model: 'm' })", branded: true },
])("the wrapper keeps the authored brand: $authored", async ({ authored, branded }) => {
  const releaseDir = await mkdtemp(path.join(os.tmpdir(), "eveland-world-brand-"));
  roots.push(releaseDir);
  await writeFiles(releaseDir, {
    "package.json": '{ "type": "module" }',
    "node_modules/eve/package.json": '{ "name": "eve", "type": "module", "exports": "./index.js" }',
    "node_modules/eve/index.js":
      'export const defineAgent = (config) => Object.defineProperty({ ...config }, Symbol.for("eve.defined-agent"), { value: true });\n',
    "agent/agent.ts": `import { defineAgent } from "eve";\nvoid defineAgent;\nexport default ${authored};\n`,
  });
  const { agentConfigPath } = await injectWorkflowWorld({ releaseDir, config: worldConfig });
  const { stdout } = await execFileAsync(process.execPath, [
    "--input-type=module",
    "-e",
    `const { default: config } = await import(${JSON.stringify(pathToFileURL(path.join(releaseDir, agentConfigPath)).href)});
     console.log(JSON.stringify({ branded: config[Symbol.for("eve.defined-agent")] === true, world: config.experimental.workflow.world }));`,
  ]);
  expect(JSON.parse(stdout)).toEqual({ branded, world: "@evelandhq/workflow-world" });
});

/** What the built agent entry gives the runtime: eve assembles it from the compiled graph. */
async function builtAgentConfig(releaseDir: string): Promise<unknown> {
  const entry = pathToFileURL(path.join(releaseDir, ".output/.eve/compile/agent-entry.mjs")).href;
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { agentConfig } = await import(${JSON.stringify(entry)});
       const idOf = (model) => (typeof model === "string" ? model : model?.modelId);
       const child = agentConfig.subagents?.child;
       console.log(JSON.stringify({
         model: idOf(agentConfig.model),
         world: agentConfig.experimental?.workflow?.world,
         child: child && { description: child.description, model: idOf(child.model) },
       }));`,
    ],
    { cwd: releaseDir },
  );
  return JSON.parse(stdout);
}

async function release(eveRoot: string, files: Record<string, string>): Promise<string> {
  const releaseDir = await mkdtemp(path.join(os.tmpdir(), "eveland-world-injection-"));
  roots.push(releaseDir);
  const eveVersion = JSON.parse(await readFile(path.join(eveRoot, "package.json"), "utf8")).version;
  await writeFile(
    path.join(releaseDir, "package.json"),
    JSON.stringify({
      name: "world-injection",
      private: true,
      type: "module",
      dependencies: { eve: eveVersion },
    }),
  );
  await mkdir(path.join(releaseDir, "agent"), { recursive: true });
  await writeFile(path.join(releaseDir, "agent/instructions.md"), "World injection fixture.\n");
  await writeFiles(releaseDir, files);
  await mkdir(path.join(releaseDir, "node_modules/@evelandhq"), { recursive: true });
  await symlink(eveRoot, path.join(releaseDir, "node_modules/eve"));
  await symlink(worldPackageRoot, path.join(releaseDir, "node_modules/@evelandhq/workflow-world"));
  return releaseDir;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), content);
  }
}

async function build(eveRoot: string, releaseDir: string): Promise<void> {
  await execFileAsync(
    process.execPath,
    [path.join(eveRoot, "bin/eve.js"), "build", "--skip-sandbox-prewarm"],
    { cwd: releaseDir, env: { ...process.env, EVE_TELEMETRY_DISABLED: "1" } },
  );
}
