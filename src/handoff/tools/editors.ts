import type { HandoffContext, HandoffTool } from "../tool";

const firstBin = (c: HandoffContext, bins: string[]) => {
  for (const name of bins) {
    try {
      return c.bin(name);
    } catch {}
  }
  throw new Error(`${bins.join(" or ")} is not on PATH`);
};

const openFolder = (name: string, bins: string[]): HandoffTool => ({
  name,
  check: (c) => void firstBin(c, bins),
  argv: (c) => [firstBin(c, bins), "."],
});

export const vscode = openFolder("vscode", ["code"]);
export const zed = openFolder("zed", ["zeditor", "zed"]);

export const editor: HandoffTool = {
  name: "editor",
  check: (c) => {
    if (!c.editor?.trim()) throw new Error("set $VISUAL or $EDITOR");
    c.bin("sh");
  },
  // Through sh, as git runs it: the value may quote a path with spaces or carry flags.
  argv: (c) => [c.bin("sh"), "-c", `${c.editor} "$@"`, "sh", "."],
};
