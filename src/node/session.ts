import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { MAX_QUESTION_CHARS } from "../session/question";
import { LONE_TASK, MESSAGE_KINDS } from "../protocol";
import type { Io } from "../types";
import { printable } from "../util";
import { asks, call, say, show, sleep, task, thread, TOKEN_EXIT, type Sleep } from "./cli";

const FLAGS = new Set(["--body", "--body-file", "--areas", "--paths", "--reply-to", "--mention"]);
const USAGE = "in this session tender runs only: task show [<task>], task status [<task>] <text>, task new <repo> <title> [--body <text>|--body-file <file>] [--areas a,b] [--paths p,q], msg [<task>] <kind> <body> [--reply-to <id>] [--mention a,b], msg ls [<task>], asks, ask <question>, artifact <kind> <json>|--body-file <file>; -- ends the options";

export function sessionHub(file: string) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`no hub token at ${file} (${(e as NodeJS.ErrnoException).code}); use the .tender/run files`);
  }
  if (!text) throw new Error("no hub token: this claim ended or the hub refused one; use the .tender/run files");
  const s = JSON.parse(text) as { hub: string; task: string; token: string };
  return { node: { hub: s.hub, tokenFile: file, token: s.token, session: true }, task: s.task };
}

export async function sessionCommand(io: Pick<Io, "fetch">, file: string, argv: string[], print: (line: string) => void = console.log, wait: Sleep = sleep) {
  const args: string[] = [];
  const opts: Record<string, string> = {};
  const end = argv.indexOf("--");
  const flagged = end < 0 ? argv : argv.slice(0, end);
  for (let i = 0; i < flagged.length; i++) {
    const a = flagged[i]!;
    if (FLAGS.has(a)) {
      if (i + 1 >= flagged.length) throw new Error(`${a} needs a value`);
      opts[a] = flagged[++i]!;
    } else if (a.startsWith("-") && a !== "-") throw new Error(`unknown option ${a}; put -- before text that starts with a dash\n${USAGE}`);
    else args.push(a);
  }
  if (end >= 0) args.push(...argv.slice(end + 1));
  const [cmd, sub, ...rest] = args;
  const { node, task: own } = sessionHub(file);
  const takes = (...flags: string[]) => Object.keys(opts).every((f) => flags.includes(f));
  if (cmd === "task" && sub === "show" && rest.length <= 1 && takes()) return task(io, node, "show", [rest[0] ?? own], {}, undefined, wait);
  if (cmd === "task" && sub === "status" && (rest.length === 1 ? !LONE_TASK.test(rest[0]!) : rest.length === 2) && rest.at(-1)!.trim() && takes()) return say(io, node, rest.length === 2 ? rest[0]! : own, "status", rest.at(-1)!, {}, wait);
  if (cmd === "task" && sub === "new" && rest.length === 2 && takes("--body", "--body-file", "--areas", "--paths")) return task(io, node, "new", rest, opts, undefined, wait);
  if (cmd === "msg" && sub === "ls" && rest.length <= 1 && takes()) return void (await thread(io, node, rest[0] ?? own, print, wait));
  const said = [sub, ...rest].filter((a) => a !== undefined) as string[];
  if (cmd === "msg" && (said.length === 2 || said.length === 3) && (MESSAGE_KINDS as readonly string[]).includes(said.at(-2)!) && said.at(-1)!.trim() && /^[1-9]\d*$/.test(opts["--reply-to"] ?? "1") && takes("--reply-to", "--mention")) return say(io, node, said.length === 3 ? said[0]! : own, said.at(-2)!, said.at(-1)!, opts, wait);
  if (cmd === "asks" && sub === undefined && takes()) return asks(io, node, undefined, [], wait);
  // The runner asks it on the hub and writes the answer to .tender/run/answer.md, as for the file itself.
  if (cmd === "ask" && sub !== undefined && !rest.length && takes()) {
    const text = sub.trim();
    if (!text) throw new Error("ask needs a question");
    if (text.length > MAX_QUESTION_CHARS) throw new Error(`question is over ${MAX_QUESTION_CHARS} chars (${text.length}); shorten it`);
    const run = join(file.slice(0, -".hubtoken".length), ".tender", "run");
    const tmp = join(run, `.question.md.${randomUUID()}`);
    writeFileSync(tmp, `${sub}\n`, { flag: "wx" });
    return void renameSync(tmp, join(run, "question.md"));
  }
  if (cmd === "artifact" && sub !== undefined && rest.length === (opts["--body-file"] === undefined ? 1 : 0) && takes("--body-file")) {
    const text = opts["--body-file"] === undefined ? rest[0]! : readFileSync(opts["--body-file"], "utf8");
    return show(await call(io, node, "POST", `/v1/tasks/${encodeURIComponent(own)}/artifacts`, { kind: sub, body: JSON.parse(text) }, { retry: true, wait }));
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  try {
    const out = await sessionCommand({ fetch }, process.env.TENDER_SESSION ?? "", process.argv.slice(2));
    if (out) console.log(out);
  } catch (e) {
    console.error(printable((e as Error).message));
    process.exit(TOKEN_EXIT[(e as { code?: string }).code ?? ""] ?? 1);
  }
}
