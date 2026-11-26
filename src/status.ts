/**
 * The HTTP status page of the bridge:
 *
 *   GET  /                          the page (reads /api/status every 5 s)
 *   GET  /api/status                bridge, pairing, bridged devices with state, skipped devices with reason
 *   GET  /qr.svg                    QR code of the pairing code (only while commissioning is possible)
 *   POST /api/commissioning-window  opens a commissioning window (15 min) for one more controller
 *   GET  /health                    liveness
 *
 * The pairing codes are only given while the bridge is not commissioned or a
 * commissioning window is open.
 */
import { createServer, type Server } from 'node:http';
import type { MatterBridge } from './bridge.ts';
import type { DdsrCatalog } from './ddsr.ts';
import type { BridgeRuntime } from './runtime.ts';
import { qrSvg } from './qr.ts';

export function status(bridge: MatterBridge, runtime: BridgeRuntime, catalog: DdsrCatalog, broker: string): Record<string, unknown> {
  const p = bridge.pairing();
  return {
    broker,
    catalog: { lastRead: catalog.lastRead, lastError: catalog.lastError, devices: catalog.devices.length },
    commissioned: p.commissioned,
    commissioningOpen: p.windowOpen,
    fabrics: p.fabrics,
    pairing: p.windowOpen ? { manualPairingCode: p.manualPairingCode, qrPairingCode: p.qrPairingCode } : undefined,
    bridged: [...bridge.endpoints.values()].map((e) => ({
      key: e.fn.key, endpoint: e.endpoint.number, deviceId: e.fn.deviceId, name: e.fn.name, type: e.fn.type,
      contract: e.fn.contract, levelContract: e.fn.levelContract, batteryContract: e.fn.batteryContract,
      reachable: e.reachable, values: e.values, error: e.error, updated: e.updated, source: e.fn.source,
    })),
    skipped: runtime.plan.skipped,
    fallback: runtime.plan.fallback,
    mapping: runtime.profiles?.report ? {
      profiles: runtime.profiles.report.profiles, mappings: runtime.profiles.report.mappings.map((m) => m.name),
      rejected: runtime.profiles.report.rejected, findings: runtime.profiles.report.findings,
    } : undefined,
  };
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>DDSR Matter Bridge</title>
<style>
:root{--bg:#f6f7f9;--fg:#1d2330;--muted:#667085;--card:#fff;--line:#e4e7ec;--ok:#12805c;--bad:#b42318;--accent:#2f5bd3}
@media (prefers-color-scheme:dark){:root{--bg:#15181e;--fg:#e6e8ec;--muted:#98a2b3;--card:#1d2129;--line:#2c313c;--ok:#4cc38a;--bad:#f97066;--accent:#7aa2ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
main{max-width:980px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:8px 0 2px}h2{font-size:15px;margin:22px 0 8px}
.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px}
.pair{display:flex;gap:18px;flex-wrap:wrap;align-items:center}.pair img{background:#fff;border-radius:6px;width:200px;height:200px}
.code{font:600 22px ui-monospace,monospace;letter-spacing:1px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-weight:600;color:var(--muted);font-size:12px}
tr:last-child td{border-bottom:0}.ok{color:var(--ok)}.bad{color:var(--bad)}
button{background:var(--accent);color:#fff;border:0;border-radius:6px;padding:8px 12px;font:inherit;cursor:pointer}
.wrap{overflow-x:auto}code{font-size:12px}
</style></head><body><main>
<h1>DDSR Matter Bridge</h1><div class="muted" id="sub"></div>
<h2>Pairing</h2><div class="card" id="pairing"></div>
<h2>Bridged devices</h2><div class="wrap"><table><thead><tr><th>Name</th><th>Type</th><th>DDSR id</th><th>Reachable</th><th>State</th></tr></thead><tbody id="bridged"></tbody></table></div>
<h2>Skipped devices</h2><div class="wrap"><table><thead><tr><th>DDSR id</th><th>Name</th><th>Reason</th></tr></thead><tbody id="skipped"></tbody></table></div>
</main><script>
const esc=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function state(v){const o=[];if(v.onOff!==undefined)o.push(v.onOff?'on':'off');if(v.level!==undefined)o.push('level '+v.level);
if(v.temperature!=null)o.push((v.temperature/100).toFixed(1)+' °C');if(v.humidity!=null)o.push((v.humidity/100).toFixed(0)+' %');
if(v.contact!==undefined)o.push(v.contact?'closed':'open');if(v.occupied!==undefined)o.push(v.occupied?'occupied':'free');
if(v.illuminance!=null)o.push(Math.round(Math.pow(10,(v.illuminance-1)/10000))+' lx');if(v.battery!==undefined)o.push('battery '+Math.round(v.battery/2)+' %');return o.join(', ')||'-'}
async function openWindow(){const r=await fetch('api/commissioning-window',{method:'POST'});if(!r.ok)alert(await r.text());load()}
async function load(){const s=await (await fetch('api/status')).json();
document.getElementById('sub').textContent='Broker '+s.broker+' · catalog '+(s.catalog.lastError?'error: '+s.catalog.lastError:'read '+(s.catalog.lastRead??'-'));
const f=s.fabrics.map((x)=>esc(x.label||('vendor '+x.vendorId))).join(', ');
document.getElementById('pairing').innerHTML=(s.pairing?'<div class="pair"><img alt="QR code" src="qr.svg?'+encodeURIComponent(s.pairing.qrPairingCode)+'"><div><div class="muted">Manual pairing code</div><div class="code">'+esc(s.pairing.manualPairingCode.replace(/(\\d{4})(\\d{3})(\\d{4})/,'$1-$2-$3'))+'</div><div class="muted">'+esc(s.pairing.qrPairingCode)+'</div><p>Home app: + &rarr; Add Accessory &rarr; More options / enter code.</p></div></div>':'')
+'<p>'+(s.commissioned?'Commissioned. Controllers: '+(f||'-'):'Not commissioned.')+'</p>'
+(s.commissioned&&!s.commissioningOpen?'<button onclick="openWindow()">Open commissioning window (15 min)</button>':'');
document.getElementById('bridged').innerHTML=s.bridged.map((b)=>'<tr><td>'+esc(b.name)+'<div class="muted">endpoint '+b.endpoint+'</div></td><td>'+esc(b.type)+'</td><td><code>'+esc(b.deviceId)+'</code><div class="muted">'+esc([b.contract,b.levelContract,b.batteryContract].filter(Boolean).join(', '))+'</div><div class="muted">'+esc(b.source)+'</div></td><td class="'+(b.reachable?'ok':'bad')+'">'+(b.reachable?'yes':'no')+(b.error?'<div class="muted">'+esc(b.error)+'</div>':'')+'</td><td>'+esc(state(b.values))+'</td></tr>').join('')||'<tr><td colspan="5" class="muted">none</td></tr>';
document.getElementById('skipped').innerHTML=s.skipped.map((d)=>'<tr><td><code>'+esc(d.id)+'</code></td><td>'+esc(d.name)+'</td><td>'+esc(d.reason)+'</td></tr>').join('')||'<tr><td colspan="3" class="muted">none</td></tr>';}
load();setInterval(load,5000);
</script></body></html>`;

export function startStatusServer(port: number, bridge: MatterBridge, runtime: BridgeRuntime, catalog: DdsrCatalog, broker: string, log: (l: string) => void): Promise<Server> {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body, null, 1));
    };
    try {
      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(PAGE);
      } else if (req.method === 'GET' && path === '/health') {
        json(200, { ok: true });
      } else if (req.method === 'GET' && path === '/api/status') {
        json(200, status(bridge, runtime, catalog, broker));
      } else if (req.method === 'GET' && path === '/qr.svg') {
        const p = bridge.pairing();
        if (!p.windowOpen) { json(404, { error: 'no commissioning window is open' }); return; }
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
        res.end(qrSvg(p.qrPairingCode));
      } else if (req.method === 'POST' && path === '/api/commissioning-window') {
        await bridge.openCommissioningWindow(900);
        log('commissioning window open for 900 s');
        json(200, { ok: true, seconds: 900 });
      } else {
        json(404, { error: 'not found' });
      }
    } catch (error) {
      json(500, { error: (error as Error).message });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve(server));
  });
}
