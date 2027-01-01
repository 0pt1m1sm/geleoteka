import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Module boundaries. NOTE: eslint flat-config does NOT merge no-restricted-imports
  // across config objects — for a given file the LAST matching object wins. So each
  // block below restates the FULL pattern set that applies to its file scope.
  //
  // Base (all files): lib/crm/internal is private — import from /public instead.
  {
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/lib/crm/internal/*", "**/lib/crm/internal/*"],
              message: "Import from @/lib/crm/public instead — lib/crm/internal is private.",
            },
          ],
        },
      ],
    },
  },
  // CRM module's own files may use lib/crm/internal.
  {
    files: ["lib/crm/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": "off" },
  },
  // Programmatic navigation must go through useProgressRouter() so the global
  // NavigationProgress bar fires. Ban raw router.push/replace everywhere; the
  // provider (which owns the real router) is exempted below. router.refresh/
  // back/forward/prefetch are unaffected.
  {
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='router'][callee.property.name=/^(push|replace)$/]",
          message:
            "Use useProgressRouter() from @/components/shared/NavigationProgressProvider instead of router.push/replace, so the global NavigationProgress bar fires. (router.refresh/back/forward are fine.)",
        },
      ],
    },
  },
  // The provider owns the real router and is the one place raw push/replace
  // is allowed.
  {
    files: ["components/shared/NavigationProgressProvider.tsx"],
    rules: {
      "no-restricted-syntax": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Отдельный деплой со своим рантаймом: tools/tg-relay/server.js — ДОСЛОВНАЯ
    // копия того, что работает на Railway (CommonJS, zero-deps). Правила
    // приложения к нему неприменимы, а расхождение с продом опаснее любого
    // стилевого замечания — см. tools/tg-relay/README.md.
    "tools/tg-relay/**",
  ]),
]);

export default eslintConfig;
