import Fastify from "fastify";
import type { Application } from "./application.js";
import { AppError } from "./errors.js";

function page(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Zotero Summary</title><style>
:root{font-family:Inter,ui-sans-serif,system-ui,sans-serif;color:#17212b;background:#eef2f4}*{box-sizing:border-box}body{margin:0}button,input{font:inherit}header{background:#202a33;color:white;padding:14px 18px;border-bottom:3px solid #16877b}header h1{margin:0;font-size:20px}.bar{display:flex;gap:8px;padding:10px;background:white;border-bottom:1px solid #ccd4d9;flex-wrap:wrap}.bar input{flex:1;min-width:220px;padding:8px 10px;border:1px solid #aeb8bf;border-radius:5px}.bar button{padding:8px 11px;border:1px solid #aeb8bf;border-radius:5px;background:#f8fafb;cursor:pointer}.bar button:hover{background:#e8f1f4}.bar button:disabled{opacity:.55;cursor:wait}.status{padding:8px 18px;color:#52616c;background:#f7f9fa;border-bottom:1px solid #dce2e6}.layout{display:grid;grid-template-columns:minmax(340px,42%) 1fr;height:calc(100vh - 126px);min-height:480px}aside,main{padding:12px;overflow:auto}aside{background:white;border-right:1px solid #c4cdd2}.tree,.tree ul{list-style:none;margin:0;padding:0}.tree ul{margin-left:15px;border-left:1px solid #dce3e7;padding-left:7px}.tree-row{display:flex;align-items:center;min-height:32px;border-radius:5px}.tree-row:hover{background:#edf5f6}.toggle{width:27px;height:27px;border:0;background:transparent;color:#52616c;cursor:pointer;padding:0;font-size:15px}.toggle.empty{visibility:hidden}.collection-node{display:flex;align-items:center;gap:6px;min-width:0;flex:1;border:0;background:transparent;text-align:left;padding:5px 5px 5px 1px;cursor:pointer}.collection-node.selected{font-weight:650;color:#096c63}.node-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.badge{font-size:10px;padding:2px 5px;border-radius:999px;background:#e8edf0;white-space:nowrap}.current{background:#dff3e8;color:#17643d}.stale,.offline-unverified{background:#fff1d8;color:#7a530b}.blocked{background:#f8dfdd;color:#8b3029}.orphaned{background:#e8e4ef;color:#644b78}.path{color:#687680;font-size:13px}.summary-grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.item-list li{margin-bottom:10px}.muted{color:#687680}.error{color:#8b3029}@media(max-width:800px){.layout{grid-template-columns:1fr;height:auto}.layout aside{max-height:48vh;border-right:0;border-bottom:1px solid #c4cdd2}.summary-grid{grid-template-columns:1fr}}
</style></head><body><header><h1>Zotero Summary</h1></header><div class="bar"><input id="search" placeholder="Filter collections"><button id="expand">Expand all</button><button id="collapse">Collapse all</button><button id="refresh">Refresh</button><button id="sync">Sync Zotero</button></div><div id="status" class="status">Loading portable vault…</div><div class="layout"><aside id="tree" aria-label="Zotero collection tree"></aside><main id="detail"><p>Select a collection.</p></main></div>
<script>
const state={data:null,expanded:new Set(),selected:null};const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
async function api(path,options){const r=await fetch(path,options);const b=await r.json();if(!r.ok||b.ok===false)throw new Error(b.error?.message||b.message||'Request failed');return b}
function flatten(nodes,out=[]){for(const n of nodes||[]){out.push(n);flatten(n.children,out)}return out}
function filterTree(nodes,q){return(nodes||[]).map(n=>{const children=filterTree(n.children,q);const match=!q||n.name.toLowerCase().includes(q)||n.path.join(' ').toLowerCase().includes(q);return match||children.length?{...n,children,searchOpen:Boolean(q&&children.length)}:null}).filter(Boolean)}
function branch(n){const has=n.children&&n.children.length;const open=n.searchOpen||state.expanded.has(n.collectionKey);return '<li role="treeitem" aria-expanded="'+(has?String(open):'false')+'"><div class="tree-row"><button class="toggle '+(has?'':'empty')+'" data-toggle="'+esc(n.collectionKey)+'" aria-label="'+(open?'Collapse ':'Expand ')+esc(n.name)+'">'+(open?'▾':'▸')+'</button><button class="collection-node '+(state.selected===n.collectionKey?'selected':'')+'" data-key="'+esc(n.collectionKey)+'"><span class="node-name">'+esc(n.name)+'</span><span class="badge '+esc(n.freshness)+'">'+esc(n.freshness)+'</span></button></div>'+(has&&open?'<ul role="group">'+n.children.map(branch).join('')+'</ul>':'')+'</li>'}
function render(){const q=document.querySelector('#search').value.trim().toLowerCase();const nodes=filterTree(state.data?.tree||[],q);document.querySelector('#tree').innerHTML=nodes.length?'<ul class="tree" role="tree">'+nodes.map(branch).join('')+'</ul>':'<p class="muted">No matching collections.</p>'}
async function show(key){state.selected=key;render();const b=await api('/api/v1/context/'+encodeURIComponent(key)+'?includeItems=true&includeChildren=true&maxItems=200');const s=b.summary?.summary;const childList=b.children.length?'<ul>'+b.children.map(c=>'<li>'+esc(c.name)+' <span class="badge '+esc(c.freshness)+'">'+esc(c.freshness)+'</span></li>').join('')+'</ul>':'<p class="muted">No child collections.</p>';document.querySelector('#detail').innerHTML='<h2>'+esc(b.collection.name)+'</h2><div class="path">'+esc(b.collection.path.join(' / '))+'</div><p><span class="badge '+esc(b.freshness)+'">'+esc(b.freshness)+'</span> '+esc((b.reasons||[]).join(', '))+'</p>'+(s?'<h3>Summary</h3><p>'+esc(s.oneParagraphSummary)+'</p><div class="summary-grid"><section><h3>Main themes</h3><ul>'+s.mainThemes.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul></section><section><h3>Open questions</h3><ul>'+s.openQuestions.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul></section></div>':'<p class="muted">No current summary.</p>')+'<h3>Child collections ('+b.children.length+')</h3>'+childList+'<h3>Direct items ('+b.totalDirectItems+')</h3>'+(b.truncated?'<p class="muted">Showing the first '+b.directItems.length+' items.</p>':'')+'<ul class="item-list">'+b.directItems.map(i=>'<li><strong>'+esc(i.title||'(untitled)')+'</strong><br><span class="muted">'+esc(i.abstract||'No abstract')+'</span></li>').join('')+'</ul>'}
async function load(runSync=false){const syncButton=document.querySelector('#sync');try{syncButton.disabled=runSync;if(runSync){document.querySelector('#status').textContent='Synchronizing with Zotero…';await api('/api/v1/sync',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})}const status=await api('/api/v1/status');if(!status.libraries.length){document.querySelector('#status').textContent='No synchronized library. Use Sync Zotero to create the mirror.';state.data=null;render();return}state.data=await api('/api/v1/tree?includeItems=false');const summaryStatus=await api('/api/v1/summaries/status');const c=summaryStatus.counts||{};document.querySelector('#status').textContent=status.libraries.map(x=>x.identity+' · '+x.verificationState).join(' | ')+' · current '+(c.current||0)+' · stale '+(c.stale||0)+' · blocked '+(c.blocked||0)+' · orphaned '+(c.orphaned||0);if(!state.expanded.size)for(const root of state.data.tree||[])state.expanded.add(root.collectionKey);render()}catch(e){document.querySelector('#status').innerHTML='<span class="error">'+esc(e.message)+'</span>'}finally{syncButton.disabled=false}}
document.querySelector('#tree').onclick=e=>{const toggle=e.target.closest('[data-toggle]');if(toggle){const key=toggle.dataset.toggle;state.expanded.has(key)?state.expanded.delete(key):state.expanded.add(key);render();return}const node=e.target.closest('[data-key]');if(node)show(node.dataset.key)};
document.querySelector('#search').oninput=render;document.querySelector('#expand').onclick=()=>{for(const n of flatten(state.data?.tree||[]))state.expanded.add(n.collectionKey);render()};document.querySelector('#collapse').onclick=()=>{state.expanded.clear();render()};document.querySelector('#refresh').onclick=()=>load(false);document.querySelector('#sync').onclick=()=>load(true);load(false);
</script></body></html>`;
}

export function buildServer(app: Application) {
  const server = Fastify({ logger: false });
  server.addHook("onRequest", async (request) => {
    const origin = request.headers.origin;
    if (!origin) return;
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      throw new AppError("conflict", "Invalid browser Origin header");
    }
    if (!request.headers.host || originHost !== request.headers.host)
      throw new AppError("conflict", "Cross-origin browser requests are not allowed", { origin });
  });
  server.setErrorHandler((error, _request, reply) => {
    const appError =
      error instanceof AppError
        ? error
        : new AppError("internal-error", error instanceof Error ? error.message : String(error));
    reply
      .status(
        appError.code === "not-found" ? 404 : appError.code === "zotero-unavailable" ? 503 : 409,
      )
      .send(appError.json());
  });
  server.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(page()));
  server.get("/api/v1/status", async () => app.status());
  server.get("/api/v1/libraries", async () => ({
    schemaVersion: "1.0",
    ok: true,
    libraries: app.index.libraries(),
  }));
  server.get<{ Querystring: { library?: string; root?: string; includeItems?: string } }>(
    "/api/v1/tree",
    async (request) =>
      app.tree(request.query.library, request.query.root, request.query.includeItems !== "false"),
  );
  server.get<{ Params: { key: string }; Querystring: { library?: string } }>(
    "/api/v1/collections/:key",
    async (request) => app.collection(request.params.key, request.query.library),
  );
  server.get<{ Querystring: { q?: string; library?: string; type?: string } }>(
    "/api/v1/items/search",
    async (request) =>
      app.searchItems(request.query.q ?? "", {
        ...(request.query.library ? { libraryIdentity: request.query.library } : {}),
        ...(request.query.type ? { itemType: request.query.type } : {}),
      }),
  );
  server.get<{ Params: { key: string }; Querystring: { library?: string; revision?: string } }>(
    "/api/v1/summaries/:key",
    async (request) =>
      app.summary(request.params.key, request.query.library, request.query.revision),
  );
  server.get<{ Querystring: { library?: string; root?: string } }>(
    "/api/v1/summaries/status",
    async (request) => app.summaryStatus(request.query.library, request.query.root),
  );
  server.post<{
    Params: { key: string };
    Body: {
      libraryIdentity?: string;
      result: unknown;
      dryRun?: boolean;
      validationToken?: string;
      idempotencyKey?: string;
    };
  }>("/api/v1/summaries/:key", async (request) =>
    app.writeSummary({
      ...(request.body.libraryIdentity ? { libraryIdentity: request.body.libraryIdentity } : {}),
      collectionKey: request.params.key,
      result: request.body.result,
      dryRun: request.body.dryRun === true,
      ...(request.body.validationToken ? { validationToken: request.body.validationToken } : {}),
      ...(request.body.idempotencyKey ? { idempotencyKey: request.body.idempotencyKey } : {}),
    }),
  );
  server.get<{
    Params: { key: string };
    Querystring: {
      library?: string;
      includeItems?: string;
      includeChildren?: string;
      maxItems?: string;
    };
  }>("/api/v1/context/:key", async (request) =>
    app.context(request.params.key, {
      ...(request.query.library ? { libraryIdentity: request.query.library } : {}),
      includeItems: request.query.includeItems !== "false",
      includeChildren: request.query.includeChildren !== "false",
      maxItems: Number(request.query.maxItems ?? 50),
    }),
  );
  server.post<{ Body: { full?: boolean; libraryIdentity?: string } }>(
    "/api/v1/sync",
    async (request) => app.syncRun(request.body ?? {}),
  );
  server.get("/api/v1/runs", async () => app.orchestrator.listRuns());
  server.post<{
    Body: {
      libraryIdentity?: string;
      mode?: "incremental" | "full";
      rootCollectionKey?: string;
      dryRun?: boolean;
    };
  }>("/api/v1/runs", async (request) =>
    app.orchestrator.createRun({
      libraryIdentity: app.resolveLibrary(request.body.libraryIdentity),
      ...(request.body.mode ? { mode: request.body.mode } : {}),
      ...(request.body.rootCollectionKey
        ? { rootCollectionKey: request.body.rootCollectionKey }
        : {}),
      ...(request.body.dryRun !== undefined ? { dryRun: request.body.dryRun } : {}),
    }),
  );
  server.get<{ Params: { id: string } }>("/api/v1/runs/:id", async (request) =>
    app.orchestrator.getRun(request.params.id),
  );
  server.post<{ Body: { runID: string; workerID: string; leaseSeconds?: number } }>(
    "/api/v1/jobs/next",
    async (request) => app.orchestrator.nextJob(request.body),
  );
  server.post<{ Body: { runID: string; workerID: string; limit?: number; leaseSeconds?: number } }>(
    "/api/v1/jobs/next-batch",
    async (request) => app.orchestrator.nextJobs(request.body),
  );
  server.post<{
    Body: {
      runID: string;
      results: Array<{
        jobID: string;
        leaseToken: string;
        result: unknown;
        idempotencyKey?: string;
      }>;
      dryRun?: boolean;
    };
  }>("/api/v1/jobs/submit-batch", async (request) =>
    app.submitJobBatch(request.body.runID, {
      results: request.body.results,
      dryRun: request.body.dryRun === true,
    }),
  );
  server.post<{ Params: { id: string }; Body: { leaseToken: string; leaseSeconds?: number } }>(
    "/api/v1/jobs/:id/renew",
    async (request) =>
      app.orchestrator.renew(request.params.id, request.body.leaseToken, request.body.leaseSeconds),
  );
  server.post<{
    Params: { id: string };
    Body: { leaseToken: string; result: unknown; dryRun?: boolean; idempotencyKey?: string };
  }>("/api/v1/jobs/:id/result", async (request) => app.submitJob(request.params.id, request.body));
  server.post<{
    Params: { id: string };
    Body: { leaseToken: string; reason: string; message?: string; retryable?: boolean };
  }>("/api/v1/jobs/:id/fail", async (request) =>
    app.orchestrator.fail(request.params.id, request.body.leaseToken, request.body),
  );
  server.post<{ Params: { id: string }; Body: { leaseToken: string } }>(
    "/api/v1/jobs/:id/release",
    async (request) => app.orchestrator.release(request.params.id, request.body.leaseToken),
  );
  return server;
}

export async function startServer(
  app: Application,
  options: { host?: string; port?: number } = {},
) {
  const server = buildServer(app);
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1")
    throw new AppError("invalid-arguments", "First release only permits loopback web binding", {
      host,
    });
  await server.listen({ host, port: options.port ?? 32119 });
  return server;
}
