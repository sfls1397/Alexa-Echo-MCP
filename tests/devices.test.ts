import { describe, expect, it } from "vitest";
import { checkAmazonAccepted, parseDeviceStates, toSmartDevices } from "../src/alexa/devices.js";

const item = (name: string, category: string, ifs: string[], extra: Record<string, unknown> = {}) => ({
  friendlyName: name,
  displayCategories: { primary: { value: category } },
  legacyAppliance: {
    applianceId: `APP-${name}`,
    entityId: `ent-${name}`,
    applianceTypes: [category],
    capabilities: ifs.map((interfaceName) => ({ interfaceName })),
    ...extra
  }
});

describe("toSmartDevices", () => {
  it("keeps enabled, controllable, non-speaker devices", () => {
    const out = toSmartDevices([
      item("Lamp", "LIGHT", ["Alexa.PowerController", "Alexa.BrightnessController", "Alexa.EndpointHealth"]),
      item("Plug", "SMARTPLUG", ["Alexa.PowerController"]),
      item("Den Echo", "ALEXA_VOICE_ENABLED", ["Alexa.Speaker"]),
      item("Printer", "PRINTER", ["Alexa.PrinterController"]),
      item("Old", "LIGHT", ["Alexa.PowerController"], { isEnabled: false }),
      item("Away", "LIGHT", ["Alexa.PowerController"], { applianceNetworkState: { reachability: "NOT_REACHABLE" } })
    ]);
    expect(out).toEqual([
      { name: "Away", applianceId: "APP-Away", entityId: "ent-Away", endpointId: "", type: "light", controls: ["power"], sensesTemperature: false, reachable: false },
      { name: "Lamp", applianceId: "APP-Lamp", entityId: "ent-Lamp", endpointId: "", type: "light", controls: ["power", "brightness"], sensesTemperature: false, reachable: true },
      { name: "Plug", applianceId: "APP-Plug", entityId: "ent-Plug", endpointId: "", type: "smart plug", controls: ["power"], sensesTemperature: false, reachable: true }
    ]);
  });
});

describe("parseDeviceStates", () => {
  it("reads power, brightness, connectivity, marks errors offline and gives devices missing from the answer no entry (unknown)", () => {
    const states = parseDeviceStates({
      deviceStates: [
        {
          entity: { entityId: "A" },
          capabilityStates: [
            JSON.stringify({ namespace: "Alexa.PowerController", name: "powerState", value: "ON" }),
            JSON.stringify({ namespace: "Alexa.BrightnessController", name: "brightness", value: 30 }),
            JSON.stringify({ namespace: "Alexa.EndpointHealth", name: "connectivity", value: { value: "OK" } })
          ]
        },
        { entity: { entityId: "B" }, capabilityStates: [JSON.stringify({ namespace: "Alexa.EndpointHealth", name: "connectivity", value: { value: "UNREACHABLE" } })] }
      ],
      errors: [{ entity: { entityId: "C" }, code: "ENDPOINT_UNREACHABLE" }]
    });
    expect(states.get("A")).toEqual({ online: true, power: "on", brightness: 30 });
    expect(states.get("B")).toEqual({ online: false });
    expect(states.get("C")).toEqual({ online: false });
    expect(states.has("D")).toBe(false);
  });
});

describe("an Echo with a thermometer", () => {
  it("is listed as a sensor with nothing to switch, and its reading comes back in Fahrenheit", () => {
    const [sensor] = toSmartDevices([item("Den Echo", "ALEXA_VOICE_ENABLED", ["Alexa.Speaker", "Alexa.PowerController", "Alexa.TemperatureSensor"])]);
    expect(sensor).toMatchObject({ name: "Den Echo", type: "temperature sensor", controls: [], sensesTemperature: true });
    const states = parseDeviceStates({
      deviceStates: [
        { entity: { entityId: "APP-Den Echo" }, capabilityStates: [JSON.stringify({ namespace: "Alexa.TemperatureSensor", name: "temperature", value: { value: 26.1, scale: "CELSIUS" } })] }
      ]
    });
    expect(states.get("APP-Den Echo")).toEqual({ online: true, temperatureF: 79 });
  });
});

describe("checkAmazonAccepted", () => {
  it("passes clean responses and explains errors", () => {
    expect(() => checkAmazonAccepted({ controlResponses: [{}], errors: [] })).not.toThrow();
    expect(() => checkAmazonAccepted({ errors: [{ code: "ENDPOINT_UNREACHABLE" }] })).toThrow(/offline/);
    expect(() => checkAmazonAccepted({ errors: [{ code: "INVALID_VALUE", message: "bad" }] })).toThrow(/INVALID_VALUE: bad/);
  });
});
