import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discoverInverter } from "../lib/discover-inverter";
import { HostUnreachableError, MissingWifiSnError } from "../lib/errors";
import { closedPort, fakeHttpServer, fakeTcpServer } from "./helpers/fake-servers";
import { buildFrame } from "./helpers/frames";

const STATUS_JS = 'var m2mMid="1600000001";var webData="NLDN0000000000000,a,b,omnik3000tl,3000,1520,1234,98765,,2";';
const STATUS_JSON = '{"i_sn":"","i_modle":"omnik2000tl2","i_pow_n":1225,"i_eday":"10.90","i_eall":"8674.0"}';

async function discover(opts: { pages?: Record<string, string>; tcp?: boolean; manualSn?: number }) {
  const http = await fakeHttpServer((req, res) => {
    const body = opts.pages?.[req.url ?? ""];
    res.writeHead(body === undefined ? 404 : 200);
    res.end(body);
  });
  const tcp = opts.tcp ? await fakeTcpServer((_request, socket) => socket.end(buildFrame())) : undefined;
  try {
    return await discoverInverter({
      ip: "127.0.0.1",
      manualSn: opts.manualSn,
      log: () => {},
      httpPort: http.port,
      tcpPort: tcp?.port ?? (await closedPort()),
      timeoutMs: 500,
    });
  } finally {
    await http.close();
    await tcp?.close();
  }
}

describe("discoverInverter", () => {
  it("takes the S/N from the status page and prefers TCP", async () => {
    const { discovery, protocol } = await discover({ pages: { "/js/status.js": STATUS_JS }, tcp: true });
    assert.equal(protocol, "tcp");
    assert.equal(discovery.wifiStickSn, "1600000001");
    assert.equal(discovery.data.currentVoltage, 230.1);
  });

  it("stays on HTTP when TCP doesn't work", async () => {
    const { discovery, protocol } = await discover({ pages: { "/js/status.js": STATUS_JS } });
    assert.equal(protocol, "http");
    assert.equal(discovery.data.currentPower, 1520);
  });

  it("asks for the S/N when the page doesn't have it", async () => {
    await assert.rejects(discover({ pages: { "/status.json?CMD=inv_query": STATUS_JSON } }), MissingWifiSnError);
  });

  it("uses TCP with a manual S/N", async () => {
    const { discovery, protocol } = await discover({ tcp: true, manualSn: 600000001 });
    assert.equal(protocol, "tcp");
    assert.equal(discovery.wifiStickSn, "600000001");
  });

  it("falls back to HTTP with a manual S/N when TCP doesn't work", async () => {
    const pages = { "/status.json?CMD=inv_query": STATUS_JSON };
    const { discovery, protocol } = await discover({ pages, manualSn: 600000001 });
    assert.equal(protocol, "http");
    assert.equal(discovery.wifiStickSn, "600000001");
    assert.equal(discovery.data.currentPower, 1225);
  });

  it("prefers the S/N from the module over a mistyped one", async () => {
    const { discovery } = await discover({ pages: { "/js/status.js": STATUS_JS }, manualSn: 600000009 });
    assert.equal(discovery.wifiStickSn, "1600000001");
  });

  it("reports the TCP error when a manual S/N works nowhere", async () => {
    await assert.rejects(discover({ manualSn: 600000001 }), HostUnreachableError);
  });
});
