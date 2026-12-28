import fs from "node:fs";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AlexaService, NOT_SIGNED_IN, newAlexaRemote, toEchoDevices, splitSpeech } from "../src/alexa/client.js";
import type { SmartDevice } from "../src/alexa/devices.js";
import { isRegistrationData, type SessionStore } from "../src/alexa/session.js";
import { resolveConfig } from "../src/config.js";
import { callTool, TOOL_LIST_DEVICES } from "../src/mcp/tools.js";

const config = resolveConfig(path.join(os.tmpdir(), "alexa-echo-mcp-no-such-config.json"));

function memoryStore(initial: Record<string, unknown> | null): SessionStore & { saved: unknown[] } {
  let value = initial;
  const saved: unknown[] = [];
  return {
    saved,
    load: () => (value && isRegistrationData(value) ? value : null),
    save: (d) => {
      value = d;
      saved.push(d);
    },
    clear: () => {
      value = null;
      return true;
    }
  };
}

const SESSION = { localCookie: "csrf=x", refreshToken: "r", macDms: { a: 1 } };

const plug = (applianceId: string): SmartDevice => ({ name: applianceId, applianceId, entityId: "", endpointId: "", type: "smart plug", controls: ["power"], sensesTemperature: false, reachable: true });

describe("toEchoDevices", () => {
  it("keeps Echo speakers and Shows, drops apps, groups and sub-devices", () => {
    const devices = toEchoDevices({
      a: { serialNumber: "a", accountName: "B Echo", deviceFamily: "ECHO", online: true },
      b: { serialNumber: "b", accountName: "A Show", deviceFamily: "KNIGHT", online: false },
      c: { serialNumber: "c", accountName: "Phone app", deviceFamily: "VOX" },
      d: { serialNumber: "d", accountName: "Everywhere", deviceFamily: "WHA" },
      e: { serialNumber: "e", accountName: "Child", deviceFamily: "ECHO", parentDeviceSerialNumber: "a" }
    });
    expect(devices.map((d) => d.name)).toEqual(["A Show", "B Echo"]);
    expect(devices[0]).toMatchObject({ serial: "b", online: false });
  });
});

