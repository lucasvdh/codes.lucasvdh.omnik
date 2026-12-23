import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, it } from "node:test";
import {
  HostUnreachableError,
  InverterAsleepError,
  MissingWifiSnError,
  ParseError,
  TimeoutError,
  UnauthorizedError,
  UnexpectedResponseError,
} from "../lib/errors";
import { OmnikHttpApi } from "../lib/omnik-http-client";
import { closedPort, fakeHttpServer } from "./helpers/fake-servers";

// Sanitized status.js shapes; serials and MACs are made up.
const FIELDS = "NLDN0000000000000,NL1-V1.0-0000-4,V2.0-0000,omnik3000tl,3000,1520,1234,98765,,2";
const META = 'var m2mMid ="1600000001";\nvar version="H4.01.00Y0.0000W1.0.00(2018-01-01-A)";\nvar wlanMac="AA:BB:CC:00:00:01";\n';
const LEGACY_BODY = `${META}var webData="${FIELDS}";\n`;
const MY_DEVICE_ARRAY_BODY = `${META}var myDeviceArray=new Array();\nmyDeviceArray[0]="${FIELDS}";\n`;
const ASLEEP_BODY = `${META}var yz_device_num="0";\nvar myDeviceArray=new Array();\n`;

// Variable layout from an Omnik2500tl page (klaasnicolaas/python-omnikinverter); values are made up.
const statusHtml = (values: Record<string, string> = {}) => {
  const vars = {
    webdata_sn: "NLDN0000000000000",
    webdata_msvn: "V5.07Build245",
    webdata_ssvn: "",
    webdata_pv_type: "Omnik2500tl ",
    webdata_rate_p: "2500",
    webdata_now_p: "219",
    webdata_today_e: "0.23",
    webdata_total_e: "6454.5",
    cover_mid: "600000001",
    ...values,
  };
  const script = Object.entries(vars).map(([name, value]) => `var ${name} = "${value}";`).join("");
  return `<html><script>${script}</script></html>`;
};

// Layout of an Omniksol-3k-TL3-S-NS page (#30); the S/N and Wi-Fi details are made up.
const NS_STATUS_HTML = `<html><head><script type="text/javascript">
var webdata_sn = "NLUN0000000000000";
var webdata_msvn = "";
var webdata_ssvn = "";
var webdata_pv_type = "";
var webdata_rate_p = "";
var webdata_now_p = "223";
var webdata_today_e = "0.30";
var webdata_total_e = "16726.5";
var webdata_alarm = "";
var webdata_utime = "0";
var cover_mid = "600000001";
var cover_ver = "TEST";
var cover_wmode = "STA";
var cover_sta_ssid = "MyHomeWifi";
var cover_sta_mac = "AABBCC000001";
function init_main_page(){if(webdata_sn==""){webdata_sn="---"}if(webdata_now_p==""||webdata_now_p==0){webdata_now_p="---"}fileText("webdata_now_p",webdata_now_p+" W");if(webdata_total_e==""){webdata_total_e="---"}}
</script></head><body onload="init_main_page();"><div class="lab_r2" id="webdata_now_p"></div></body></html>`;

type Page = { status?: number; body?: string; hang?: boolean; reset?: boolean; raw?: string };

async function withPages(pages: Record<string, Page>, run: (api: OmnikHttpApi, requested: string[]) => Promise<void>) {
  const requested: string[] = [];
  const server = await fakeHttpServer((req, res) => {
    const url = req.url ?? "";
    requested.push(url);
    const page = pages[url] ?? { status: 404 };
    if (page.hang) return;
    if (page.raw !== undefined) {
      req.socket.end(page.raw);
      return;
    }
    if (page.reset) {
      req.socket.destroy();
      return;
    }
    res.writeHead(page.status ?? 200);
    res.end(page.body ?? "");
  });
  try {
    await run(new OmnikHttpApi({ address: "127.0.0.1", port: server.port, timeoutMs: 200 }), requested);
  } finally {
    await server.close();
  }
}

async function withStatusJs(
  respond: { status?: number; body?: string; hang?: boolean },
  run: (api: (opts?: { user?: string; timeoutMs?: number }) => OmnikHttpApi) => Promise<void>,
  onAuth?: (header: string | undefined) => void,
) {
  const server = await fakeHttpServer((req, res) => {
    onAuth?.(req.headers.authorization);
    if (respond.hang) return;
    res.writeHead(req.url === "/js/status.js" ? (respond.status ?? 200) : 404);
    res.end(respond.body ?? "");
  });
  try {
    await run(
      (opts = {}) =>
        new OmnikHttpApi({
          address: "127.0.0.1",
          port: server.port,
          timeoutMs: opts.timeoutMs,
          auth: opts.user ? { user: opts.user, password: "secret" } : undefined,
        }),
    );
  } finally {
    await server.close();
  }
}

