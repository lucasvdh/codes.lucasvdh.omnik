import http from "node:http";
import net from "node:net";
import type HomeyDevice from "homey/lib/Device";
import { OmnikHttpApi } from "./omnik-http-client";
import { OmnikLocalApi, OmnikProtocol, type InverterData } from "./omnik-tcp-client";
import { STATUS_HTML_PATH, parseStatusHtml, readPageVar } from "./status-html";
import { STATUS_JSON_PATH, parseStatusJson } from "./status-json";

const SECRET_SETTINGS_KEYS = new Set<string>(["http_user", "http_password"]);

// The status pages can contain the home Wi-Fi name and key and the public IP; users paste reports publicly.
const SECRET_STATUS_VAR = /ssid|key|psk|pass|pwd|wan/i;

export function redactStatusPage(body: string): string {
  return body
    .replace(/(var\s+(\w+)\s*=\s*)("[^"]*"|'[^']*')/g, (match, prefix: string, name: string) =>
      SECRET_STATUS_VAR.test(name) ? `${prefix}"<redacted>"` : match,
    )
    .replace(
      /(addCfg\(\s*["'](\w+)["']\s*,[^,)]*,\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
      (match, prefix: string, name: string) => (SECRET_STATUS_VAR.test(name) ? `${prefix}"<redacted>"` : match),
    )
    .replace(/("(\w+)"\s*:\s*)"[^"]*"/g, (match, prefix: string, name: string) =>
      SECRET_STATUS_VAR.test(name) ? `${prefix}"<redacted>"` : match,
    )
    .replace(/<input\b[^>]*>/gi, (tag) => tag.replace(/(\svalue\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi, '$1"<redacted>"'));
}

export interface ProbeResult {
  label: string;
  target: string;
  status: "ok" | "fail" | "skipped";
  durationMs?: number;
  statusCode?: number;
  errorName?: string;
  errorMessage?: string;
  responseSummary?: string;
  responseRaw?: unknown;
}

type StatusPagePath = "/js/status.js" | typeof STATUS_HTML_PATH | typeof STATUS_JSON_PATH;
type StatusPageSource = "no-auth" | "configured-auth" | "admin-admin-fallback" | "admin-500005-fallback";

export interface StatusPageSnapshot {
  path: StatusPagePath;
  source: StatusPageSource;
  statusCode: number;
  contentType?: string;
  bodyLength: number;
  bodyPreview: string;
  wifiStickSn?: string;
  wlanMac?: string;
  wifiFirmware?: string;
  webDataSource: "webData" | "myDeviceArray[0]" | "webdata_*" | "i_*" | "none";
  deviceFields?: string[];
  parseResult: "ok" | "parse-error" | "not-attempted";
  parseError?: string;
  parsed?: Pick<InverterData, "currentPower" | "dailyProduction" | "totalProduction">;
}

export interface DeviceSnapshot {
  id: string;
  name: string;
  available: boolean;
  settings: Record<string, unknown>;
  store: Record<string, unknown>;
  capabilities: Array<{ id: string; value: unknown }>;
}

export interface NetworkSnapshot {
  ip: string;
  arpMac?: string;
  arpError?: string;
  tcpReachable?: boolean;
  tcpError?: string;
}

export interface DiagnosticReport {
  generatedAt: string;
  appVersion: string;
  homeyFirmwareVersion?: string;
  homeyPlatform?: string;
  scope: "paired-device" | "ip-only";
  scopeTarget: string;
  device?: DeviceSnapshot;
  network?: NetworkSnapshot;
  statusPages: StatusPageSnapshot[];
  probes: ProbeResult[];
}

const RESPONSE_PREVIEW_LENGTH = 1200;
const RAW_BODY_PREVIEW_LENGTH = 3000;
const PER_PROBE_TIMEOUT_MS = 6_000;
const TCP_REACHABILITY_TIMEOUT_MS = 3_000;

interface PageLogin {
  source: StatusPageSource;
  auth?: { user: string; password: string };
}

interface ProbeRunner {
  (): Promise<unknown>;
}

/** Locale keys under `settings.progress.*`; the Homey edge translates them. */
export type ProgressKey = "arp" | "arp_ip" | "probing_http" | "probing_tcp" | "skipping_tcp" | "rendering";
export type ProgressCallback = (key: ProgressKey, tokens?: Record<string, string | number>) => void;

export async function generateDeviceReport(opts: {
  device: HomeyDevice;
  appVersion: string;
  homeyFirmwareVersion?: string;
  homeyPlatform?: string;
  network?: NetworkSnapshot;
  onProgress?: ProgressCallback;
}): Promise<DiagnosticReport> {
  const { device, appVersion, homeyFirmwareVersion, homeyPlatform, network, onProgress } = opts;
  const settings = device.getSettings() as Partial<
    Record<"ip" | "wifi_sn" | "http_user" | "http_password", string>
  >;
  const ip = settings.ip ?? "";
  const wifiSn = settings.wifi_sn ? Number(settings.wifi_sn) : Number((device.getData() as { id?: number }).id);
  const auth = settings.http_user
    ? { user: settings.http_user, password: settings.http_password ?? "" }
    : undefined;

  const { probes, statusPages } = await runAllProbes({
    ip,
    wifiSn: Number.isFinite(wifiSn) ? wifiSn : undefined,
    auth,
    onProgress,
  });

  return {
    generatedAt: new Date().toISOString(),
    appVersion,
    homeyFirmwareVersion,
    homeyPlatform,
    scope: "paired-device",
    scopeTarget: device.getName(),
    device: snapshotDevice(device),
    network,
    statusPages,
    probes,
  };
}

/** For an inverter that won't pair; the S/N for the TCP probe comes from status.js. */
export async function generateIpReport(opts: {
  ip: string;
  appVersion: string;
  homeyFirmwareVersion?: string;
  homeyPlatform?: string;
  network?: NetworkSnapshot;
  onProgress?: ProgressCallback;
}): Promise<DiagnosticReport> {
  const { ip, appVersion, homeyFirmwareVersion, homeyPlatform, network, onProgress } = opts;

  const { probes, statusPages } = await runAllProbes({ ip, onProgress });

  return {
    generatedAt: new Date().toISOString(),
    appVersion,
    homeyFirmwareVersion,
    homeyPlatform,
    scope: "ip-only",
    scopeTarget: ip,
    network,
    statusPages,
    probes,
  };
}

function snapshotDevice(device: HomeyDevice): DeviceSnapshot {
  const data = device.getData() as { id?: number | string };
  const rawSettings = device.getSettings() as Record<string, unknown>;
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawSettings)) {
    if (SECRET_SETTINGS_KEYS.has(key)) {
      settings[key] = value ? "<redacted>" : "";
      continue;
    }
    settings[key] = value;
  }

  const store: Record<string, unknown> = {};
  for (const key of device.getStoreKeys() ?? []) {
    store[key] = device.getStoreValue(key);
  }

  const capabilities = device.getCapabilities().map((cap) => ({
    id: cap,
    value: device.getCapabilityValue(cap) as unknown,
  }));

  return {
    id: String(data.id ?? device.getName()),
    name: device.getName(),
    available: device.getAvailable(),
    settings,
    store,
    capabilities,
  };
}

async function runAllProbes(opts: {
  ip: string;
  wifiSn?: number;
  auth?: { user: string; password: string };
  onProgress?: ProgressCallback;
}): Promise<{ probes: ProbeResult[]; statusPages: StatusPageSnapshot[] }> {
  const { ip, auth, onProgress } = opts;
  let { wifiSn } = opts;
  const progress: ProgressCallback = (key, tokens) => onProgress?.(key, tokens);

  progress("probing_http", { ip });

  const reachability = runProbe("TCP/8899 port reachability", `tcp://${ip}:8899`, async () => {
    const r = await probeTcpReachable(ip, 8899, TCP_REACHABILITY_TIMEOUT_MS);
    return { open: r.open, errorCode: r.errorCode };
  });

  // The raw captures keep the body even when parsing fails, and yield the S/N for TCP.
  const pageProbes: ProbeResult[] = [];
  const capture = async (path: StatusPagePath, logins: PageLogin[]) => {
    const results = await Promise.all(
      logins.map(({ source, auth: login }) =>
        runProbe(`HTTP ${path} raw capture (${authLabel(source)})`, `http://${ip}:80${path}`, () =>
          probeStatusPage(ip, path, login, source),
        ),
      ),
    );
    pageProbes.push(...results);
    return results;
  };
  const logins: PageLogin[] = [
    { source: "no-auth" },
    auth ? { source: "configured-auth", auth } : { source: "admin-admin-fallback", auth: { user: "admin", password: "admin" } },
  ];

  // One page at a time: the module's web server is small.
  await capture("/js/status.js", logins);
  const htmlResults = await capture(STATUS_HTML_PATH, logins);
  if (!auth && htmlResults.every((p) => isStatusPageSnapshot(p.responseRaw) && p.responseRaw.statusCode === 401)) {
    // Factory login of the NS series.
    await capture(STATUS_HTML_PATH, [
      { source: "admin-500005-fallback", auth: { user: "admin", password: "500005" } },
    ]);
  }
  await capture(STATUS_JSON_PATH, logins);
  const phase1 = [await reachability, ...pageProbes];

  const statusPages = pageProbes
    .map((p) => p.responseRaw)
    .filter((r): r is StatusPageSnapshot => isStatusPageSnapshot(r));

  if (!wifiSn) {
    const discoveredSn = statusPages.map((s) => s.wifiStickSn).find((v) => v && /^\d+$/.test(v));
    if (discoveredSn) wifiSn = Number(discoveredSn);
  }

  const phase2Tasks: Array<Promise<ProbeResult>> = [];
  if (wifiSn && wifiSn > 0) {
    progress("probing_tcp", { sn: wifiSn });
    const sn = wifiSn;
    phase2Tasks.push(
      runProbe(
        `TCP binary protocol (S/N ${sn})`,
        `tcp://${ip}:8899 (0x68 frame)`,
        async () => {
          const api = new OmnikLocalApi({ address: ip, wifiSn: sn, timeoutMs: PER_PROBE_TIMEOUT_MS });
          return await api.getData();
        },
      ),
      runProbe(
        `TCP raw frame capture (S/N ${sn})`,
        `tcp://${ip}:8899 (raw bytes)`,
        () => captureRawTcpFrame(ip, sn, PER_PROBE_TIMEOUT_MS),
      ),
    );
  } else {
    progress("skipping_tcp");
    phase2Tasks.push(
      runProbe(
        "TCP binary protocol",
        `tcp://${ip}:8899`,
        async () => {
          throw new Error(
            "No WiFi-stick S/N known — neither pairing settings nor the status pages gave one (m2mMid / cover_mid missing or unreadable).",
          );
        },
      ),
    );
  }
  const phase2 = await Promise.all(phase2Tasks);
  progress("rendering");

  return { probes: [...phase1, ...phase2], statusPages };
}

function isStatusPageSnapshot(value: unknown): value is StatusPageSnapshot {
  return (
    typeof value === "object" &&
    value !== null &&
    "webDataSource" in value &&
    "bodyLength" in value &&
    "source" in value
  );
}

async function probeStatusPage(
  ip: string,
  path: StatusPagePath,
  auth: { user: string; password: string } | undefined,
  source: StatusPageSource,
): Promise<StatusPageSnapshot> {
  return inspectStatusPage(path, source, await rawHttpGet(ip, path, auth, PER_PROBE_TIMEOUT_MS));
}

/** Non-2xx bodies (even 401) are kept: they help diagnose firmware quirks. */
export function inspectStatusPage(
  path: StatusPagePath,
  source: StatusPageSource,
  res: { statusCode: number; body: string; contentType: string },
): StatusPageSnapshot {
  const base = {
    path,
    source,
    statusCode: res.statusCode,
    contentType: res.contentType || undefined,
    bodyLength: res.body.length,
    bodyPreview: previewStatusPage(path, res.body),
  };
  return { ...base, ...INSPECTORS[path](res.body) };
}

type PageFindings = Omit<
  StatusPageSnapshot,
  "path" | "source" | "statusCode" | "contentType" | "bodyLength" | "bodyPreview"
>;

/** In an HTML page the variables can come after a lot of markup. */
function previewStatusPage(path: StatusPagePath, body: string): string {
  const redacted = redactStatusPage(body);
  const firstVar = path === STATUS_HTML_PATH ? redacted.search(/var\s+(webdata|cover)_/) : -1;
  return truncate(firstVar > 0 ? `…${redacted.slice(firstVar)}` : redacted, RAW_BODY_PREVIEW_LENGTH);
}

const INSPECTORS: Record<StatusPagePath, (body: string) => PageFindings> = {
  "/js/status.js": inspectStatusJs,
  [STATUS_HTML_PATH]: inspectStatusHtml,
  [STATUS_JSON_PATH]: inspectStatusJson,
};

function inspectStatusJson(body: string): PageFindings {
  const wifiFirmware = body.match(/"g_ver"\s*:\s*"([^"]*)"/)?.[1];
  if (!body.includes('"i_pow_n"')) return { wifiFirmware, webDataSource: "none", parseResult: "not-attempted" };
  return { wifiFirmware, webDataSource: "i_*", ...tryParse(() => parseStatusJson(body).data) };
}

