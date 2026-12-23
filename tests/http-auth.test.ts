import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadOrCreateHttpAuthToken } from "../src/mcp/httpAuth.js";

const keychain = vi.hoisted(() => ({ saved: true }));

vi.mock("node:child_process", async (original) => {
  const actual: Record<string, unknown> = await original();
  const execFileSync = (_file: string, args: string[]) => {
    if (args[0] === "find-generic-password" && !keychain.saved) throw Object.assign(new Error("item not found"), { status: 44 });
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
      if (args[0] === "find-generic-password" && item === null) throw Object.assign(new Error("item not found"), { status: 44 });
      return Buffer.from(`${item}\n`);
    }) as never;
    expect(loadOrCreateHttpAuthToken({ env, execFileSync, randomBytes: (() => Buffer.alloc(32, 0xab)) as never, log: (m) => logs.push(m) })).toEqual({ token, generated });
    expect(commands).toEqual(expected);
    expect(logs.join()).not.toContain(token);
  }
  vi.unstubAllEnvs();
});

it("only a missing Keychain item (exit 44) makes a new token; a locked or failing Keychain is an error in bounded time", () => {
  for (const status of [44, 36, 51, 1, undefined]) {
    const commands: string[] = [];
    let timeout: unknown;
    const exec = ((_file: string, args: string[], options: { timeout?: number }) => {
      commands.push(args[0]);
      if (args[0] !== "find-generic-password") return Buffer.from("");
      timeout = options.timeout;
      throw Object.assign(new Error("security failed FAKE_KEYCHAIN_TOKEN"), { status });
    }) as never;
    let outcome = "";
    try {
      outcome = String(loadOrCreateHttpAuthToken({ env: {}, execFileSync: exec, log: () => {} }).generated);
    } catch (error) {
      outcome = String(error);
    }
    expect(commands).toEqual(status === 44 ? ["find-generic-password", "-i"] : ["find-generic-password"]);
    expect(outcome).toMatch(status === 44 ? /^true$/ : /Keychain read failed/);
    expect(outcome).not.toContain("FAKE");
    expect(timeout).toBeGreaterThan(0);
  }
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