describe("OmnikHttpApi.parseInverterData", () => {
  it("reads power, today and total from the webData fields", () => {
    const data = OmnikHttpApi.parseInverterData(FIELDS.split(","));
    assert.equal(data.currentPower, 1520);
    assert.equal(data.dailyProduction, 12.34);
    assert.equal(data.totalProduction, 9876.5);
    assert.ok(Number.isNaN(data.currentVoltage), "HTTP has no voltage");
    assert.ok(Number.isNaN(data.currentTemperature), "HTTP has no temperature");
  });

  it("throws ParseError with fewer than 8 fields", () => {
    assert.throws(() => OmnikHttpApi.parseInverterData(["a", "b"]), ParseError);
  });
});

describe("OmnikHttpApi over HTTP", () => {
  it("discovers the WiFi module S/N and model from legacy webData", async () => {
    await withStatusJs({ body: LEGACY_BODY }, async (api) => {
      const info = await api().discover();
      assert.equal(info.wifiStickSn, "1600000001");
      assert.equal(info.model, "omnik3000tl");
      assert.equal(info.data.currentPower, 1520);
    });
  });

  it("accepts myDeviceArray[0] when the firmware has no webData (#1)", async () => {
    await withStatusJs({ body: MY_DEVICE_ARRAY_BODY }, async (api) => {
      const data = await api().getData();
      assert.equal(data.currentPower, 1520);
    });
  });

  it("reports an asleep inverter instead of a parse error when the module lists no devices", async () => {
    await withStatusJs({ body: ASLEEP_BODY }, async (api) => {
      await assert.rejects(api().discover(), InverterAsleepError);
    });
  });

  it("throws ParseError when status.js has neither webData nor m2mMid", async () => {
    await withStatusJs({ body: "var foo=1;" }, async (api) => {
      await assert.rejects(api().getData(), ParseError);
    });
  });

  it("maps 401 to UnauthorizedError and other statuses to UnexpectedResponseError", async () => {
    await withStatusJs({ status: 401 }, async (api) => {
      await assert.rejects(api().getData(), UnauthorizedError);
    });
    await withStatusJs({ status: 500 }, async (api) => {
      await assert.rejects(api().getData(), UnexpectedResponseError);
    });
  });

  it("sends basic auth when credentials are configured", async () => {
    let header: string | undefined;
    await withStatusJs(
      { body: LEGACY_BODY },
      async (api) => {
        await api({ user: "admin" }).getData();
      },
      (h) => (header = h),
    );
    assert.equal(header, `Basic ${Buffer.from("admin:secret").toString("base64")}`);
  });

  it("times out when the module accepts the connection but never answers", async () => {
    await withStatusJs({ hang: true }, async (api) => {
      await assert.rejects(api({ timeoutMs: 100 }).getData(), TimeoutError);
    });
  });

  it("maps a refused connection to HostUnreachableError", async () => {
    const api = new OmnikHttpApi({ address: "127.0.0.1", port: await closedPort() });
    await assert.rejects(api.getData(), HostUnreachableError);
  });
});

