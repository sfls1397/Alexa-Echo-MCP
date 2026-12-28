export type DeviceControl = "power" | "brightness";

export interface SmartDevice {
  name: string;
  applianceId: string;
  entityId: string;
  endpointId: string;
  type: string;
  controls: DeviceControl[];
  sensesTemperature: boolean;
  reachable: boolean;
}

export interface DeviceState {
  online: boolean;
  power?: "on" | "off";
  brightness?: number;
  temperatureF?: number;
}

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const INTERFACE_CONTROLS: Record<string, DeviceControl> = {
  "Alexa.PowerController": "power",
  "Alexa.BrightnessController": "brightness"
};

export function toSmartDevices(items: unknown[]): SmartDevice[] {
  const out: SmartDevice[] = [];
  for (const raw of items || []) {
    const item = obj(raw);
    const la = obj(item.legacyAppliance);
    const category = String(obj(obj(item.displayCategories).primary).value ?? "");
    if (la.isEnabled === false) continue;
    const name = typeof item.friendlyName === "string" ? item.friendlyName.trim() : "";
    const applianceId = typeof la.applianceId === "string" ? la.applianceId : "";
    const entityId = typeof la.entityId === "string" ? la.entityId : "";
    const endpointId = String(item.endpointId ?? item.id ?? "");
    if (!name || !applianceId) continue;
    const interfaces = (Array.isArray(la.capabilities) ? la.capabilities : []).map((c) => String(obj(c).interfaceName ?? ""));
    const sensesTemperature = interfaces.includes("Alexa.TemperatureSensor");
    const isSpeaker = category === "ALEXA_VOICE_ENABLED";
    const controls = new Set<DeviceControl>();
    for (const name of isSpeaker ? [] : interfaces) {
      const control = INTERFACE_CONTROLS[name];
      if (control) controls.add(control);
    }
    if (!controls.size && !sensesTemperature) continue;
    const types = Array.isArray(la.applianceTypes) ? la.applianceTypes : [];
    const type = String(isSpeaker ? "temperature sensor" : (types[0] ?? category ?? "device"))
      .toLowerCase()
      .replace(/_/g, " ")
      .replace(/^smartplug$/, "smart plug");
    const reachable = String(obj(la.applianceNetworkState).reachability ?? "REACHABLE") === "REACHABLE";
    out.push({ name, applianceId, entityId, endpointId, type, controls: (["power", "brightness"] as DeviceControl[]).filter((c) => controls.has(c)), sensesTemperature, reachable });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function toFahrenheit(value: number, scale: string): number | undefined {
  const fahrenheit = scale === "CELSIUS" ? (value * 9) / 5 + 32 : scale === "FAHRENHEIT" ? value : undefined;
  return fahrenheit === undefined ? undefined : Math.round(fahrenheit * 10) / 10;
}

export function parseDeviceStates(response: unknown): Map<string, DeviceState> {
  const states = new Map<string, DeviceState>();
  const res = obj(response);
  for (const ds of Array.isArray(res.deviceStates) ? res.deviceStates : []) {
    const d = obj(ds);
    const id = String(obj(d.entity).entityId ?? "");
    if (!id) continue;
    const state: DeviceState = { online: true };
    for (const cs of Array.isArray(d.capabilityStates) ? d.capabilityStates : []) {
      let c: Obj;
      try {
        c = obj(typeof cs === "string" ? JSON.parse(cs) : cs);
      } catch {
        continue;
      }
      if (c.namespace === "Alexa.PowerController" && c.name === "powerState") state.power = c.value === "ON" ? "on" : "off";
      if (c.namespace === "Alexa.BrightnessController" && c.name === "brightness" && typeof c.value === "number") state.brightness = c.value;
      if (c.namespace === "Alexa.TemperatureSensor" && c.name === "temperature") {
        const reading = obj(c.value);
        if (typeof reading.value === "number") state.temperatureF = toFahrenheit(reading.value, String(reading.scale));
      }
      if (c.namespace === "Alexa.EndpointHealth" && c.name === "connectivity") {
        const v = obj(c.value).value ?? c.value;
        if (v !== "OK") state.online = false;
      }
    }
    states.set(id, state);
  }
  for (const e of Array.isArray(res.errors) ? res.errors : []) {
    const id = String(obj(obj(e).entity).entityId ?? "");
    if (id) states.set(id, { online: false });
  }
  return states;
}

function graphqlStateProperties(response: unknown, devices: SmartDevice[]): Map<string, Obj[]> {
  const devicesByEndpoint = new Map(devices.map((device) => [device.endpointId, device]));
  const properties = new Map<string, Obj[]>();
  for (const raw of list(obj(obj(obj(response).data).listEndpoints).endpoints)) {
    const endpoint = obj(raw);
    const device = typeof endpoint.endpointId === "string" ? devicesByEndpoint.get(endpoint.endpointId) : undefined;
    if (!device) continue;
    const names = new Map([["connectivity", "reachability"]]);
    if (device.controls.includes("power")) names.set("power", "powerState");
    if (device.controls.includes("brightness")) names.set("brightness", "brightness");
    if (device.sensesTemperature) names.set("temperatureSensor", "temperature");
    properties.set(device.applianceId, list(endpoint.features).flatMap((rawFeature) => {
      const feature = obj(rawFeature);
      const name = names.get(String(feature.name));
      return name ? list(feature.properties).map(obj).filter((property) => property.name === name) : [];
    }));
  }
  return properties;
}

export function parseGraphqlDeviceStates(response: unknown, devices: SmartDevice[]): Map<string, DeviceState> {
  const states = new Map<string, DeviceState>();
  for (const [applianceId, properties] of graphqlStateProperties(response, devices)) {
    const state: DeviceState = { online: true };
    for (const property of properties) {
      if (property.name === "powerState") {
        if (property.powerStateValue === "ON") state.power = "on";
        if (property.powerStateValue === "OFF") state.power = "off";
      }
      if (property.name === "brightness" && typeof property.brightnessStateValue === "number" && Number.isFinite(property.brightnessStateValue)) {
        state.brightness = property.brightnessStateValue;
      }
      if (property.name === "temperature") {
        const reading = obj(property.value);
        if (typeof reading.value === "number") state.temperatureF = toFahrenheit(reading.value, String(reading.scale));
      }
      if (property.name === "reachability" && (property.reachabilityStatusValue ?? "OK") !== "OK") state.online = false;
    }
    if (state.power !== undefined || state.brightness !== undefined || state.temperatureF !== undefined || !state.online) states.set(applianceId, state);
  }
  return states;
}

export function amazonReason(response: unknown, devices: SmartDevice[] = []): string {
  const res = obj(response);
  if (isRefusal(res)) return String(res.message);
  const propertyErrors = [...graphqlStateProperties(response, devices).values()].flat().map((property) => property.error);
  const first = obj([...list(res.errors), ...propertyErrors].map(obj).find((e) => (e.message || e.code || e.type) && (e.code ?? e.type) !== "ENDPOINT_UNREACHABLE"));
  return [...new Set([first.code ?? first.type, first.message].filter(Boolean))].join(" ");
}

export function isGraphqlStateRefusal(response: unknown): boolean {
  const res = obj(response);
  return isRefusal(res) || (!obj(res.data).listEndpoints && list(res.errors).length > 0);
}

const ERROR_WORDS = new Set(
  ("a access again an and application are at authentication authorized available bad be busy by can cannot denied device endpoint error exceeded " +
    "exception expired failed failure for forbidden found from gateway has have http in input internal invalid is later limit limited many message method " +
    "missing not occurred of on or please rate reached request requests response retry server service some target temporarily the this throttled " +
    "throttling time timed timeout to token too try unable unauthorized unavailable unknown unreachable unsupported valid was your").split(" ")
);

export function withoutIdentifiers(message: string): string {
  const isErrorWord = (word: string) => /^[1-5]\d\d$/.test(word) || word.split(/_|(?<=[a-z])(?=[A-Z])/).every((part) => ERROR_WORDS.has(part.toLowerCase()));
  return message
    .replace(/[^\s.,:;!?()"']+/g, (word) => (isErrorWord(word) ? word : "[removed]"))
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

export function isRefusal(response: unknown): boolean {
  const message = obj(response).message;
  return typeof message === "string" && message !== "";
}

export function checkAmazonAccepted(response: unknown): void {
  if (isRefusal(response)) throw new Error(`Amazon refused the request: ${String(obj(response).message)}`);
  const errors = obj(response).errors;
  if (Array.isArray(errors) && errors.length) {
    const e = obj(errors[0]);
    const code = String(e.code ?? "UNKNOWN");
    const message = e.message ? `: ${String(e.message)}` : "";
    throw new Error(code === "ENDPOINT_UNREACHABLE" ? "The device is not reachable (offline)." : `Amazon refused the request (${code}${message}).`);
  }
}

export function describeAbilities(device: Pick<SmartDevice, "controls" | "sensesTemperature">): string[] {
  const controls = device.controls.map((c) => (c === "power" ? "turn on/off" : "brightness 0-100%"));
  return device.sensesTemperature ? [...controls, "report temperature"] : controls;
}