function inspectStatusHtml(body: string): PageFindings {
  const findings: PageFindings = {
    wifiStickSn: readPageVar(body, "cover_mid"),
    wlanMac: readPageVar(body, "cover_sta_mac"),
    wifiFirmware: readPageVar(body, "cover_ver"),
    webDataSource: "none",
    parseResult: "not-attempted",
  };
  if (readPageVar(body, "webdata_now_p") === undefined) return findings;
  return { ...findings, webDataSource: "webdata_*", ...tryParse(() => parseStatusHtml(body).data) };
}

function inspectStatusJs(body: string): PageFindings {
  const webDataMatch = body.match(/webData\s*=\s*"([^"]*)"/);
  const arrayMatch = body.match(/myDeviceArray\s*\[\s*0\s*\]\s*=\s*"([^"]*)"/);
  const deviceFields = (webDataMatch?.[1] ?? arrayMatch?.[1])?.split(",").map((f) => f.trim());
  const findings: PageFindings = {
    wifiStickSn: readPageVar(body, "m2mMid"),
    wlanMac: readPageVar(body, "wlanMac"),
    wifiFirmware: readPageVar(body, "version"),
    webDataSource: webDataMatch ? "webData" : arrayMatch ? "myDeviceArray[0]" : "none",
    deviceFields,
    parseResult: "not-attempted",
  };
  if (!deviceFields || deviceFields.length < 8) return findings;
  return { ...findings, ...tryParse(() => OmnikHttpApi.parseInverterData(deviceFields)) };
}

