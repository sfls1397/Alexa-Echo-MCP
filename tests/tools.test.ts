import { describe, expect, it } from "vitest";
import type { Routine } from "../src/alexa/client.js";
import { ALIASES, fakeAlexa } from "./fake.js";
import {
  callTool,
  toolDefinitions,
  TOOL_CONTROL_DEVICE,
  TOOL_LIST_DEVICES,
  TOOL_LIST_ROUTINES,
  TOOL_RUN_ROUTINE,
  TOOL_SPEAK,
  TOOL_TEXT_COMMAND
} from "../src/mcp/tools.js";

const routine = (name: string, enabled = true): Routine => ({ name, enabled, raw: { name } });

describe("tools", () => {
  it("offers the real Echo names, or only the saved ones when not signed in", async () => {
    const { backend } = fakeAlexa();
    const offered = async () => {
      const speak = (await toolDefinitions({ alexa: backend, aliases: ALIASES })).find((d) => d.name === TOOL_SPEAK);
      return (speak?.inputSchema.properties as Record<string, { enum?: string[] }>).echo.enum;
    };
    expect(await offered()).toEqual(["Echo - Den", "Porch Echo"]);
    backend.echoes = async () => {
      throw new Error("Not signed in");
    };
    expect(await offered()).toEqual(["Echo - Den"]);
  });

  it("speaks on the Echo that an alias or an Alexa name means, in any case", async () => {
    const { backend, calls } = fakeAlexa();
    for (const echo of ["echo - den", "Den Echo", "porch echo"]) {
      const out = JSON.parse(await callTool({ alexa: backend, aliases: ALIASES }, TOOL_SPEAK, { echo, message: " hello   there " }));
      expect(out).toMatchObject({ ok: true, echo });
    }
    expect(calls).toEqual(["speak SERIAL-A hello there", "speak SERIAL-A hello there", "speak SERIAL-B hello there"]);
  });

  it("says nothing for an unknown Echo or an alias that points at nothing, and takes a long message", async () => {
    const { backend, calls } = fakeAlexa();
    const speak = (echo: string, message: string) => callTool({ alexa: backend, aliases: { ...ALIASES, Gone: "Missing Echo" } }, TOOL_SPEAK, { echo, message });
    await expect(speak("Echo - Garage", "hi")).rejects.toThrow(/No Echo named "Echo - Garage".*Echo - Den, Gone, Porch Echo/);
    await expect(speak("Gone", "hi")).rejects.toThrow(/"Missing Echo"/);
    await expect(callTool({ alexa: backend, aliases: ALIASES }, TOOL_TEXT_COMMAND, { echo: "Echo - Garage", command: "play jazz" })).rejects.toThrow(/No Echo named/);
    expect(calls).toEqual([]);
    await speak("Echo - Den", "x".repeat(2000));
    expect(calls).toEqual([`speak SERIAL-A ${"x".repeat(2000)}`]);
  });

  it("runs a routine only by its exact name, never a disabled or ambiguous one", async () => {
    const { backend, calls } = fakeAlexa([routine("Good Night"), routine("Lights Off", false), routine("Dup"), routine("Dup")]);
    const run = (name: string) => callTool({ alexa: backend, aliases: ALIASES }, TOOL_RUN_ROUTINE, { routine: name, echo: "Porch Echo" });
    await expect(run("good night")).rejects.toThrow(/Did you mean "Good Night"/);
    await expect(run("Nope")).rejects.toThrow(/No Alexa routine named exactly "Nope"/);
    await expect(run("Lights Off")).rejects.toThrow(/turned off in the Alexa app/);
    await expect(run("Dup")).rejects.toThrow(/More than one/);
    expect(calls).toEqual([]);
    expect(JSON.parse(await run("Good Night"))).toMatchObject({ ok: true, routine: "Good Night" });
    expect(calls).toEqual(["routine SERIAL-B Good Night"]);
  });

  it("sends a text command without a leading wake word", async () => {
    const { backend, calls } = fakeAlexa();
    for (const command of ["Alexa, turn off the lamp", "echo what time is it", "play alexa radio"]) {
      await callTool({ alexa: backend, aliases: ALIASES }, TOOL_TEXT_COMMAND, { echo: "Echo - Den", command });
    }
    expect(calls).toEqual(["command SERIAL-A turn off the lamp", "command SERIAL-A what time is it", "command SERIAL-A play alexa radio"]);
  });
});

