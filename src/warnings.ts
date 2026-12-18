import type { Io } from "./types";

/** A tender-side problem code: closed `data` enums only, so no free text reaches the store. */
export type Warning = { data: Record<string, readonly string[]>; title: string; hint: string; trust: "trusted" };

export const WARNINGS = {
  "run_file.invalid": {
    data: { file: ["parked", "type", "phase-times"] },
    title: "A run file tender wrote did not read back",
    hint: "The workspace's `<ID>.parked`, `<ID>.type` or `<ID>.phase-times.json` opened but was oversize, unparseable or the wrong shape, so tender read it as absent.",
    trust: "trusted",
  },
} as const satisfies Record<string, Warning>;

export type WarningCode = keyof typeof WARNINGS;

const object = (v: unknown, what: string) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what} must be a JSON object`);
  return v as Record<string, unknown>;
};

/** A `warning` event's `{code, data}`, checked against the registry, with `data`'s keys sorted; throws on anything else. */
export function checkWarning(v: unknown): { code: WarningCode; data: Record<string, string> } {
  const o = object(v, "data");
  if (Object.keys(o).some((k) => k !== "code" && k !== "data")) throw new Error("data takes only code and data");
  if (typeof o.code !== "string" || !Object.hasOwn(WARNINGS, o.code)) throw new Error(`data.code must be one of ${Object.keys(WARNINGS).join(", ")}`);
  const code = o.code as WarningCode;
  const spec: Warning["data"] = WARNINGS[code].data;
  const given = object(o.data, "data.data");
  if (Object.keys(given).some((k) => !Object.hasOwn(spec, k))) throw new Error(`data.data takes only ${Object.keys(spec).join(", ")} for ${code}`);
  const data = Object.fromEntries(
    Object.keys(spec)
      .sort()
      .map((k) => {
        const value = given[k];
        if (typeof value !== "string" || !spec[k]!.includes(value)) throw new Error(`data.data.${k} must be one of ${spec[k]!.join(", ")}`);
        return [k, value];
      }),
  );
  return { code, data };
}

/** Records a registry-checked `warning` event; never throws, and a failure here only logs, so reporting cannot report itself. */
export function warn(io: Pick<Io, "event" | "log">, code: WarningCode, repo: string, ticket: string, data: Record<string, string>) {
  try {
    const w = checkWarning({ code, data });
    // The hub route keys bound and unbound rows itself; this hour bucket is for the local store and the hub's own process.
    io.event?.("warning", repo, ticket, w, `${code}:${JSON.stringify(w.data)}:h${new Date().toISOString().slice(0, 13)}`);
  } catch (e) {
    io.log(`warning ${code} ${repo}/${ticket} not recorded: ${(e as Error).message}`);
  }
}

/** The `invalid` callback a run-file reader calls when `<ID>.<file>` opened but did not read back. */
export const invalidRunFile = (io: Pick<Io, "event" | "log">, repo: string, ticket: string, file: (typeof WARNINGS)["run_file.invalid"]["data"]["file"][number]) => () => warn(io, "run_file.invalid", repo, ticket, { file });