function tryParse(parse: () => InverterData): Pick<PageFindings, "parseResult" | "parseError" | "parsed"> {
  try {
    const { currentPower, dailyProduction, totalProduction } = parse();
    return { parseResult: "ok", parsed: { currentPower, dailyProduction, totalProduction } };
  } catch (err) {
    return { parseResult: "parse-error", parseError: err instanceof Error ? err.message : String(err) };
  }
}

function rawHttpGet(
  ip: string,
  path: string,
  auth: { user: string; password: string } | undefined,
  timeoutMs: number,
): Promise<{ statusCode: number; body: string; contentType: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (auth) {
      const token = Buffer.from(`${auth.user}:${auth.password}`).toString("base64");
      headers["Authorization"] = `Basic ${token}`;
    }
    const req = http.get(
      { host: ip, port: 80, path, headers, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            contentType: typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "",
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
  });
}

async function probeTcpReachable(
  ip: string,
  port: number,
  timeoutMs: number,
): Promise<{ open: boolean; errorCode?: string }> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (result: { open: boolean; errorCode?: string }) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ open: true }));
    socket.once("timeout", () => finish({ open: false, errorCode: "ETIMEDOUT" }));
    socket.once("error", (err: NodeJS.ErrnoException) => finish({ open: false, errorCode: err.code ?? err.message }));
    socket.connect(port, ip);
  });
}