describe("OmnikHttpApi with modules that use status.html (#30)", () => {
  for (const [name, statusJs] of [
    ["missing", { status: 404 }],
    ["blank", { body: "" }],
  ] as const) {
    it(`reads status.html when status.js is ${name}`, async () => {
      await withPages({ "/js/status.js": statusJs, "/status.html": { body: statusHtml() } }, async (api) => {
        const info = await api.discover();
        assert.equal(info.wifiStickSn, "600000001");
        assert.equal(info.inverterName, "NLDN0000000000000");
        assert.equal(info.model, "Omnik2500tl");
        assert.equal(info.data.currentPower, 219);
        assert.equal(info.data.dailyProduction, 0.23);
        assert.equal(info.data.totalProduction, 6454.5);
        assert.ok(Number.isNaN(info.data.currentVoltage), "status.html has no voltage");
      });
    });
  }

  for (const [name, statusJs] of [
    ["missing", { status: 404 }],
    ["protected", { status: 401 }],
    ["hanging", { hang: true }],
    ["dropping the connection", { reset: true }],
    ["answered without HTTP headers", { raw: "<html>404 File Not Found</html>" }],
    ["answered with a broken header", { raw: "HTTP/1.0 200 OK\r\nbroken header\r\n\r\n" }],
  ] as const) {
    it(`reads the NS series status.html when status.js is ${name}`, async () => {
      await withPages({ "/js/status.js": statusJs, "/status.html": { body: NS_STATUS_HTML } }, async (api) => {
        const info = await api.discover();
        assert.equal(info.wifiStickSn, "600000001");
        assert.equal(info.inverterName, "NLUN0000000000000");
        assert.equal(info.model, "");
        assert.equal(info.data.currentPower, 223);
        assert.equal(info.data.dailyProduction, 0.3);
        assert.equal(info.data.totalProduction, 16726.5);
      });
    });
  }

  it("asks for a login when status.js is protected and no other page has readings", async () => {
    const asleep = statusHtml({ webdata_now_p: "" });
    for (const page of [{ status: 404 }, { body: "<html></html>" }, { body: asleep }]) {
      await withPages({ "/js/status.js": { status: 401 }, "/status.html": page }, async (api) => {
        await assert.rejects(api.discover(), UnauthorizedError);
      });
    }
  });

  it("does not wait for the other pages when the module can't be reached", async (t) => {
    // A module that is off: the connection attempt never completes.
    const connect = t.mock.method(http.globalAgent, "createConnection", () =>
      net.connect({ host: "omnik.invalid", port: 1, timeout: 50, lookup: () => {} }),
    );
    const api = new OmnikHttpApi({ address: "127.0.0.1", port: 1, timeoutMs: 50 });
    await assert.rejects(api.getData(), TimeoutError);
    assert.equal(connect.mock.callCount(), 1);
  });

  it("does not request status.html when status.js works", async () => {
    await withPages({ "/js/status.js": { body: LEGACY_BODY } }, async (api, requested) => {
      await api.getData();
      assert.deepEqual(requested, ["/js/status.js"]);
    });
  });

  it("does not request status.html when status.js says the inverter is asleep", async () => {
    await withPages({ "/js/status.js": { body: ASLEEP_BODY } }, async (api, requested) => {
      await assert.rejects(api.getData(), InverterAsleepError);
      assert.deepEqual(requested, ["/js/status.js"]);
    });
  });

  it("asks for a login when only status.html is protected", async () => {
    await withPages({ "/status.html": { status: 401 } }, async (api) => {
      await assert.rejects(api.discover(), UnauthorizedError);
    });
  });

  it("reports the status.js error when status.html is no help either", async () => {
    await withPages({}, async (api) => {
      await assert.rejects(api.discover(), UnexpectedResponseError);
    });
    await withPages({ "/status.html": { hang: true } }, async (api) => {
      await assert.rejects(api.discover(), UnexpectedResponseError);
    });
    await withPages({ "/js/status.js": { body: "" }, "/status.html": { body: "<html></html>" } }, async (api) => {
      await assert.rejects(api.discover(), ParseError);
    });
  });

  it("treats an empty power value as an inverter that is asleep", async () => {
    const body = statusHtml({ webdata_now_p: "", webdata_today_e: "", webdata_total_e: "" });
    await withPages({ "/status.html": { body } }, async (api) => {
      await assert.rejects(api.getData(), InverterAsleepError);
    });
  });

  it("reports missing totals as NaN, never as 0", async () => {
    const body = statusHtml({ webdata_today_e: "", webdata_total_e: " " });
    await withPages({ "/status.html": { body } }, async (api) => {
      const data = await api.getData();
      assert.ok(Number.isNaN(data.dailyProduction));
      assert.ok(Number.isNaN(data.totalProduction));
    });
  });

  it("does not pair without a WiFi module S/N, the inverter S/N is no substitute", async () => {
    await withPages({ "/status.html": { body: statusHtml({ cover_mid: "" }) } }, async (api) => {
      await assert.rejects(api.discover(), ParseError);
    });
  });
});

describe("OmnikHttpApi with modules that use status.json", () => {
  const JSON_PATH = "/status.json?CMD=inv_query";
  const statusJson = (values: Record<string, unknown> = {}) =>
    JSON.stringify({ g_ver: "VER:ME-111001-V1.0.6", i_sn: "", i_modle: "omnik2000tl2", i_pow_n: 1225, i_eday: "10.90", i_eall: "8674.0", ...values });

  it("reads status.json when the other pages are missing", async () => {
    await withPages({ [JSON_PATH]: { body: statusJson() } }, async (api, requested) => {
      const status = await api.readStatus();
      assert.equal(status.model, "omnik2000tl2");
      assert.equal(status.data.currentPower, 1225);
      assert.equal(status.data.dailyProduction, 10.9);
      assert.equal(status.data.totalProduction, 8674);
      assert.deepEqual(requested, ["/js/status.js", "/status.html", JSON_PATH]);
    });
  });

  it("says the WiFi module S/N is missing, so pairing can ask for it", async () => {
    await withPages({ [JSON_PATH]: { body: statusJson() } }, async (api) => {
      await assert.rejects(api.discover(), MissingWifiSnError);
    });
  });

  it("ignores the energies when today and total are both 0.0", async () => {
    await withPages({ [JSON_PATH]: { body: statusJson({ i_eday: "0.0", i_eall: "0.0" }) } }, async (api) => {
      const data = await api.getData();
      assert.equal(data.currentPower, 1225);
      assert.ok(Number.isNaN(data.dailyProduction));
      assert.ok(Number.isNaN(data.totalProduction));
    });
  });

  it("treats an empty power value as asleep and 0 W as a reading", async () => {
    await withPages({ [JSON_PATH]: { body: statusJson({ i_pow_n: "" }) } }, async (api) => {
      await assert.rejects(api.getData(), InverterAsleepError);
    });
    await withPages({ [JSON_PATH]: { body: statusJson({ i_pow_n: 0 }) } }, async (api) => {
      assert.equal((await api.getData()).currentPower, 0);
    });
  });

  it("reports the first error when the answer is not usable JSON", async () => {
    for (const body of ["<html></html>", "null", "{}", statusJson({ i_pow_n: "x" })]) {
      await withPages({ [JSON_PATH]: { body } }, async (api) => {
        await assert.rejects(api.getData(), UnexpectedResponseError);
      });
    }
  });
});
