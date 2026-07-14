import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
  pack: {
    entry: ["src/cli.ts"],
    format: ["esm"],
    platform: "node",
    target: "node24",
    outDir: "dist",
    clean: true,
    dts: false,
    sourcemap: true,
  },
});
