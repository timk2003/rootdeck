// Entry point. `hook` and `statusline` are invoked by the coding agents many
// times per session, so they avoid loading the command framework and core.
const [cmd, ...rest] = process.argv.slice(2);

let code: number;
if (cmd === "hook") {
  const { runHook } = await import("./fast.ts");
  code = await runHook(rest[0] ?? "", rest[1]);
} else if (cmd === "statusline") {
  const { runStatusline } = await import("./fast.ts");
  code = runStatusline();
} else {
  const { runCli } = await import("./commands.ts");
  code = await runCli(process.argv.slice(2));
}
process.exitCode = code;
