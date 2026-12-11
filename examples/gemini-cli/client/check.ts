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
let listing: unknown;
try {
  listing = JSON.parse(readFileSync(path, "utf8"));
} catch (error) {
  warn(`listing is not readable JSON: ${(error as Error).message}`);
  process.exit(0);
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
if (!isRecord(listing)) {
  warn("listing is not a JSON object; behaving as without the integration");
  process.exit(0);
}
const listingRecord = listing as Record<string, unknown>;
const items = Array.isArray(listingRecord.data) ? listingRecord.data : [];
const item = items.find((i: unknown) => isRecord(i) && (!wanted || i.id === wanted));
if (!item) {
  warn("model not in listing");
  process.exit(0);
}
const descriptors = Array.isArray(item.describedby) ? item.describedby : [];
const desc = descriptors.find(
  (d: unknown) => isRecord(d) && String(d.mediaType ?? "").split(";")[0] === "application/json",
);
if (!desc) {
  warn("no application/json describedby descriptor; behaving as without the integration");
  process.exit(0);
}
if (typeof desc.data !== "string" || !desc.data) {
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
let facts: unknown;
try {
  facts = JSON.parse(raw.toString("utf8"));
} catch (error) {
  warn(`facts bytes are not JSON: ${(error as Error).message}`);
  process.exit(0);
}
if (!isRecord(facts)) {
  warn("facts payload is not a JSON object; behaving as without the integration");
  process.exit(0);
}
const factsRecord = facts as Record<string, unknown>;
const out: Record<string, unknown> = { model: item.id, layer: factsRecord.layer };
const limit = isRecord(factsRecord.limit) ? factsRecord.limit : undefined;
for (const key of ["context", "output"] as const) {
  const value = limit?.[key];
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) out[key] = value;
  else if (value !== undefined) warn(`limit.${key} is not a non-negative integer: ${String(value)} (ignored)`);
}
console.log(JSON.stringify(out));
