import type { HandoffTool } from "../tool";

// $1 is the absolute t3, $2 the thread title, $3 the prompt: nothing is interpolated into the script.
// An error other than "already a project" aborts, as thread start would land in the deepest project holding the clone.
const SCRIPT = [
  'out=$("$1" project add . 2>&1) || case $out in *"active project already exists"*) ;; *) printf "%s\\n" "${out:-t3 project add . failed}" >&2; exit 1;; esac',
  '"$1" thread start --title "$2" . "$3" || exit',
  '"$1" app . || echo "the thread started; open T3 Code by hand" >&2',
].join("\n");

export const t3: HandoffTool = {
  name: "t3",
  summary: "T3 Code: adds the clone as a project and starts a thread with the continue prompt",
  check: (c) => void [c.bin("t3"), c.bin("sh")],
  argv: (c) => [c.bin("sh"), "-c", SCRIPT, "sh", c.bin("t3"), `${c.repo}/${c.id}`, c.prompt],
};
