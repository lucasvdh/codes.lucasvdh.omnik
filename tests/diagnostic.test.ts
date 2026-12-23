import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspectStatusPage, redactStatusPage } from "../lib/diagnostic";

describe("redactStatusPage", () => {
  it("removes Wi-Fi names, keys and the WAN address from the raw status.js", () => {
    const body = [
      'var cover_sta_ssid = "MyHomeWifi";',
      'var cover_ap_key="secret123";',
      'var cover_wan_ip = "203.0.113.7";',
      'var m2mMid ="1600000001";',
      'var webData="NLDN0000000000000,x,y,omnik3000tl,3000,10,20,30,,1";',
    ].join("\n");
    const redacted = redactStatusPage(body);
    assert.ok(!redacted.includes("MyHomeWifi"));
    assert.ok(!redacted.includes("secret123"));
    assert.ok(!redacted.includes("203.0.113.7"));
    assert.ok(redacted.includes('var cover_sta_ssid = "<redacted>";'));
    assert.ok(redacted.includes('"1600000001"'), "keeps the fields needed for debugging");
    assert.ok(redacted.includes("omnik3000tl"));
  });

  it("also covers single quotes and form fields in status.html", () => {
    const redacted = redactStatusPage(
      `<input name="wifi_ssid" value="MyHomeWifi"><script>var cover_sta_ssid = 'MyHomeWifi';var webdata_now_p = '219';</script>`,
    );
    assert.ok(!redacted.includes("MyHomeWifi"));
    assert.ok(redacted.includes("var webdata_now_p = '219'"));
  });

  it("removes Wi-Fi names and keys from addCfg calls (#30)", () => {
    const redacted = redactStatusPage(
      [
        "addCfg('wifi_on',0x0f070200,'enable');",
        "addCfg('sta_ssid',0x04df0200,'MyHomeWifi');",
        `addCfg("sta_key", 0x04e00200, "secret'123");`,
        "addCfg('ap_key',0x04e10200,'it\\'s secret');",
      ].join("\n"),
    );
    assert.ok(!redacted.includes("MyHomeWifi"));
    assert.ok(!redacted.includes("secret"));
    assert.ok(redacted.includes("addCfg('sta_ssid',0x04df0200,\"<redacted>\");"));
    assert.ok(redacted.includes("addCfg('wifi_on',0x0f070200,'enable');"));
  });
});

describe("inspectStatusPage", () => {
  const respond = (body: string, statusCode = 200) => ({ statusCode, body, contentType: "text/html" });

  it("reports the readings and WiFi module details from status.html (#30)", () => {
    const body =
      `<html>${"<p>filler</p>".repeat(400)}<script>` +
      'var webdata_sn = "NLDN0000000000000";var webdata_now_p = "219";var webdata_today_e = "0.23";' +
      'var webdata_total_e = "6454.5";var cover_mid = "600000001";var cover_ver = "ME_08_0102_2.03";' +
      'var cover_sta_ssid = "MyHomeWifi";var cover_sta_mac = "AABBCC000001";</script></html>';
    const snapshot = inspectStatusPage("/status.html", "no-auth", respond(body));
    assert.equal(snapshot.webDataSource, "webdata_*");
    assert.equal(snapshot.wifiStickSn, "600000001");
    assert.equal(snapshot.wifiFirmware, "ME_08_0102_2.03");
    assert.deepEqual(snapshot.parsed, { currentPower: 219, dailyProduction: 0.23, totalProduction: 6454.5 });
    assert.ok(snapshot.bodyPreview.includes("webdata_now_p"), "the preview reaches the variables");
    assert.ok(!snapshot.bodyPreview.includes("MyHomeWifi"));
  });

  it("keeps the body of an unknown status.html", () => {
    const snapshot = inspectStatusPage("/status.html", "no-auth", respond("<html>other firmware</html>"));
    assert.equal(snapshot.webDataSource, "none");
    assert.equal(snapshot.parseResult, "not-attempted");
    assert.ok(snapshot.bodyPreview.includes("other firmware"));
  });

  it("reports the readings from status.json and hides Wi-Fi details", () => {
    const body = '{"g_ver":"VER:ME-111001","sta_ssid":"MyHomeWifi","i_pow_n":1225,"i_eday":"10.90","i_eall":"8674.0"}';
    const snapshot = inspectStatusPage("/status.json?CMD=inv_query", "no-auth", respond(body));
    assert.equal(snapshot.webDataSource, "i_*");
    assert.deepEqual(snapshot.parsed, { currentPower: 1225, dailyProduction: 10.9, totalProduction: 8674 });
    assert.ok(!snapshot.bodyPreview.includes("MyHomeWifi"));
  });

  it("still reads status.js", () => {
    const body = 'var m2mMid ="1600000001";var webData="NLDN0000000000000,a,b,omnik3000tl,3000,1520,1234,98765,,2";';
    const snapshot = inspectStatusPage("/js/status.js", "no-auth", respond(body));
    assert.equal(snapshot.wifiStickSn, "1600000001");
    assert.equal(snapshot.webDataSource, "webData");
    assert.deepEqual(snapshot.parsed, { currentPower: 1520, dailyProduction: 12.34, totalProduction: 9876.5 });
  });
});
