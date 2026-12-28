// Keep repository hooks, filesystem monitors, and external diff helpers
// disabled during Git inspection and controller publication.
export function gitSafetyArgs(args) {
  const fixed = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
  let command = 0;
  while (args[command] === "-c") command += 2;
  const selected = args[command] === "diff"
    ? [...args.slice(0, command + 1), "--no-ext-diff", "--no-textconv", ...args.slice(command + 1)] : args;
  return [...fixed, ...selected];
}