describe("AlexaService", () => {
  it("says how to sign in when there is no session, without touching Amazon", async () => {
    let created = 0;
    const svc = new AlexaService(config, memoryStore(null), () => {
      created++;
      throw new Error("should not be created");
    });
    await expect(svc.echoes()).rejects.toThrow(NOT_SIGNED_IN);
    expect(created).toBe(0);
  });

  it("never opens the sign-in proxy from the server, never sets alexa-remote2's logger (it prints cookies and tokens), and saves refreshed sessions", async () => {
    const store = memoryStore(SESSION);
    let generateResult: unknown;
    const fake = {
      cookieData: { ...SESSION, refreshToken: "r2" } as unknown,
      serialNumbers: { s: { serialNumber: "s", accountName: "Den Echo", deviceFamily: "ECHO", online: true } },
      listeners: [] as (() => void)[],
      on(_e: string, l: () => void) {
        this.listeners.push(l);
      },
      generateCookie: (_e: unknown, _p: unknown, cb: (err: Error | null) => void) => cb(null),
      init(options: Record<string, unknown>, cb: (err?: Error) => void) {
        expect(options.cookie).toEqual(SESSION);
        expect(options.useWsMqtt).toBe(false);
        expect(options.logger).toBeUndefined();
        this.generateCookie(undefined, undefined, (err) => {
          generateResult = err;
        });
        this.listeners.forEach((l) => l());
        cb();
      },
      createSequenceNode: () => null,
      sendSequenceCommand: () => undefined,
      getAutomationRoutines: () => undefined,
      stop: () => undefined
    };
    const svc = new AlexaService(config, store, () => fake, () => {});
    const echoes = await svc.echoes();
    expect(echoes.map((e) => e.name)).toEqual(["Den Echo"]);
    expect(String(generateResult)).toContain("Not signed in");
    expect(store.saved.length).toBeGreaterThan(0);
    expect((store.saved.at(-1) as { refreshToken: string }).refreshToken).toBe("r2");
  });

  it("ignores init callbacks after the first, which alexa-remote2 repeats after every scheduled cookie refresh", async () => {
    let stopped = 0;
    const fake = {
      cookieData: SESSION as unknown,
      serialNumbers: { s: { serialNumber: "s", accountName: "Den Echo", deviceFamily: "ECHO", online: true } },
      on: () => undefined,
      generateCookie: () => undefined,
      init: (_o: unknown, cb: (err?: Error) => void) => {
        cb();
        cb(new Error("refresh failed"));
      },
      createSequenceNode: () => null,
      sendSequenceCommand: () => undefined,
      getAutomationRoutines: () => undefined,
      stop: () => {
        stopped++;
      }
    };
    const svc = new AlexaService(config, memoryStore(SESSION), () => fake as never, () => {});
    expect((await svc.echoes()).map((e) => e.name)).toEqual(["Den Echo"]);
    expect(stopped).toBe(0);
  });

  it("answers with the other devices' states when one device's state read never comes back, since a just-changed device can stall Amazon's answer for a minute", async () => {
    vi.useFakeTimers();
    try {
      const fake = {
        cookieData: SESSION as unknown,
        serialNumbers: {},
        on: () => undefined,
        generateCookie: () => undefined,
        init: (_o: unknown, cb: (err?: Error) => void) => cb(),
        createSequenceNode: () => null,
        sendSequenceCommand: () => undefined,
        getAutomationRoutines: () => undefined,
        stop: () => undefined,
        httpsGet: (_path: string, cb: (err: Error | null, res?: unknown) => void, flags: { data: string }) => {
          const ids = (JSON.parse(flags.data) as { stateRequests: { entityId: string }[] }).stateRequests.map((r) => r.entityId);
          if (ids[0] === "stalled") return;
          if (ids[0] === "refused") return cb(null, { message: "Too many requests" });
          if (ids[0] === "failed") return cb(new Error("private upstream detail"));
          if (ids[0] === "empty") return cb(null, {});
          cb(null, { deviceStates: [{ entity: { entityId: ids[0] }, capabilityStates: [JSON.stringify({ namespace: "Alexa.PowerController", name: "powerState", value: "ON" })] }] });
        }
      };
      const log = vi.fn();
      const svc = new AlexaService(config, memoryStore(SESSION), () => fake as never, log);
      const read = vi.fn();
      void svc.deviceStates(["fast", "stalled", "refused", "failed", "empty"].map(plug)).then(read);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(read).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledWith(new Map([["fast", { online: true, power: "on" }]]));
      expect(log.mock.calls.map(([message]) => message)).toEqual([
        "Connected to Alexa (0 Echo devices).",
        "Alexa smart-home state reads incomplete: 1 timed out, 1 refused by Amazon, 1 failed, 1 returned no state. Amazon said: Too many requests"
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks Amazon once for a state it refuses, because alexa-remote2 would otherwise ask again after the answer is no longer wanted", async () => {
    vi.useFakeTimers();
    const https = createRequire(import.meta.url)("node:https") as { request: (...args: unknown[]) => unknown };
    let requests = 0;
    const spy = vi.spyOn(https, "request").mockImplementation((...args: unknown[]) => {
      requests++;
      const respond = args[1] as (res: EventEmitter & { statusCode: number; headers: object }) => void;
      return Object.assign(new EventEmitter(), {
        write: () => undefined,
        end: () => {
          const res = Object.assign(new EventEmitter(), { statusCode: 429, headers: {} });
          respond(res);
          res.emit("data", Buffer.from(JSON.stringify({ message: "Too many requests" })));
          res.emit("end");
        }
      });
    });
    try {
      const remote = newAlexaRemote() as unknown as Record<string, unknown>;
      remote.init = (options: unknown, cb: (err?: Error) => void) => {
        Object.assign(remote, { _options: options, cookie: "c", csrf: "x", baseUrl: "alexa.invalid", lastAuthCheck: Date.now() });
        cb();
      };
      const svc = new AlexaService(config, memoryStore(SESSION), () => remote as never, () => {});
      const states = await svc.deviceStates(["one", "two"].map(plug));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(states.size).toBe(0);
      expect(requests).toBe(2);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reads power, brightness and temperature together while a legacy state read is refused", async () => {
    const requests: unknown[] = [];
    const fake = {
      cookieData: SESSION as unknown,
      serialNumbers: {},
      on: () => undefined,
      generateCookie: () => undefined,
      init: (_o: unknown, cb: (err?: Error) => void) => cb(),
      stop: () => undefined,
      getSmarthomeDevicesV2: (cb: (err: null, res: unknown) => void) =>
        cb(null, [
          { id: "end-echo", friendlyName: "Den Echo", displayCategories: { primary: { value: "ALEXA_VOICE_ENABLED" } }, legacyAppliance: { applianceId: "APP-ECHO", capabilities: [{ interfaceName: "Alexa.TemperatureSensor" }] } },
          { id: "end-lamp", friendlyName: "Lamp", legacyAppliance: { applianceId: "APP-LAMP", capabilities: [{ interfaceName: "Alexa.PowerController" }, { interfaceName: "Alexa.BrightnessController" }] } },
          { id: "end-plug", friendlyName: "Outlet", legacyAppliance: { applianceId: "APP-PLUG", capabilities: [{ interfaceName: "Alexa.PowerController" }] } },
          { id: "end-offline", friendlyName: "Offline", legacyAppliance: { applianceId: "APP-OFFLINE", capabilities: [{ interfaceName: "Alexa.PowerController" }] } },
          { id: "end-bad", friendlyName: "Unknown", legacyAppliance: { applianceId: "APP-BAD", capabilities: [{ interfaceName: "Alexa.PowerController" }] } },
          { friendlyName: "Legacy", legacyAppliance: { applianceId: "APP-LEGACY", capabilities: [{ interfaceName: "Alexa.PowerController" }] } }
        ]),
      httpsGet: (path: string, cb: (err: null, res: unknown) => void, flags: { data: string }) => {
        requests.push(JSON.parse(flags.data));
        if (path === "/api/phoenix/state") return cb(null, { message: "Too many requests for someone@example.com on G000AA0000000000" });
        cb(null, {
          data: {
            listEndpoints: {
              endpoints: [
                {
                  endpointId: "end-echo",
                  features: [
                    { name: "temperatureSensor", properties: [{ name: "temperature", value: { value: 25, scale: "CELSIUS" } }] },
                    { name: "connectivity", properties: [{ name: "reachability", reachabilityStatusValue: "OK" }] }
                  ]
                },
                {
                  endpointId: "end-lamp",
                  features: [
                    { name: "power", properties: [{ name: "powerState", powerStateValue: "OFF" }] },
                    { name: "brightness", properties: [{ name: "brightness", brightnessStateValue: 0 }] }
                  ]
                },
                { endpointId: "end-plug", features: [{ name: "power", properties: [{ name: "powerState", powerStateValue: "ON" }] }] },
                { endpointId: "end-offline", features: [{ name: "connectivity", properties: [{ name: "reachability", reachabilityStatusValue: "UNREACHABLE" }] }] },
                { endpointId: "end-bad", features: [{ name: "power", properties: [{ name: "powerState", powerStateValue: "INVALID" }] }] }
              ]
            }
          }
        });
      }
    };
    const log = vi.fn();
    const alexa = new AlexaService(config, memoryStore(SESSION), () => fake as never, log);
    const listed = JSON.parse(await callTool({ alexa, aliases: {} }, TOOL_LIST_DEVICES, {})) as { devices: { name: string; state: unknown }[] };
    expect(listed.devices.map((d) => [d.name, d.state])).toEqual([
      ["Den Echo", { temperatureF: 77 }], ["Lamp", { power: "off", brightness: 0 }], ["Legacy", "unknown"],
      ["Outlet", { power: "on" }], ["Unknown", "unknown"]
    ]);
    expect(requests).toEqual([
      { stateRequests: [{ entityId: "APP-LEGACY", entityType: "APPLIANCE" }] },
      expect.objectContaining({
        variables: { endpointIds: ["end-echo", "end-lamp", "end-offline", "end-plug", "end-bad"] },
        query: expect.stringMatching(/powerStateValue[\s\S]*brightnessStateValue/)
      })
    ]);
    expect(log).toHaveBeenLastCalledWith("Alexa smart-home state reads incomplete: 0 timed out, 1 refused by Amazon, 0 failed, 1 returned no state. Amazon said: Too many requests for [removed].[removed] on [removed]");
  });

  it("reports a refusal Amazon sends as a normal answer, so a command that did nothing is not reported as done", async () => {
    let answer: unknown = { success: true };
    const fake = {
      cookieData: SESSION as unknown,
      serialNumbers: {},
      on: () => undefined,
      generateCookie: () => undefined,
      init: (_o: unknown, cb: (err?: Error) => void) => cb(),
      createSequenceNode: () => ({ operationPayload: {} }),
      sendSequenceCommand: (_serial: string, _sequence: unknown, cb: (err: null, res: unknown) => void) => cb(null, answer),
      executeSmarthomeDeviceAction: (_ids: string[], _parameters: unknown, _kind: string, cb: (err: null, res: unknown) => void) => cb(null, answer),
      getAutomationRoutines: () => undefined,
      stop: () => undefined
    };
    const svc = new AlexaService(config, memoryStore(SESSION), () => fake as never, () => {});
    await expect(svc.speak("s", "Dinner is ready")).resolves.toBeUndefined();
    answer = { message: "Too many requests" };
    await expect(svc.speak("s", "Dinner is ready")).rejects.toThrow("Amazon refused the request: Too many requests");
    await expect(svc.textCommand("s", "play jazz")).rejects.toThrow(/refused/);
    await expect(svc.runRoutine("s", { name: "Bed", enabled: true, raw: {} })).rejects.toThrow(/refused/);
    await expect(svc.controlDevice("APP-1", { action: "turnOn" })).rejects.toThrow(/refused/);
  });

  it("puts the configured locale on speech and routines, which alexa-remote2 would otherwise send as de-DE, and leaves a routine's own locale alone", async () => {
    const sent: unknown[] = [];
    const fake = {
      cookieData: SESSION as unknown,
      serialNumbers: {},
      on: () => undefined,
      generateCookie: () => undefined,
      init: (_o: unknown, cb: (err?: Error) => void) => cb(),
      createSequenceNode: (command: string, value: string) => ({
        type: command,
        operationPayload: { locale: "ALEXA_CURRENT_LOCALE", textToSpeak: value }
      }),
      sendSequenceCommand: (_s: string, seq: Record<string, unknown>, cb: (err: null) => void) => {
        sent.push(seq);
        cb(null);
      },
      getAutomationRoutines: () => undefined,
      stop: () => undefined
    };
    const svc = new AlexaService(config, memoryStore(SESSION), () => fake, () => {});
    await svc.speak("s", "hi");
    await svc.runRoutine("s", { name: "r", enabled: true, raw: { a: { locale: "ALEXA_CURRENT_LOCALE" }, b: { locale: "fr-FR" } } });
    expect(sent[0]).toMatchObject({ startNode: { operationPayload: { locale: "en-US", textToSpeak: "hi" } } });
    expect(sent[1]).toEqual({ a: { locale: "en-US" }, b: { locale: "fr-FR" } });
  });

  it("speaks a message longer than one Alexa request as ordered parts in one sequence, never refusing it", async () => {
    const sent: { startNode: { "@type"?: string; nodesToExecute?: { operationPayload: { textToSpeak: string; locale: string } }[] } }[] = [];
    const fake = {
      cookieData: SESSION as unknown,
      serialNumbers: {},
      on: () => undefined,
      generateCookie: () => undefined,
      init: (_o: unknown, cb: (err?: Error) => void) => cb(),
      createSequenceNode: (command: string, value: string) => {
        if (value.length > 250) throw new Error("text too long, limit are 250 characters");
        return { type: command, operationPayload: { locale: "ALEXA_CURRENT_LOCALE", textToSpeak: value } };
      },
      sendSequenceCommand: (_s: string, seq: (typeof sent)[number], cb: (err: null) => void) => {
        sent.push(seq);
        cb(null);
      },
      getAutomationRoutines: () => undefined,
      stop: () => undefined
    };
    const svc = new AlexaService(config, memoryStore(SESSION), () => fake as never, () => {});
    const message = `${Array.from({ length: 30 }, (_, n) => `Sentence ${n + 1} keeps going.`).join(" ")} ${"x".repeat(600)}`;
    await svc.speak("s", message);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.startNode["@type"]).toBe("com.amazon.alexa.behaviors.model.SerialNode");
    const parts = sent[0]?.startNode.nodesToExecute?.map((node) => node.operationPayload) ?? [];
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.every((part) => part.textToSpeak.length <= 250 && part.locale === "en-US")).toBe(true);
    expect(parts.map((part) => part.textToSpeak).join("").replace(/ /g, "")).toBe(message.replace(/ /g, ""));
    expect(parts[0]?.textToSpeak.endsWith("keeps going.")).toBe(true);
  });

  it("never cuts a character in half in a long run with no spaces", () => {
    const message = `x${"\u{1F600}".repeat(400)}`;
    const parts = splitSpeech(message);
    expect(parts.join("")).toBe(message);
    expect(parts.every((part) => part.length <= 250 && Buffer.from(part, "utf8").toString() === part)).toBe(true);
  });
});

describe("config", () => {
  it("reads the saved settings and refuses a broken file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aem-"));
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({ serverPort: 9000, echoes: { " My Echo ": " Den Echo " } }));
    expect(resolveConfig(file)).toMatchObject({ serverPort: 9000, echoes: { "My Echo": "Den Echo" } });
    fs.writeFileSync(file, JSON.stringify({ echoes: { x: 5 } }));
    expect(() => resolveConfig(file)).toThrow(/echoes/);
    fs.writeFileSync(file, "{");
    expect(() => resolveConfig(file)).toThrow(/not valid JSON/);
  });
});
