import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function assertNoSymlinks(root, label) {
  const visit = (entryPath) => {
    const stat = fs.lstatSync(entryPath);
    if (stat.isSymbolicLink()) throw new Error(`${label}: symlink is not allowed: ${entryPath}`);
    if (!stat.isDirectory()) return;
    for (const child of fs.readdirSync(entryPath)) visit(path.join(entryPath, child));
  };
  for (const entry of ["package.json", "src", "test"]) visit(path.join(root, entry));
}

export function copyFixtureToProbe(worktree, probe) {
  assertNoSymlinks(worktree, "fixture source");
  fs.cpSync(path.join(worktree, "package.json"), path.join(probe, "package.json"));
  fs.cpSync(path.join(worktree, "src"), path.join(probe, "src"), { recursive: true, dereference: false });
  fs.cpSync(path.join(worktree, "test"), path.join(probe, "test"), { recursive: true, dereference: false });
  assertNoSymlinks(probe, "probe fixture");
}

export function withTemporaryProbe(prefix, callback) {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return callback(probe);
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
    if (fs.existsSync(probe)) throw new Error(`probe cleanup failed: ${probe}`);
  }
}
