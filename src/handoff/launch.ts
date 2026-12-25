const word = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

export const shellLine = (cwd: string, argv: string[]) => `cd ${word(cwd)} && ${argv.map(word).join(" ")}`;

export async function launchTool(tool: string, wt: string, argv: string[], { exec, env }: { exec: boolean; env: Record<string, string | undefined> }) {
  console.error(`the clone was written inside the sandbox; ${tool} opens it with your own login, settings and permissions`);
  if (!exec) return console.log(shellLine(wt, argv));
  return Bun.spawn(argv, { cwd: wt, env, stdio: ["inherit", "inherit", "inherit"] }).exited;
}
