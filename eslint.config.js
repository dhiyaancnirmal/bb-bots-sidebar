// Strict, type-aware lint for the shipped plugin. Every exception lives in this file: inline
// eslint-disable comments are refused (noInlineConfig), so an agent cannot silence a rule in place.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

const ban = (selector, message) => ({ selector, message });

export default defineConfig(
  { ignores: ["dist/**", "library/**", "spikes/**", "docs/**", "node_modules/**", "scripts/**", "tests/**", "smoke/**", "*.config.ts", "*.config.js"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error" },
    plugins: { sonarjs },
    rules: {
      // Type safety: no casts, no `any`, no silenced compiler.
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-expect-error": true, "ts-ignore": true, "ts-nocheck": true }],
      "no-restricted-syntax": ["error",
        ban("TSEnumDeclaration", "Use a string-literal union or an `as const` object."),
        ban("TSTypePredicate[asserts=false]", "A hand-written `x is T` is an unchecked cast. Parse with zod or narrow on a discriminant."),
        ban("CallExpression[callee.object.name='z'][callee.property.name='any']", "z.any() is `any`; use z.unknown() and parse."),
        ban("ForInStatement", "Use Object.entries()."),
      ],
      // Algebraic modeling: a new variant must be handled everywhere it is matched.
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { allowDefaultCaseForExhaustiveSwitch: false, considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true }],
      "@typescript-eslint/strict-boolean-expressions": ["error", { allowString: false, allowNumber: false, allowNullableObject: true, allowNullableBoolean: false, allowNullableString: false }],
      "@typescript-eslint/no-unnecessary-condition": ["error", { allowConstantLoopConditions: "only-allowed-literals", checkTypePredicates: true }],
      "@typescript-eslint/require-array-sort-compare": ["error", { ignoreStringArrays: true }],
      "@typescript-eslint/prefer-readonly": "error",
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      // Errors keep their cause; no coercion tricks.
      "preserve-caught-error": ["error", { requireCatchParameter: false }],
      "no-implicit-coercion": "error",
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      // One declaration form: `type` also expresses the unions the domain model is built from.
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      eqeqeq: ["error", "always"],
      // Size caps: an agent's sprawl shows up here first.
      complexity: ["warn", { max: 15, variant: "modified" }],
      "sonarjs/cognitive-complexity": ["warn", 20],
      "max-depth": ["warn", 4],
      "max-lines-per-function": ["warn", { max: 120, skipBlankLines: true, skipComments: true }],
    },
  },
);