async function captureRawTcpFrame(
  ip: string,
  wifiSn: number,
  timeoutMs: number,
): Promise<{ bytesReceived: number; hexPreview: string; parsable: boolean; parseError?: string; parsed?: InverterData }> {
  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn();
    };
    socket.setTimeout(timeoutMs);
    socket.on("data", (chunk: Buffer) => settle(() => resolve(chunk)));
    socket.on("timeout", () => settle(() => reject(new Error("TCP read timed out"))));
    socket.on("error", (err) => settle(() => reject(err)));
    socket.on("ready", () => {
      try {
        socket.write(OmnikProtocol.buildRequest(wifiSn));
      } catch (err) {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    });
    socket.connect(8899, ip);
  });

  const hex = buffer.toString("hex");
  const preview = hex.length > 200 ? `${hex.slice(0, 200)}…` : hex;
  try {
    const parsed = OmnikProtocol.parseResponse(buffer);
    return { bytesReceived: buffer.length, hexPreview: preview, parsable: true, parsed };
  } catch (err) {
    return {
      bytesReceived: buffer.length,
      hexPreview: preview,
      parsable: false,
      parseError: (err as Error).message,
    };
  }
}

async function runProbe(label: string, target: string, runner: ProbeRunner): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const result = await withTimeout(runner(), PER_PROBE_TIMEOUT_MS + 500);
    return {
      label,
      target,
      status: "ok",
      durationMs: Date.now() - started,
      responseSummary: summariseResponse(result),
      responseRaw: result,
    };
  } catch (err) {
    const e = err as Error & { statusCode?: number; code?: string };
    return {
      label,
      target,
      status: "fail",
      durationMs: Date.now() - started,
      statusCode: e.statusCode,
      errorName: e.name,
      errorMessage: e.code ? `${e.code}: ${e.message}` : e.message,
    };
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Probe timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function summariseResponse(value: unknown): string {
  if (value == null) return String(value);
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return "<unserialisable>";
  }
  if (json.length <= RESPONSE_PREVIEW_LENGTH) return json;
  return `${json.slice(0, RESPONSE_PREVIEW_LENGTH)}… (truncated, ${json.length} chars)`;
}

