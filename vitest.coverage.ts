import { defineConfig } from "vitest/config";
import unitConfig from "./vitest.config";

export default defineConfig({
  ...unitConfig,
  test: {
    ...unitConfig.test,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["**/*.d.ts"],
      reporter: ["text-summary", "html", "json-summary"],
      reportsDirectory: "coverage/full-source",
      reportOnFailure: true,
    },
  },
});
