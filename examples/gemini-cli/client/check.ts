#!/usr/bin/env bun
// Reference client for the models-metadata contract (C1-C4), no dependencies.
//
// Reads a /models listing, takes the first `describedby` descriptor whose mediaType is
// application/json, decodes its inline `data`, verifies size and sha256 over the exact
// bytes, then reports the facts' limit.context / limit.output. Any failure is a warning
// on stderr and exit 0: without the integration the client behaves exactly as before (C5).
//
// Usage: bun check.ts <listing.json> [model-id]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const warn = (m: string) => console.error(`warning: ${m}`);

const [, , path, wanted] = process.argv;
if (!path) {
  console.error("usage: bun check.ts <listing.json> [model-id]");
  process.exit(2);
}
const listing = JSON.parse(readFileSync(path, "utf8"));
const item = (listing.data ?? []).find((i: any) => !wanted || i.id === wanted);
if (!item) {
  warn("model not in listing");
  process.exit(0);
}
const desc = (item.describedby ?? []).find(
  (d: any) => String(d.mediaType ?? "").split(";")[0] === "application/json",
);
if (!desc) {
  warn("no application/json describedby descriptor; behaving as without the integration");
  process.exit(0);
}
if (!desc.data) {
  warn("descriptor is urls-only; fetch it with a short timeout and verify the same way (C2)");
  process.exit(0);
}
const raw = Buffer.from(desc.data, "base64");
if (raw.length !== desc.size) {
  warn(`size mismatch: descriptor says ${desc.size}, bytes are ${raw.length}`);
  process.exit(0);
}
const digest = "sha256:" + createHash("sha256").update(raw).digest("hex");
if (digest !== desc.digest) {
  warn(`digest mismatch: descriptor says ${desc.digest}, bytes hash to ${digest}`);
  process.exit(0);
}
const facts = JSON.parse(raw.toString("utf8"));
const out: Record<string, unknown> = { model: item.id, layer: facts.layer };
for (const key of ["context", "output"] as const) {
  const value = facts.limit?.[key];
  if (Number.isInteger(value) && value >= 0) out[key] = value;
  else if (value !== undefined) warn(`limit.${key} is not a non-negative integer: ${value} (ignored)`);
}
console.log(JSON.stringify(out));