export function renderMarkdown(report: DiagnosticReport): string {
  const lines: string[] = [];
  const scopeHeader = report.scope === "paired-device"
    ? `paired device "${report.scopeTarget}"`
    : `IP address \`${report.scopeTarget}\` (no paired device)`;
  lines.push("# Omnik diagnostic report");
  lines.push("");
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- App version: ${report.appVersion}`);
  if (report.homeyFirmwareVersion) lines.push(`- Homey firmware: ${report.homeyFirmwareVersion}`);
  if (report.homeyPlatform) lines.push(`- Homey platform: ${report.homeyPlatform}`);
  lines.push(`- Scope: ${scopeHeader}`);
  lines.push("");

  if (report.device) {
    const device = report.device;
    lines.push("## Device snapshot");
    lines.push("");
    lines.push(`- Name: ${device.name}`);
    lines.push(`- Data id (WiFi-stick S/N): ${device.id}`);
    lines.push(`- Available: ${device.available ? "yes" : "no"}`);
    lines.push("");
    lines.push("### Settings");
    lines.push("```json");
    lines.push(JSON.stringify(device.settings, null, 2));
    lines.push("```");
    lines.push("");
    if (Object.keys(device.store).length > 0) {
      lines.push("### Store");
      lines.push("```json");
      lines.push(JSON.stringify(device.store, null, 2));
      lines.push("```");
      lines.push("");
    }
    const stateful = device.capabilities.filter((c) => c.value !== null && c.value !== undefined);
    const stateless = device.capabilities.filter((c) => c.value === null || c.value === undefined);
    lines.push(`### Capabilities (${device.capabilities.length} total, ${stateful.length} with state)`);
    for (const cap of stateful) {
      lines.push(`- \`${cap.id}\` = ${JSON.stringify(cap.value)}`);
    }
    if (stateless.length > 0) {
      lines.push("");
      lines.push(`<details><summary>${stateless.length} stateless capabilities</summary>`);
      lines.push("");
      lines.push(stateless.map((c) => `\`${c.id}\``).join(", "));
      lines.push("");
      lines.push("</details>");
    }
    lines.push("");
  }

  if (report.network) {
    lines.push("## Network");
    lines.push("");
    lines.push(`- Configured IP: \`${report.network.ip}\``);
    if (report.network.arpMac) {
      lines.push(`- ARP-resolved MAC: \`${report.network.arpMac}\``);
    } else if (report.network.arpError) {
      lines.push(`- ARP lookup failed: ${report.network.arpError}`);
    } else {
      lines.push(`- ARP lookup: no MAC found (inverter may be powered off or on a different subnet)`);
    }
    lines.push("");
  }

  if (report.statusPages.length > 0) {
    lines.push("## Status page inspection");
    lines.push("");
    lines.push(
      "Raw HTTP captures of the module's status pages: /js/status.js, /status.html and /status.json. This is the primary data point for diagnosing unknown firmware variants — see the body preview below if parsing failed.",
    );
    lines.push("");
    for (const s of report.statusPages) {
      const httpOk = s.statusCode >= 200 && s.statusCode < 300;
      const httpIcon = httpOk ? "✅" : "❌";
      lines.push(`### ${s.path}, ${authLabel(s.source)} — ${httpIcon} HTTP ${s.statusCode}`);
      lines.push("");
      lines.push(`- WiFi-stick S/N (m2mMid / cover_mid): ${s.wifiStickSn ? `\`${s.wifiStickSn}\`` : "*(not extracted)*"}`);
      lines.push(`- WLAN MAC: ${s.wlanMac ? `\`${s.wlanMac}\`` : "*(not extracted)*"}`);
      lines.push(`- WiFi-module firmware: ${s.wifiFirmware ? `\`${s.wifiFirmware}\`` : "*(not extracted)*"}`);
      lines.push(`- Device-fields source: \`${s.webDataSource}\``);
      if (s.deviceFields) {
        lines.push(`- Device fields (${s.deviceFields.length}):`);
        s.deviceFields.forEach((f, i) => lines.push(`  - [${i}] \`${f}\``));
      }
      lines.push(`- Parse result: ${parseResultLabel(s)}`);
      if (s.parsed) {
        lines.push(
          `  - currentPower=${s.parsed.currentPower}W, daily=${s.parsed.dailyProduction}kWh, total=${s.parsed.totalProduction}kWh`,
        );
      }
      lines.push("");
      lines.push(`<details><summary>Body preview (${s.bodyLength} chars)</summary>`);
      lines.push("");
      lines.push("```");
      lines.push(s.bodyPreview);
      lines.push("```");
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
  }

  lines.push("## Probes");
  lines.push("");
  lines.push("| Result | Probe | Target | Status | Time | Summary |");
  lines.push("|---|---|---|---|---|---|");
  for (const p of report.probes) {
    const result = p.status === "ok" ? "✅" : p.status === "skipped" ? "⏭" : "❌";
    const status = p.status === "ok" ? "ok" : `${p.statusCode ?? ""} ${p.errorName ?? ""}`.trim() || "fail";
    const time = p.durationMs != null ? `${p.durationMs} ms` : "-";
    const summary = p.status === "ok"
      ? truncateForTable(probeTableSummary(p))
      : truncateForTable(p.errorMessage ?? "");
    lines.push(`| ${result} | ${p.label} | \`${p.target}\` | ${status} | ${time} | ${summary} |`);
  }
  lines.push("");

  lines.push("## Raw probe data (JSON)");
  lines.push("");
  lines.push("<details><summary>Click to expand</summary>");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(report.probes.map(stripRaw), null, 2));
  lines.push("```");
  lines.push("");
  lines.push("</details>");

  return lines.join("\n");
}

