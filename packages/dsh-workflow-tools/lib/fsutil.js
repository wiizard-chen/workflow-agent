/** Filesystem utilities for the controlled tools (host-agnostic). */
import * as fs from "node:fs";
import * as crypto from "node:crypto";

export function sha256File(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (_e) {
    return undefined;
  }
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_e) {
    return undefined;
  }
}

/** Safe file-name slug for bug spec files (keeps CJK-safe substrings). */
export function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "untitled";
}
