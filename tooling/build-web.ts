// Builds the React dashboard into `web/dist` so the Rust backend can
// serve it as static files (the Bun backend bundles it in memory instead).
//
// `splitting` keeps lazy tabs and shared code in separate chunks. Every
// output gets a sha256 content hash in its filename so the backend can serve
// it as immutable, and chunk references are rewritten to the final names.
//
// Usage: bun tooling/build-web.ts            (development bundle)
//        NODE_ENV=production bun tooling/build-web.ts

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const webDir = join(root, "web");
const outDir = join(webDir, "dist");
const webOutDir = join(outDir, "_web");
const isDev = process.env.NODE_ENV !== "production";

await rm(outDir, { recursive: true, force: true });
await mkdir(webOutDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(webDir, "src", "main.tsx")],
  target: "browser",
  format: "esm",
  splitting: true,
  minify: !isDev,
  sourcemap: isDev ? "inline" : "none",
  define: {
    "process.env.NODE_ENV": JSON.stringify(isDev ? "development" : "production"),
  },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// Derived from Bun's own types so new artifact kinds (e.g. declaration,
// aot-source) never break the build script.
type OutputKind = (typeof result.outputs)[number]["kind"];

interface PendingFile {
  kind: OutputKind;
  oldName: string;
  name: string;
  bytes: Uint8Array;
}

const HASH_LENGTH = 10;

const contentHash = (bytes: Uint8Array, length = HASH_LENGTH) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, length);

const pending: PendingFile[] = [];
for (const output of result.outputs) {
  pending.push({
    kind: output.kind,
    oldName: output.path.split(/[\\/]/).pop()!,
    name: "",
    bytes: new Uint8Array(await output.arrayBuffer()),
  });
}

// Assign deterministic, hex-hashed names. Bun's own `[hash]` token is not
// hexadecimal, so it cannot be used with the backend's immutable-cache rule.
const usedNames = new Set<string>();
const renames = new Map<string, string>();

for (const file of pending) {
  const dot = file.oldName.lastIndexOf(".");
  const stem = dot === -1 ? file.oldName : file.oldName.slice(0, dot);
  const extension = dot === -1 ? "" : file.oldName.slice(dot + 1);

  for (let length = HASH_LENGTH; length <= 32; length += 2) {
    const hash = contentHash(file.bytes, length);
    const candidate =
      file.kind === "entry-point"
        ? `main.${hash}.${extension}`
        : file.kind === "chunk"
          ? `chunk.${hash}.${extension}`
          : `${stem.replace(/-[a-z0-9]+$/, "") || "asset"}.${hash}.${extension}`;
    if (usedNames.has(candidate)) continue;
    usedNames.add(candidate);
    file.name = candidate;
    renames.set(file.oldName, candidate);
    break;
  }

  if (!file.name) throw new Error(`could not find a unique output name for ${file.oldName}`);
}

const specifierPattern = /(["'])\.\/([^"'\n]+)\1/g;

const rewriteReferences = (source: string) =>
  source.replace(specifierPattern, (match, quote: string, specifier: string) => {
    const renamed = renames.get(specifier);
    return renamed ? `${quote}./${renamed}${quote}` : match;
  });

const decoder = new TextDecoder();
const encoder = new TextEncoder();

for (const file of pending) {
  if (file.name.endsWith(".js") || file.name.endsWith(".mjs")) {
    file.bytes = encoder.encode(rewriteReferences(decoder.decode(file.bytes)));
  }
  await writeFile(join(webOutDir, file.name), file.bytes);
}

const entry = pending.find((file) => file.kind === "entry-point");
const css = pending.find((file) => file.name.endsWith(".css"));
if (!entry || !css) throw new Error("build did not produce a JS entry and a CSS bundle");

// Every relative JS/CSS reference between outputs (entry chunk manifest,
// static imports and dynamic imports) must resolve to a file we just wrote.
for (const file of pending) {
  if (!file.name.endsWith(".js") && !file.name.endsWith(".mjs")) continue;
  for (const match of decoder.decode(file.bytes).matchAll(specifierPattern)) {
    const specifier = match[2]!;
    if (!/\.(?:js|mjs|css)$/.test(specifier)) continue;
    if (!existsSync(join(webOutDir, specifier))) {
      throw new Error(`${file.name} references missing output: ${specifier}`);
    }
  }
}

// Public assets are referenced both as `/favicon.ico` (root) and
// `/public/fonts/...` (nested), so copy them to both locations.
const publicDir = join(webDir, "public");
if (existsSync(publicDir)) {
  await cp(publicDir, join(outDir, "public"), { recursive: true });
  await cp(publicDir, outDir, { recursive: true });
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<link rel="icon" type="image/x-icon" href="/favicon.ico" />
<link rel="icon" type="image/svg+xml" href="/tenrouter.svg" />
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
<link rel="manifest" href="/site.webmanifest" />
<meta name="theme-color" content="#0B0D12" />
<link
  rel="preload"
  href="/public/fonts/Geist-Variable.woff2"
  as="font"
  type="font/woff2"
  crossorigin
/>
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>TENRouter | High Performance AI Gateway</title>
<meta property="og:title" content="TENRouter | High Performance AI Gateway" />
<meta property="og:description" content="Self-hosted AI gateway for OpenAI- and Anthropic-compatible clients." />
<meta property="og:image" content="/og-image.png" />
<meta name="twitter:card" content="summary_large_image" />
<link rel="stylesheet" href="/public/fonts.css" />
<link rel="stylesheet" href="/_web/${css.name}" />
</head>
<body>
<div id="root"></div>
<script type="module" src="/_web/${entry.name}"></script>
</body>
</html>`;

await writeFile(join(outDir, "index.html"), html);
console.log(
  `[web] dashboard built into ${outDir} (${isDev ? "development" : "production"}): ` +
    `${pending.length} files, entry ${entry.name}, css ${css.name}`,
);
