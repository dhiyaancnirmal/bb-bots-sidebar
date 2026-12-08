// Blocking UI boundary checker matching .semguard/rules/ui-no-host-imports.dl.
// Runs via TypeScript's AST parser with no external binary so `npm run check` and `npm test`
// always fail on direct, dynamic, re-exported, or transitive host/server/Node imports from UI.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => name.replace(/^node:/, "")),
]);

const HOST_PACKAGES = new Set([
  "@get-bb/plugin-sdk/host",
  "better-sqlite3",
]);

const UI_ROOT_DIRS = ["app", "components", "hooks"];
const UI_ROOT_FILES = ["app.tsx", "app.ts"];
const SERVER_OR_STORE_PATH = /^(?:server|host)\.tsx?$|(?:^|[-/])(?:server|store)\.ts$/;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "spikes"]);

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function isForbiddenExternal(specifier) {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(specifier) || HOST_PACKAGES.has(specifier);
}

function isForbiddenLocal(relPosix) {
  return SERVER_OR_STORE_PATH.test(relPosix);
}

function resolveLocal(root, fromRel, specifier) {
  let base;
  if (specifier.startsWith("@/")) {
    base = path.join(root, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(path.join(root, fromRel)), specifier);
  } else {
    return null;
  }

  const candidates = [];
  if (/\.(?:js|jsx|mjs|cjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, base);
  } else {
    candidates.push(base);
    for (const ext of SOURCE_EXTENSIONS) candidates.push(`${base}${ext}`);
    for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx"]) candidates.push(path.join(base, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const rel = path.relative(root, candidate);
      if (!rel.startsWith("..")) return toPosix(rel);
    }
  }
  return null;
}

function isTypeOnlyImport(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return clause.namedBindings.elements.length > 0
      && clause.namedBindings.elements.every((element) => element.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExport(node) {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.length > 0
      && node.exportClause.elements.every((element) => element.isTypeOnly);
  }
  return false;
}

function readValueImports(root, relPosix) {
  const absPath = path.join(root, relPosix);
  const source = readFileSync(absPath, "utf8");
  const scriptKind = relPosix.endsWith(".tsx") || relPosix.endsWith(".jsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPosix, source, ts.ScriptTarget.Latest, true, scriptKind);
  const edges = [];

  function record(specifier, node) {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    edges.push({ specifier, line });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !isTypeOnlyImport(node)) {
      record(node.moduleSpecifier.text, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !isTypeOnlyExport(node)) {
      record(node.moduleSpecifier.text, node);
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0])
    ) {
      record(node.arguments[0].text, node);
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "require"
      && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0])
    ) {
      record(node.arguments[0].text, node);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return edges;
}

function collectSourceFiles(root, dirRel, out) {
  const abs = path.join(root, dirRel);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = toPosix(path.join(dirRel, entry.name));
    if (entry.isDirectory()) {
      collectSourceFiles(root, rel, out);
    } else if (/\.(?:tsx?|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(rel);
    }
  }
}

/**
 * Checks every UI source file under `app.tsx`, `app/`, `components/`, and `hooks/` for value
 * imports that reach Node builtins, host-only packages, or server/store modules (directly or
 * transitively).
 */
export function checkUiBoundary(root) {
  const uiFiles = [];
  for (const file of UI_ROOT_FILES) {
    if (existsSync(path.join(root, file))) uiFiles.push(file);
  }
  for (const dir of UI_ROOT_DIRS) collectSourceFiles(root, dir, uiFiles);
  uiFiles.sort();

  const edgeCache = new Map();
  const edgesOf = (rel) => {
    let cached = edgeCache.get(rel);
    if (!cached) {
      cached = readValueImports(root, rel);
      edgeCache.set(rel, cached);
    }
    return cached;
  };

  // Memoize whether a local module can reach a forbidden host/server target, storing a
  // witness chain when it can. Only memoize `null` when DFS didn't cut off on an active cycle.
  const reachMemo = new Map();
  function reachesForbidden(rel, visiting) {
    if (isForbiddenLocal(rel)) return { witness: [rel], hitCycle: false };
    if (reachMemo.has(rel)) return { witness: reachMemo.get(rel), hitCycle: false };
    if (visiting.has(rel)) return { witness: null, hitCycle: true };
    visiting.add(rel);
    let witness = null;
    let hitCycle = false;
    for (const edge of edgesOf(rel)) {
      if (isForbiddenExternal(edge.specifier)) {
        witness = [rel, edge.specifier];
        break;
      }
      const next = resolveLocal(root, rel, edge.specifier);
      if (!next) continue;
      const sub = reachesForbidden(next, visiting);
      if (sub.witness) {
        witness = [rel, ...sub.witness];
        break;
      }
      if (sub.hitCycle) hitCycle = true;
    }
    visiting.delete(rel);
    if (witness !== null || !hitCycle) reachMemo.set(rel, witness);
    return { witness, hitCycle };
  }

  const violations = [];
  for (const file of uiFiles) {
    for (const edge of edgesOf(file)) {
      if (isForbiddenExternal(edge.specifier)) {
        violations.push({
          rule: "ui-no-host-imports",
          file,
          line: edge.line,
          target: edge.specifier,
          chain: [file, edge.specifier],
        });
        continue;
      }
      const resolved = resolveLocal(root, file, edge.specifier);
      if (!resolved) continue;
      const { witness } = reachesForbidden(resolved, new Set([file]));
      if (witness) {
        violations.push({
          rule: "ui-no-host-imports",
          file,
          line: edge.line,
          target: resolved,
          chain: [file, ...witness],
        });
      }
    }
  }

  return { scannedUiFiles: uiFiles.length, violations };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootArgIndex = process.argv.indexOf("--root");
  const root = rootArgIndex >= 0 && process.argv[rootArgIndex + 1]
    ? path.resolve(process.argv[rootArgIndex + 1])
    : fileURLToPath(new URL("..", import.meta.url));
  const result = checkUiBoundary(root);
  if (result.violations.length > 0) {
    for (const v of result.violations) {
      console.error(`error[${v.rule}] ${v.file}:${v.line} imports forbidden host/server dependency ${v.target} (${v.chain.join(" -> ")})`);
    }
    console.error(`\nUI boundary check failed: ${result.violations.length} violation(s) across ${result.scannedUiFiles} UI file(s).`);
    process.exit(1);
  }
  console.log(`UI boundary check passed: 0 violations across ${result.scannedUiFiles} UI file(s).`);
}