describe("alexa_list_routines", () => {
  const routines = [
    {
      name: "Bedtime",
      enabled: true,
      raw: {
        name: "Bedtime",
        triggers: [{ type: "CustomUtterance", payload: { utterances: ["bedtime", "lights out"] } }],
        sequence: {
          "@type": "Sequence",
          startNode: {
            "@type": "SerialNode",
            nodesToExecute: [
              { "@type": "ParallelNode", nodesToExecute: [
                { type: "Alexa.SmartHome.Batch", operationPayload: { target: "virtual@LIGHT@X", filter: { includeList: ["a", "b"] }, operations: [{ type: "turnOn" }, { type: "setBrightness", brightness: 5 }] } }
              ] },
              { type: "Alexa.SmartHome.Batch", operationPayload: { target: "virtual@LIGHT@X", filter: { includeList: ["ent-1", "ent-2"] }, operations: [{ type: "turnOff" }] } },
              { type: "Alexa.Speak", operationPayload: { textToSpeak: "good night" } },
              { type: "Alexa.LLM.CustomTextCommand", operationPayload: { text: "ask door control to close the shed" } }
            ]
          }
        }
      }
    },
    {
      name: "Away",
      enabled: false,
      raw: {
        name: "Away",
        triggers: [{ type: "Alexa.Trigger.HomeModes.ModeRoutineStateChange", payload: { state: "AWAY" } }, { type: "geoFenceTriggerEvent", payload: {} }],
        sequence: { startNode: { type: "Alexa.SmartHome.Batch", operationPayload: { target: "virtual@LIGHT@X", operations: [{ type: "turnOff" }] } } }
      }
    }
  ];

  it("returns enabled routines in plain words, sorted, and runs nothing", async () => {
    const { backend, calls } = fakeAlexa(routines);
    const out = JSON.parse(await callTool({ alexa: backend, aliases: ALIASES }, TOOL_LIST_ROUTINES, {}));
    expect(calls).toEqual([]);
    expect(out.routines).toEqual([
      {
        name: "Bedtime",
        voicePhrases: ["bedtime", "lights out"],
        otherTriggers: [],
        steps: ["Smart home: lights (2): turn on, brightness 5%", "Smart home: Hall Light, Kettle: turn off", 'Alexa says: "good night"', 'Tells Alexa: "ask door control to close the shed"']
      }
    ]);
  });
});

describe("devices", () => {
  const ctx = (b: ReturnType<typeof fakeAlexa>["backend"]) => ({ alexa: b, aliases: ALIASES });

  it("lists online devices (unknown state kept, unreachable left out) with plain controls", async () => {
    const { backend, calls } = fakeAlexa();
    const out = JSON.parse(await callTool(ctx(backend), TOOL_LIST_DEVICES, {}));
    expect(calls).toEqual([]);
    expect(out.devices).toEqual([
      { name: "Hall Light", type: "light", can: ["turn on/off", "brightness 0-100%"], state: { power: "off", brightness: 40 } },
      { name: "Kettle", type: "smart plug", can: ["turn on/off"], state: { power: "off" } },
      { name: "Fan", type: "smart plug", can: ["turn on/off"], state: "unknown" }
    ]);
  });

  it("asks Amazon about the thermometers alone when only temperature is wanted", async () => {
    const { backend } = fakeAlexa();
    const asked: string[][] = [];
    const sensor = { name: "Den Echo", applianceId: "APP-T", entityId: "ent-T", endpointId: "end-T", type: "temperature sensor", controls: [], sensesTemperature: true, reachable: true };
    const lights = backend.devices;
    backend.devices = async () => [...(await lights()), sensor];
    backend.deviceStates = async (devices) => {
      asked.push(devices.map((d) => d.applianceId));
      return new Map([["APP-T", { online: true, temperatureF: 71.4 }]]);
    };
    const out = JSON.parse(await callTool(ctx(backend), TOOL_LIST_DEVICES, { temperature_only: true }));
    expect(asked).toEqual([["APP-T"]]);
    expect(out.devices).toEqual([{ name: "Den Echo", type: "temperature sensor", can: ["report temperature"], state: { temperatureF: 71.4 } }]);
  });

  it("turns devices on and off and sets brightness, even when a device's state is unknown", async () => {
    const { backend, calls } = fakeAlexa();
    const control = async (args: Record<string, unknown>) => JSON.parse(await callTool(ctx(backend), TOOL_CONTROL_DEVICE, args));
    expect(await control({ device: "kettle", action: "turn_on" })).toMatchObject({ ok: true, device: "Kettle", action: "turn_on" });
    await control({ device: "Fan", action: "turn_off" });
    expect(await control({ device: "Hall Light", action: "set_brightness", brightness: 15 })).toMatchObject({ ok: true, brightness: 15 });
    expect(calls).toEqual(['control APP-2 {"action":"turnOn"}', 'control APP-4 {"action":"turnOff"}', 'control APP-1 {"action":"setBrightness","brightness":15}']);
  });

  it("refuses offline devices, missing controls, bad values and unknown names without sending anything", async () => {
    const { backend, calls } = fakeAlexa();
    await expect(callTool(ctx(backend), TOOL_CONTROL_DEVICE, { device: "Garage Plug", action: "turn_on" })).rejects.toThrow(/"Garage Plug" is offline/);
    await expect(callTool(ctx(backend), TOOL_CONTROL_DEVICE, { device: "Old Lamp", action: "turn_on" })).rejects.toThrow(/"Old Lamp" is offline/);
    await expect(callTool(ctx(backend), TOOL_CONTROL_DEVICE, { device: "Kettle", action: "set_brightness", brightness: 50 })).rejects.toThrow(/no brightness control/);
    await expect(callTool(ctx(backend), TOOL_CONTROL_DEVICE, { device: "Hall Light", action: "set_brightness", brightness: 150 })).rejects.toThrow(/0 to 100/);
    await expect(callTool(ctx(backend), TOOL_CONTROL_DEVICE, { device: "Attic Fan", action: "turn_on" })).rejects.toThrow(/No controllable device named "Attic Fan"/);
    await expect(callTool(ctx(backend), TOOL_CONTROL_DEVICE, { device: "Kettle", action: "explode" })).rejects.toThrow(/action/);
    expect(calls).toEqual([]);
  });
});
