import { startDaemon } from "./server.ts";

const d = await startDaemon().catch((e: Error) => {
  console.error(`[rootdeck] failed to start: ${e.message}`);
  process.exit(1);
});

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`[rootdeck] ${sig} received, shutting down`);
    const force = setTimeout(() => process.exit(0), 8000);
    force.unref();
    void d.stop().then(() => process.exit(0));
  });
}
process.on("unhandledRejection", (e) => console.error("[rootdeck] unhandled rejection:", e));
