import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export class SafeArtifactError extends Error {
  readonly code = "UNSAFE_ARTIFACT";
  constructor(message: string) { super(message); this.name = "SafeArtifactError"; }
}

export interface StableFileRead { bytes: Buffer; sha256: string; dev: number; ino: number }

export function sha256Bytes(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function assertExactChild(file: string, parent: string, label: string): string {
  const resolved = path.resolve(file);
  if (resolved !== file || path.dirname(resolved) !== path.resolve(parent)) {
    throw new SafeArtifactError(`${label} must be an absolute exact directory child:${file}`);
  }
  return resolved;
}

export function readStableNoFollow(file: string, label: string, expectedParent?: string): StableFileRead {
  const resolved = expectedParent ? assertExactChild(file, expectedParent, label) : path.resolve(file);
  if (resolved !== file) throw new SafeArtifactError(`${label} path must be absolute normalized:${file}`);
  const before = fs.lstatSync(resolved);
  if (!before.isFile() || before.isSymbolicLink() || fs.realpathSync(resolved) !== resolved) {
    throw new SafeArtifactError(`${label} must be a canonical no-follow regular file:${resolved}`);
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new SafeArtifactError(`${label} inode drift before read:${resolved}`);
    }
    const bytes = fs.readFileSync(fd);
    const after = fs.lstatSync(resolved);
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino
      || after.size !== opened.size || fs.realpathSync(resolved) !== resolved) {
      throw new SafeArtifactError(`${label} inode/content drift during read:${resolved}`);
    }
    return { bytes, sha256: sha256Bytes(bytes), dev: opened.dev, ino: opened.ino };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function readJsonStableNoFollow(file: string, label: string, expectedParent?: string): StableFileRead & { value: unknown } {
  const read = readStableNoFollow(file, label, expectedParent);
  try { return { ...read, value: JSON.parse(read.bytes.toString("utf8")) }; }
  catch (error) { throw new SafeArtifactError(`${label} JSON invalid:${(error as Error).message}`); }
}

export function writeExclusiveNoFollow(file: string, bytes: Buffer | string): StableFileRead {
  const handle = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try { fs.writeFileSync(handle, bytes); fs.fsyncSync(handle); }
  finally { fs.closeSync(handle); }
  return readStableNoFollow(file, path.basename(file), path.dirname(file));
}

export function writeExclusiveJsonNoFollow(file: string, value: unknown): StableFileRead {
  return writeExclusiveNoFollow(file, `${JSON.stringify(value, null, 2)}\n`);
}
