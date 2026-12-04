import { defineConfig, devices } from "@playwright/test";

const baseURL = "http://127.0.0.1:17600";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], channel: "chromium" } },
    { name: "iphone", use: { ...devices["iPhone 15"], defaultBrowserType: "webkit" } },
  ],
  webServer: {
    command: "node tests/e2e/server.mjs",
    url: `${baseURL}/api/v1/health`,
    timeout: 30_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
