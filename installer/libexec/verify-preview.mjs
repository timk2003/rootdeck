import { listeningPorts } from "../packages/core/src/previews.ts";

const port = Number(process.argv[2]);
const valid = (await listeningPorts()).some(
  (listener) => listener.port === port && ["127.0.0.1", "0.0.0.0"].includes(listener.address),
);
if (!valid) {
  console.error("The port must have a workstation-owned IPv4 listener.");
  process.exitCode = 1;
}
