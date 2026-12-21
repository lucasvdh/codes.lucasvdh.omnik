import { InverterAsleepError, ParseError } from "./errors";
import type { DiscoveryInfo } from "./omnik-http-client";

export const STATUS_HTML_PATH = "/status.html";

/** Value of `var name = "..."` in a module page; undefined when the page doesn't declare it. */
export function readPageVar(body: string, name: string): string | undefined {
  const match = body.match(new RegExp(`var\\s+${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return (match?.[1] ?? match?.[2])?.trim();
}

/** Energies are plain kWh here, unlike status.js. Fields: docs/development/protocol.md. */
export function parseStatusHtml(body: string): DiscoveryInfo {
  const text = (name: string) => readPageVar(body, name) ?? "";
  const number = (name: string) => (text(name) === "" ? NaN : Number(text(name)));

  const power = readPageVar(body, "webdata_now_p");
  if (power === undefined) {
    throw new ParseError("status.html does not contain webdata_now_p");
  }
  const wifiStickSn = text("cover_mid");
  if (power === "") throw new InverterAsleepError(wifiStickSn || undefined);

  const currentPower = Number(power);
  if (!Number.isFinite(currentPower)) {
    throw new ParseError(`webdata_now_p "${power}" is not a number`);
  }

  return {
    inverterName: text("webdata_sn"),
    model: text("webdata_pv_type"),
    wifiStickSn,
    masterFirmware: text("webdata_msvn"),
    slaveFirmware: text("webdata_ssvn"),
    data: {
      inverterName: text("webdata_sn"),
      currentPower,
      currentVoltage: NaN,
      currentFrequency: NaN,
      dailyProduction: number("webdata_today_e"),
      totalProduction: number("webdata_total_e"),
      currentTemperature: NaN,
    },
  };
}
