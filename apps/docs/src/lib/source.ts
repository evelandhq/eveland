import { loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";
import { i18n } from "@/lib/i18n";

// The documentation content is single-sourced from the repository-root docs/
// tree so the same files are readable on GitHub and rendered on eveland.ai.
// Every page loads up front (`async: false`): the site is a static export, so
// nothing is gained by deferring a page's content to its render. Processed
// Markdown stays off: scripts/generate-llm-pages.mjs writes the .md pages, and
// its compiled export imports fumadocs-core from the content's own directory,
// outside this app, where pnpm leaves nothing to resolve it.
const docs = defineDocs({
  dir: "../../docs",
  docs: { async: false, postprocess: { includeProcessedMarkdown: false } },
});

export const source = loader({
  baseUrl: "/docs",
  i18n,
  source: docs.toFumadocsSource(),
});
