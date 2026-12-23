import http from "node:http";
import {
  HostUnreachableError,
  InverterAsleepError,
  MissingWifiSnError,
  ParseError,
  ResponseTimeoutError,
  TimeoutError,
  UnauthorizedError,
  UnexpectedResponseError,
  classifySocketError,
} from "./errors";
import type { InverterData } from "./omnik-tcp-client";
import { STATUS_HTML_PATH, parseStatusHtml, readPageVar } from "./status-html";
import { STATUS_JSON_PATH, parseStatusJson } from "./status-json";

export interface HttpAuth {
  user: string;
  password: string;
}

export interface DiscoveryInfo {
  inverterName: string;
  model: string;
  /** WiFi-stick S/N (m2mMid or cover_mid). This is the value used as wifiSn for the binary protocol. */
  wifiStickSn: string;
  masterFirmware: string;
  slaveFirmware: string;
  data: InverterData;
}

/** Reads `/js/status.js`, or `/status.html` or `/status.json` on modules without it. Fields: docs/development/protocol.md. */
export class OmnikHttpApi {
  private readonly address: string;
  private readonly auth?: HttpAuth;
  private readonly port: number;
  private readonly timeoutMs: number;

  constructor({
    address,
    auth,
    port = 80,
    timeoutMs = 10_000,
  }: {
    address: string;
    auth?: HttpAuth;
    port?: number;
    timeoutMs?: number;
  }) {
    this.address = address;
    this.auth = auth;
    this.port = port;
    this.timeoutMs = timeoutMs;
  }

  async getData(): Promise<InverterData> {
    return (await this.readStatus()).data;
  }

  async discover(): Promise<DiscoveryInfo> {
    const status = await this.readStatus();
    if (!status.wifiStickSn) throw new MissingWifiSnError();
    return status;
  }

  /** `wifiStickSn` is empty when the page doesn't have it. */
  async readStatus(): Promise<DiscoveryInfo> {
    const errors: unknown[] = [];
    for (const { path, parse } of this.statusPages) {
      try {
        return parse(await this.httpGet(path));
      } catch (err) {
        errors.push(err);
        if (err instanceof InverterAsleepError || this.isModuleOffline(err)) break;
      }
    }
    // A login may unlock a page with readings, so asking for it comes first.
    throw (
      errors.find((err) => err instanceof UnauthorizedError) ??
      errors.find((err) => err instanceof InverterAsleepError) ??
      errors[0]
    );
  }

  private isModuleOffline(err: unknown): boolean {
    const neverConnected = err instanceof TimeoutError && !(err instanceof ResponseTimeoutError);
    return neverConnected || err instanceof HostUnreachableError;
  }

  /** Which page works differs per module; the others can fail in any way (#30). */
  private readonly statusPages = [
    { path: "/js/status.js", parse: (body: string) => this.parseStatusJs(body) },
    { path: STATUS_HTML_PATH, parse: parseStatusHtml },
    { path: STATUS_JSON_PATH, parse: parseStatusJson },
  ];

  private parseStatusJs(body: string): DiscoveryInfo {
    const wifiStickSn = readPageVar(body, "m2mMid") ?? "";
    const webData = this.extractWebData(body, wifiStickSn);
    return {
      inverterName: webData[0] ?? "",
      model: webData[3] ?? "",
      wifiStickSn,
      masterFirmware: webData[1] ?? "",
      slaveFirmware: webData[2] ?? "",
      data: OmnikHttpApi.parseInverterData(webData),
    };
  }

  private isInverterAsleep(body: string): boolean {
    const emptyArray = /myDeviceArray\s*=\s*new\s+Array\s*\(\s*\)\s*;/.test(body);
    const zeroDevices = /yz_device_num\s*=\s*"0"/.test(body);
    return emptyArray || zeroDevices;
  }

  static parseInverterData(webData: string[]): InverterData {
    if (webData.length < 8) {
      throw new ParseError(`webData has ${webData.length} fields, expected ≥8`);
    }

    const currentPower = Number(webData[5]);
    const todayRaw = Number(webData[6]);
    const totalRaw = Number(webData[7]);

    return {
      inverterName: (webData[0] ?? "").trim(),
      currentPower: Number.isFinite(currentPower) ? currentPower : 0,
      currentVoltage: NaN,
      currentFrequency: NaN,
      dailyProduction: Number.isFinite(todayRaw) ? todayRaw / 100 : NaN,
      totalProduction: Number.isFinite(totalRaw) ? totalRaw / 10 : NaN,
      currentTemperature: NaN,
    };
  }

  private extractWebData(body: string, wifiStickSn: string): string[] {
    // Older firmware has `webData`; newer firmware (H4.01.51MW, #1) only `myDeviceArray[0]`.
    const match =
      body.match(/webData\s*=\s*"([^"]*)"/) ??
      body.match(/myDeviceArray\s*\[\s*0\s*\]\s*=\s*"([^"]*)"/);
    if (match) return match[1].split(",").map((f) => f.trim());

    // Module alive (m2mMid) but no inverter listed: asleep, not unsupported firmware.
    if (wifiStickSn && this.isInverterAsleep(body)) throw new InverterAsleepError(wifiStickSn);
    throw new ParseError("status.js does not contain webData or myDeviceArray[0]");
  }

  private httpGet(path: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (this.auth) {
        const token = Buffer.from(`${this.auth.user}:${this.auth.password}`).toString("base64");
        headers["Authorization"] = `Basic ${token}`;
      }

      const req = http.get(
        { host: this.address, port: this.port, path, headers, timeout: this.timeoutMs },
        (res) => {
          if (res.statusCode === 401) {
            res.resume();
            reject(new UnauthorizedError());
            return;
          }
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            reject(new UnexpectedResponseError(`HTTP ${res.statusCode}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          res.on("error", reject);
        }
      );

      req.on("timeout", () => {
        const connected = req.socket?.connecting === false;
        req.destroy();
        reject(connected ? new ResponseTimeoutError() : new TimeoutError());
      });
      req.on("error", (err: NodeJS.ErrnoException) => reject(classifySocketError(err)));
    });
  }
}

