import type { HandoffTool } from "../tool";

export const editor: HandoffTool = {
  name: "editor",
  summary: "$VISUAL or $EDITOR on the clone",
  check: (c) => {
    if (!c.editor?.trim()) throw new Error("set $VISUAL or $EDITOR");
  },
  // Through sh, as git runs it: the value may quote a path with spaces or carry flags.
  argv: (c) => ["sh", "-c", `${c.editor} "$@"`, "sh", "."],
};