function authLabel(source: StatusPageSource): string {
  switch (source) {
    case "no-auth":
      return "no auth";
    case "configured-auth":
      return "configured auth";
    case "admin-admin-fallback":
      return "admin/admin fallback";
    case "admin-500005-fallback":
      return "admin/500005 fallback";
  }
}

function parseResultLabel(s: StatusPageSnapshot): string {
  if (s.parseResult === "ok") return "✅ parsed cleanly";
  if (s.parseResult === "parse-error") return `❌ ${s.parseError ?? "parse failed"}`;
  return "⏭ not attempted (device fields not extracted)";
}

/** Raw status page probes get a short status + S/N summary instead of the whole body. */
function probeTableSummary(p: ProbeResult): string {
  if (isStatusPageSnapshot(p.responseRaw)) {
    const s = p.responseRaw;
    const sn = s.wifiStickSn ? `S/N ${s.wifiStickSn}` : "no S/N";
    return `HTTP ${s.statusCode}, ${sn}, fields-via ${s.webDataSource}`;
  }
  return p.responseSummary ?? "";
}

function truncateForTable(text: string): string {
  const cleaned = text.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  return cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned;
}

function stripRaw(p: ProbeResult): ProbeResult {
  return { ...p, responseRaw: undefined };
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (truncated, ${text.length} chars total)` : text;
}
