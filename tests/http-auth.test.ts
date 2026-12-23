import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadOrCreateHttpAuthToken } from "../src/mcp/httpAuth.js";

const keychain = vi.hoisted(() => ({ saved: true }));

vi.mock("node:child_process", async (original) => {
  const actual: Record<string, unknown> = await original();
  const execFileSync = (_file: string, args: string[]) => {
    if (args[0] === "find-generic-password" && !keychain.saved) throw new Error("item not found");
    return Buffer.from("FAKE_KEYCHAIN_TOKEN\n");
  };
  return { ...actual, execFileSync };
});

it("takes the server token from the variable without a Keychain read, else from the Keychain, else creates and stores one without logging it", () => {
  vi.stubEnv("ALEXA_ECHO_MCP_TOKEN", "FAKE_PROCESS_TOKEN");
  const saved = "FAKE_KEYCHAIN_TOKEN";
  const read = "find-generic-password -s alexa-echo-mcp-http -a http-auth-token -w";
  const cases: [NodeJS.ProcessEnv, string | null, string, boolean, string[]][] = [
    [{ ALEXA_ECHO_MCP_TOKEN: " FAKE_ENV_TOKEN\n" }, saved, "FAKE_ENV_TOKEN", false, []],
    [{}, saved, saved, false, [read]],
    [{ ALEXA_ECHO_MCP_TOKEN: " \t\n " }, saved, saved, false, [read]],
    [{}, null, "ab".repeat(32), true, [read, "-i"]]
  ];
  for (const [env, item, token, generated, expected] of cases) {
    const commands: string[] = [];
    const logs: string[] = [];
    const execFileSync = ((_file: string, args: string[]) => {
      commands.push(args.join(" "));
      if (args[0] === "find-generic-password" && item === null) throw new Error("item not found");
      return Buffer.from(`${item}\n`);
    }) as never;
    expect(loadOrCreateHttpAuthToken({ env, execFileSync, randomBytes: (() => Buffer.alloc(32, 0xab)) as never, log: (m) => logs.push(m) })).toEqual({ token, generated });
    expect(commands).toEqual(expected);
    expect(logs.join()).not.toContain(token);
  }
  vi.unstubAllEnvs();
});

it("http-token prints the Keychain token, never the variable the running server may be using", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "alexa-echo-mcp-token-"));
  const argv = process.argv;
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubEnv("ALEXA_ECHO_MCP_HOME", home);
  vi.stubEnv("ALEXA_ECHO_MCP_TOKEN", "FAKE_ENV_TOKEN");
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.argv = ["node", "cli", "http-token"];
  try {
    await import("../src/cli.js");
    keychain.saved = false;
    vi.resetModules();
    await import("../src/cli.js");
    expect(output.mock.calls).toEqual([["FAKE_KEYCHAIN_TOKEN"], [expect.stringMatching(/^[0-9a-f]{64}$/)]]);
  } finally {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
