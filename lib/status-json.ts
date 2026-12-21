import { InverterAsleepError, ParseError } from "./errors";
import type { DiscoveryInfo } from "./omnik-http-client";

export const STATUS_JSON_PATH = "/status.json?CMD=inv_query";

/** This page has no WiFi module S/N. Fields: docs/development/protocol.md. */
export function parseStatusJson(body: string): DiscoveryInfo {
  const fields = parseObject(body);
  const text = (name: string) => {
    const value = fields[name];
    return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  };
  const number = (name: string) => (text(name) === "" ? NaN : Number(text(name)));

  if (!("i_pow_n" in fields)) throw new ParseError("status.json does not contain i_pow_n");
  if (text("i_pow_n") === "") throw new InverterAsleepError();
  const currentPower = number("i_pow_n");
  if (!Number.isFinite(currentPower)) {
    throw new ParseError(`i_pow_n "${text("i_pow_n")}" is not a number`);
  }

  // Some modules briefly report the same value (0.0) for both; neither can be trusted then.
  const today = number("i_eday");
  const total = number("i_eall");
  const energiesValid = today !== total;

  return {
    inverterName: text("i_sn"),
    model: text("i_modle"),
    wifiStickSn: "",
    masterFirmware: text("i_ver_m"),
    slaveFirmware: text("i_ver_s"),
    data: {
      inverterName: text("i_sn"),
      currentPower,
      currentVoltage: NaN,
      currentFrequency: NaN,
      dailyProduction: energiesValid ? today : NaN,
      totalProduction: energiesValid ? total : NaN,
      currentTemperature: NaN,
    },
  };
}

function parseObject(body: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new ParseError("status.json is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) throw new ParseError("status.json is not an object");
  return parsed as Record<string, unknown>;
}
