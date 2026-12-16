const word = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** `argv` run from `cwd` as one line that is safe to paste into a POSIX shell. */
export const shellLine = (cwd: string, argv: string[]) => `cd ${word(cwd)} && ${argv.map(word).join(" ")}`;

/** Prints the clone for `[]`, else warns on stderr and prints the line to run, or with `exec` runs it in the clone under `env` and returns its exit code. */
export async function launchTool(tool: string, wt: string, argv: string[], { exec, env }: { exec: boolean; env: Record<string, string | undefined> }) {
  if (!argv.length) return console.log(wt);
  console.error(`the clone was written inside the sandbox; ${tool} opens it with your own login, settings and permissions`);
  if (!exec) return console.log(shellLine(wt, argv));
  return Bun.spawn(argv, { cwd: wt, env, stdio: ["inherit", "inherit", "inherit"] }).exited;
}
