import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("the commit hook runs the staged lint and refuses the commit when it fails", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alexa-echo-mcp-hook-"));
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const files = {
    ".local/bin/gitleaks": "#!/bin/sh\n",
    ".security/metadata.py": "",
    ".security/scan.py": "",
    ".security/lint.py": "import sys\nprint('lint', *sys.argv[1:])\nsys.exit(1)\n",
  };
  try {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
    }
    spawnSync("git", ["init", "-q"], { cwd: dir, env });
    spawnSync("git", ["add", ".security"], { cwd: dir, env });
    const hook = path.resolve(import.meta.dirname, "..", ".githooks/pre-commit");
    const run = spawnSync("sh", [hook], { cwd: dir, encoding: "utf8", env: { ...env, HOME: dir } });
    expect([run.status, run.stdout]).toEqual([1, "lint staged\n"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
