import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const LABEL = "com.alexa-echo-mcp.server";
const PROBE_LABEL = "com.alexa-echo-mcp.install-test";

it.skipIf(process.platform !== "darwin")("a reinstall keeps the wrapper around node, installs an unthrottled Standard job and leaves a command it did not write alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alexa-echo-mcp-install-"));
  const at = (name: string) => path.join(dir, name);
  const source = (name: string) => fs.readFileSync(path.resolve(import.meta.dirname, "..", "examples", name), "utf8");
  const plist = at(`home/Library/LaunchAgents/${PROBE_LABEL}.plist`);
  const files = {
    "repo/examples/install-launchagent.sh": source("install-launchagent.sh").replace(LABEL, PROBE_LABEL),
    [`repo/examples/${PROBE_LABEL}.plist`]: source(`${LABEL}.plist`),
    "repo/dist/cli.js": "",
    "stub/node": "#!/bin/sh\n",
    "stub/launchctl": "#!/bin/sh\necho \"$1\" >> \"$HOME/launchctl.log\"\n[ \"$1\" != print ]\n",
  };
  const env = { HOME: at("home"), PATH: `${at("stub")}:/usr/bin:/bin` };
  const install = () => spawnSync("sh", [at("repo/examples/install-launchagent.sh"), at("stub/node")], { env, encoding: "utf8" });
  const command = (...words: string[]) => {
    fs.writeFileSync(plist, "<plist version=\"1.0\"><dict/></plist>");
    execFileSync("plutil", ["-insert", "ProgramArguments", "-json", JSON.stringify(words), plist]);
  };
  const installed = () => JSON.parse(execFileSync("plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plist], { encoding: "utf8" })) as string[];
  try {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(at(name)), { recursive: true });
      fs.writeFileSync(at(name), text, { mode: 0o755 });
    }
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    const wrapper = ["/bin/bash", "/opt/secrets-run", "alexa-echo", "--"];
    command(...wrapper, "/old/node", "--no-deprecation", "/old/bin/alexa-echo-mcp.js", "serve");
    expect([install().status, install().status]).toEqual([0, 0]);
    const script = expect.stringMatching(/\/repo\/bin\/alexa-echo-mcp\.js$/) as unknown;
    expect(installed()).toEqual([...wrapper, at("stub/node"), "--no-deprecation", script, "serve"]);
    expect(execFileSync("plutil", ["-extract", "ProcessType", "raw", "-o", "-", plist], { encoding: "utf8" }).trim()).toBe("Standard");

    fs.rmSync(at("home/launchctl.log"));
    for (const unknown of [
      ["/bin/sh", "-c", "exec node --no-deprecation /old/bin/alexa-echo-mcp.js serve"],
      ["/old/node", "--max-old-space-size=256", "--no-deprecation", "/old/bin/alexa-echo-mcp.js", "serve"],
    ]) {
      command(...unknown);
      const before = fs.readFileSync(plist, "utf8");
      expect(install().status).toBe(1);
      expect(fs.readFileSync(plist, "utf8")).toBe(before);
    }
    expect(fs.existsSync(at("home/launchctl.log"))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
