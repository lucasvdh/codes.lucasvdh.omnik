import { ParseError, describeError } from "./errors";
import { OmnikHttpApi, type DiscoveryInfo, type HttpAuth } from "./omnik-http-client";
import { OmnikLocalApi } from "./omnik-tcp-client";
import type { DeviceProtocol } from "./types";
import { parseWifiSn } from "./validation";

export interface DiscoveredInverter {
  discovery: DiscoveryInfo;
  protocol: DeviceProtocol;
}

export interface DiscoverOptions {
  ip: string;
  auth?: HttpAuth;
  manualSn?: number;
  log: (message: string) => void;
  httpPort?: number;
  tcpPort?: number;
  timeoutMs?: number;
}

/** TCP is preferred because it also delivers voltage, frequency and temperature. */
export async function discoverInverter(opts: DiscoverOptions): Promise<DiscoveredInverter> {
  const http = new OmnikHttpApi({ address: opts.ip, auth: opts.auth, port: opts.httpPort, timeoutMs: opts.timeoutMs });
  return opts.manualSn === undefined
    ? discoverAutomatically(http, opts)
    : discoverWithManualSn(http, opts.manualSn, opts);
}

async function discoverAutomatically(http: OmnikHttpApi, opts: DiscoverOptions): Promise<DiscoveredInverter> {
  const discovery = await http.discover();

  // The S/N becomes the device id (a number), so it must be numeric.
  if (!/^\d+$/.test(discovery.wifiStickSn)) {
    throw new ParseError(`WiFi module S/N "${discovery.wifiStickSn}" is not numeric`);
  }

  // S/Ns above 32 bits (some 604/646 modules) can't be sent over TCP; those stay on HTTP.
  const wifiSn = parseWifiSn(discovery.wifiStickSn);
  if (wifiSn !== null) {
    try {
      return { discovery: { ...discovery, data: await tcpApi(wifiSn, opts).getData() }, protocol: "tcp" };
    } catch (err) {
      opts.log(`[pair] TCP probe failed (${describeError(err)}); using HTTP protocol`);
    }
  }
  return { discovery, protocol: "http" };
}

async function discoverWithManualSn(
  http: OmnikHttpApi,
  manualSn: number,
  opts: DiscoverOptions,
): Promise<DiscoveredInverter> {
  try {
    const data = await tcpApi(manualSn, opts).getData();
    return {
      discovery: {
        inverterName: data.inverterName,
        model: "",
        wifiStickSn: String(manualSn),
        masterFirmware: "",
        slaveFirmware: "",
        data,
      },
      protocol: "tcp",
    };
  } catch (tcpError) {
    opts.log(`[pair] TCP probe failed (${describeError(tcpError)}); trying the status pages`);
    try {
      const status = await http.readStatus();
      // A S/N from the module itself beats a typed one: it becomes the permanent device id.
      const wifiStickSn = /^\d+$/.test(status.wifiStickSn) ? status.wifiStickSn : String(manualSn);
      return { discovery: { ...status, wifiStickSn }, protocol: "http" };
    } catch (httpError) {
      opts.log(`[pair] status pages failed (${describeError(httpError)})`);
      throw tcpError;
    }
  }
}

function tcpApi(wifiSn: number, opts: DiscoverOptions): OmnikLocalApi {
  return new OmnikLocalApi({ address: opts.ip, wifiSn, port: opts.tcpPort, timeoutMs: opts.timeoutMs });
}
