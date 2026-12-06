// Before/after scorecard for the shipped plugin source. Run: node scripts/scorecard.ts [--root <checkout>] [--json]
// Scope: tracked .ts/.tsx outside tests/, smoke/, spikes/, library/, docs/, scripts/ and *.config.ts.
// SLOC counts lines holding a code token; "formatted" SLOC reprints each file with Prettier first,
// so a denser line style cannot lower it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as prettier from "prettier";
import ts from "typescript";

const args = process.argv.slice(2);
const rootFlag = args.indexOf("--root");
const root = rootFlag === -1 ? process.cwd() : (args[rootFlag + 1] ?? process.cwd());
const excluded = /^(tests|smoke|spikes|library|docs|scripts|node_modules)\/|\.config\.ts$/;

const files = execFileSync("git", ["ls-files", "*.ts", "*.tsx"], { cwd: root, encoding: "utf8" })
  .split("\n").filter((file) => file !== "" && !excluded.test(file));

type Counts = {
  lines: number; sloc: number; formattedSloc: number; tokens: number;
  functions: number; decisions: number; maxCyclomatic: number;
  any: number; asCasts: number; nonNull: number; tsDirectives: number; lintDisables: number;
  optionalFields: number;
};
const zero = (): Counts => ({
  lines: 0, sloc: 0, formattedSloc: 0, tokens: 0, functions: 0, decisions: 0, maxCyclomatic: 0,
  any: 0, asCasts: 0, nonNull: 0, tsDirectives: 0, lintDisables: 0, optionalFields: 0,
});

function parse(file: string, text: string) {
  const tsx = file.endsWith(".tsx");
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

// Leaf tokens of the parsed tree, so template, regex and JSX text scan in context. Comments are trivia.
function scan(sourceFile: ts.SourceFile) {
  const codeLines = new Set<number>();
  let tokens = 0;
  const lineOf = (pos: number) => sourceFile.getLineAndCharacterOfPosition(pos).line;
  const visit = (node: ts.Node) => {
    const children = node.getChildren(sourceFile);
    if (children.length > 0) { children.forEach(visit); return; }
    if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
    if (ts.isJsxText(node) && node.containsOnlyTriviaWhiteSpaces) return;
    tokens++;
    for (let line = lineOf(node.getStart(sourceFile)); line <= lineOf(node.getEnd()); line++) codeLines.add(line);
  };
  visit(sourceFile);
  const text = sourceFile.text;
  return {
    sloc: codeLines.size, tokens,
    directives: (text.match(/@ts-(ignore|expect-error|nocheck)/g) ?? []).length,
    disables: (text.match(/eslint-disable/g) ?? []).length,
  };
}

const LOGICAL = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function isDecision(node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.IfStatement:
    case ts.SyntaxKind.ConditionalExpression:
    case ts.SyntaxKind.CaseClause:
    case ts.SyntaxKind.ForStatement:
    case ts.SyntaxKind.ForInStatement:
    case ts.SyntaxKind.ForOfStatement:
    case ts.SyntaxKind.WhileStatement:
    case ts.SyntaxKind.DoStatement:
    case ts.SyntaxKind.CatchClause:
      return true;
    case ts.SyntaxKind.BinaryExpression:
      return LOGICAL.has((node as ts.BinaryExpression).operatorToken.kind);
    default:
      return (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node))
        && node.questionDotToken !== undefined;
  }
}

function walk(sourceFile: ts.SourceFile, counts: Counts) {
  const stack: number[] = [1]; // cyclomatic of the enclosing function; index 0 is module scope
  const visit = (node: ts.Node) => {
    const isFunction = ts.isFunctionLike(node) && "body" in node && node.body !== undefined;
    if (isFunction) { counts.functions++; stack.push(1); }
    if (isDecision(node)) { counts.decisions++; stack[stack.length - 1]++; }
    if (node.kind === ts.SyntaxKind.AnyKeyword) counts.any++;
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const isConst = ts.isTypeReferenceNode(node.type) && node.type.typeName.getText(sourceFile) === "const";
      if (!isConst) counts.asCasts++;
    }
    if (ts.isNonNullExpression(node)) counts.nonNull++;
    if ((ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) && node.questionToken) counts.optionalFields++;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && /^(optional|nullable|nullish)$/.test(node.expression.name.text) && node.arguments.length === 0) counts.optionalFields++;
    ts.forEachChild(node, visit);
    if (isFunction) {
      const cyclomatic = stack.pop() ?? 1;
      counts.maxCyclomatic = Math.max(counts.maxCyclomatic, cyclomatic);
    }
  };
  visit(sourceFile);
}

async function measure(file: string): Promise<Counts> {
  const text = readFileSync(join(root, file), "utf8");
  const counts = zero();
  counts.lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const sourceFile = parse(file, text);
  const raw = scan(sourceFile);
  counts.sloc = raw.sloc;
  counts.tokens = raw.tokens;
  counts.tsDirectives = raw.directives;
  counts.lintDisables = raw.disables;
  const formatted = await prettier.format(text, { parser: "typescript", printWidth: 100 });
  counts.formattedSloc = scan(parse(file, formatted)).sloc;
  walk(sourceFile, counts);
  return counts;
}

function bundle() {
  const dist = join(root, "dist");
  const out: Record<string, { bytes: number; gzip: number }> = {};
  for (const name of ["app.js", "app.css", "server.js", "host.js"]) {
    const path = join(dist, name);
    if (!existsSync(path)) continue;
    const body = readFileSync(path);
    out[name] = { bytes: body.length, gzip: gzipSync(body, { level: 9 }).length };
  }
  return out;
}

function cssLines() {
  return execFileSync("git", ["ls-files", "*.css"], { cwd: root, encoding: "utf8" })
    .split("\n").filter((file) => file !== "" && !excluded.test(file))
    .reduce((sum, file) => sum + readFileSync(join(root, file), "utf8").split("\n").filter((line) => line.trim() !== "").length, 0);
}

const perFile: Record<string, Counts> = {};
const total = zero();
for (const file of files) {
  const counts = await measure(file);
  perFile[file] = counts;
  for (const key of Object.keys(total) as (keyof Counts)[]) {
    total[key] = key === "maxCyclomatic" ? Math.max(total[key], counts[key]) : total[key] + counts[key];
  }
}
const cyclomaticSum = total.functions + total.decisions;
const report = { root, files: files.length, total, cyclomaticSum, cssLines: cssLines(), bundle: bundle() };

if (args.includes("--json")) {
  console.log(JSON.stringify({ ...report, perFile }, null, 2));
} else {
  console.log(`files ${report.files}`);
  console.log(`lines ${total.lines}  sloc ${total.sloc}  formatted sloc ${total.formattedSloc}  tokens ${total.tokens}  css lines ${report.cssLines}`);
  console.log(`functions ${total.functions}  decision points ${total.decisions}  cyclomatic sum ${cyclomaticSum}  max cyclomatic ${total.maxCyclomatic}`);
  console.log(`any ${total.any}  as-casts ${total.asCasts}  non-null ${total.nonNull}  ts-directives ${total.tsDirectives}  lint-disables ${total.lintDisables}  optional/nullable fields ${total.optionalFields}`);
  for (const [name, size] of Object.entries(report.bundle)) console.log(`bundle ${name} ${size.bytes} B (gzip ${size.gzip} B)`);
}
