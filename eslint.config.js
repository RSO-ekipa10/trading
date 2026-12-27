import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Layering (ADR-001): dependencies point inward. The domain imports no outer layer and no framework; use cases import
// the domain and their own ports.

const DRIVERS = ["fastify", "pg", "jose", "cockatiel", "uuid", "pino"];

// Relative spellings of each outer layer (`../x`, `../../x`, or anything under a folder named x).
const layerPaths = (...layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);
const entryPoints = ["**/config.js", "**/main.js"];

const forbidImports = (files, restrictions) => ({
  files,
  rules: { "no-restricted-imports": ["error", restrictions] },
});

const bannedNames = (names, message) => names.map((name) => ({ name, message }));

export default defineConfig(
  { ignores: ["dist/", "coverage/", "reports/", "node_modules/", "helm/"] },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  forbidImports(["src/domain/**/*.ts"], {
    paths: bannedNames(DRIVERS, "The domain is pure: no framework or driver."),
    patterns: [
      { group: [...layerPaths("usecases", "adapters", "web"), ...entryPoints], message: "The domain imports no outer layer." },
      { group: ["@nats-io/*", "@opentelemetry/*", "pg/*"], message: "The domain is pure: no framework or driver." },
    ],
  }),
  forbidImports(["src/usecases/**/*.ts"], {
    // Identifiers come from uuid, so use cases may import it.
    paths: bannedNames(
      DRIVERS.filter((name) => name !== "uuid"),
      "Use cases depend on ports, not on frameworks.",
    ),
    patterns: [
      { group: [...layerPaths("adapters", "web"), ...entryPoints], message: "Use cases import the domain and their ports only." },
      { group: ["@opentelemetry/*"], message: "Use cases depend on ports, not on frameworks." },
    ],
  }),
  forbidImports(["src/adapters/**/*.ts"], {
    patterns: [{ group: [...layerPaths("web"), "**/main.js"], message: "Adapters do not import the web layer." }],
  }),
  {
    files: ["tests/**/*.ts"],
    rules: Object.fromEntries(
      // Parsed JSON bodies in tests are untyped on purpose.
      ["no-unsafe-assignment", "no-unsafe-member-access", "no-unsafe-argument", "no-unsafe-call", "no-unsafe-return", "no-explicit-any"].map((rule) => [
        `@typescript-eslint/${rule}`,
        "off",
      ]),
    ),
  },
);
