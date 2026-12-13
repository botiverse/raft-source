/**
 * The one inline script in index.html. It runs before the first paint, so the
 * prerendered boot shell (docs/frontend/boot-shell.md) shows in the right
 * mode and theme, or not at all. Inline rather than /app-theme-bootstrap.js:
 * an external script in <head> holds the first paint for a round trip.
 *
 * Every Web host's CSP allows exactly this script by its hash
 * (bootInlineScriptCspSource); tests/bootShell.test.ts fails when the script
 * and a host disagree.
 */

import { COLUMN_BOUNDS } from "../lib/panelBounds";
import { BOOT_FETCHES_GLOBAL } from "./bootPrefetch";
import { FORCE_FULL_APP_BOOT_KEY, FORCE_FULL_APP_QUERY_PARAM } from "./bootRouteDecision";
import { LATEST_PAGE_QUERY } from "../store/channelPageQuery";
import { DM_LIST_PATH } from "../store/dmListQuery";
import { LOCALE_CATALOGS_ELEMENT_ID } from "../i18n/messages/catalogParts";

/** serverTheme.ts's SERVER_THEME_STORAGE_PREFIX; kept literal so the Vite config can load this file (tests compare them). */
export const BOOT_SERVER_THEME_STORAGE_PREFIX = "raft:server-theme:v1:";

/**
 * After the theme bootstrap. The shell is a signed-in server's frame: without
 * a stored session, off a server page, or in a host-shell embed (the App's
 * WebView: BOOT_HOST_SHELL_EMBED), it stays hidden (`boot-off`). A
 * canonical Artifact link (`/artifacts/<id>`, `/v/<n>`), signed in or not,
 * shows its own frame instead, "Loading Artifact" in the reader's language
 * (`boot-artifact`, `data-boot-locale`), without the page's header row in a
 * host-shell embed (`boot-embedded`: the App draws its own, or a row of
 * another shape). A
 * thread link shows its column (`boot-thread`); a server's root opens on a
 * phone's Home (`boot-home`). The sidebar and thread
 * columns take the widths the person dragged them to (`--boot-sidebar-width`,
 * `--boot-thread-width`, read and clamped as columnWidthStore does), so the
 * frame does not jump when React takes over. The server in the URL wears its
 * cached theme, as applyBootServerTheme does later, and a conversation link
 * sends the first screen's reads (BOOT_PREFETCH_STATEMENT).
 */
/** One column's remembered width onto <html> as `name`: its own key, else an earlier build's, clamped; nothing when none is stored. */
function bootWidthStatement(column: "sidebar" | "thread", name: string): string {
  const { storageKey, legacyStorageKeys, min, max } = COLUMN_BOUNDS[column];
  return `try{for(var w=${JSON.stringify([storageKey, ...legacyStorageKeys])},j=0;j<w.length;j++){var r=s.getItem(w[j]);`
    + `if(r===null||r.trim()===""||!isFinite(r))continue;`
    + `d.style.setProperty(${JSON.stringify(name)},Math.round(Math.max(${min},Math.min(${max},+r)))+"px");break}}catch(e){}`;
}

/**
 * `displayLocaleMatchRules()` of @botiverse/raft-shared ([language, script,
 * locale]), literal for the same reason as the prefix above; a test compares.
 */
export const BOOT_LOCALE_RULES: ReadonlyArray<readonly [string, string | null, string]> = [
  ["en", null, "en"],
  ["es", null, "es"],
  ["pt", null, "pt-br"],
  ["ru", null, "ru"],
  ["ko", null, "ko"],
  ["ja", null, "ja"],
  ["zh", "hans", "zh-cn"],
  ["zh", "hant", "zh-tw"],
];

/** locale.ts's DISPLAY_LOCALE_STORAGE_KEY, literal as above (tests compare them). */
export const BOOT_LOCALE_STORAGE_KEY = "slock.displayLanguage";

/**
 * The display locale the app will start in (locale.ts resolveInitialLocale:
 * `?lang=`, then the stored choice, then the browser's languages, else en),
 * onto <html data-boot-locale>, for the prerendered words that depend on it.
 * `mt` is raft-shared's matchDisplayLocale over BOOT_LOCALE_RULES. Uses `d`,
 * `s` (localStorage or null) from the script around it; tests check parity.
 */
export const BOOT_LOCALE_STATEMENT = String.raw`var R=${JSON.stringify(BOOT_LOCALE_RULES)},lc=null,lg=[],q=null,x=null,j,en=0;
function mt(t){var a=String(t==null?"":t).trim().toLowerCase().split("-"),g=a[0],sc=null,f=null,i,r;
if(!/^[a-z]{2,3}$/.test(g))return null;for(i=1;i<a.length;i++)if(!/^[a-z0-9]{1,8}$/.test(a[i]))return null;
if(g==="zh"){for(i=1;i<a.length;i++)if(/^[a-z]{4}$/.test(a[i])){sc=a[i];break}
if(!sc){sc="hans";for(i=1;i<a.length;i++)if(/^([a-z]{2}|\d{3})$/.test(a[i])){if(/^(tw|hk|mo)$/.test(a[i]))sc="hant";break}}}
for(i=0;i<R.length;i++){r=R[i];if(r[0]!==g)continue;if(r[1]===null||r[1]===sc)return r[2];if(!f)f=r[2]}return f}
try{lg=navigator.languages||[]}catch(e){}
try{q=new URLSearchParams(location.search).get("lang")}catch(e){}q=q&&q.trim();
if(q==="system"){for(j=0;j<lg.length;j++){x=mt(lg[j]);if(!x)continue;if(x==="en"){en=1;continue}if(!en||x.indexOf("zh")===0){lc=x;break}}lc=lc||"en"}
else if(q)lc=mt(q)||"en";
if(!lc){try{x=s&&s.getItem(${JSON.stringify(BOOT_LOCALE_STORAGE_KEY)})}catch(e){x=null}for(j=0;j<R.length;j++)if(R[j][2]===x)lc=x}
if(!lc)for(j=0;j<lg.length;j++){x=mt(String(lg[j]).replace(/_/g,"-"));if(x){lc=x;break}}
d.setAttribute("data-boot-locale",lc||"en");`;

/**
 * embed.ts's supported `embed` value, literal as above (tests compare them). A
 * host-shell embed (`?embed=raft-settings-v1`, any `shell` but `web`) shows one
 * surface inside the App's own chrome, so the app's frame never paints there
 * (`boot-off`).
 */
export const BOOT_HOST_SHELL_EMBED = "raft-settings-v1";

/** The `<script type="application/json">` the build writes with each locale's catalog parts (scripts/bootShellPlugin.ts, i18n/messages/catalogParts.ts). */
export const BOOT_LOCALE_CATALOGS_ID = LOCALE_CATALOGS_ELEMENT_ID;

/** Display locales whose catalog is complete (i18n/messages/index.ts COMPLETE_LOCALES; a test compares): the others load en too. */
export const BOOT_COMPLETE_LOCALES = ["en", "zh-cn"] as const;

/**
 * The boot locale's catalog chunks (the first part of each: the ids the first
 * download names, i18n/messages/catalogParts.ts; the rest is under another key
 * of the map, which this ignores), asked for with modulepreload as soon as
 * the page is parsed, in parallel with the app's own files: its own, and en
 * under a partial locale. The chunk URLs change with every build, so they are
 * not in this script (its text is fixed: the CSP allows it by hash) but in the
 * build's JSON map, which no browser runs. Runs on every page: the app holds
 * its first render until these are in (i18n/preloadLocaleMessages.ts).
 */
export const BOOT_CATALOG_PRELOAD_STATEMENT = String.raw`try{var C=JSON.parse(document.getElementById(${JSON.stringify(BOOT_LOCALE_CATALOGS_ID)}).textContent||"{}"),L=lc||"en",W=[C[L]];
if(${JSON.stringify(BOOT_COMPLETE_LOCALES)}.indexOf(L)<0)W.push(C.en);
if(s&&s.getItem("slock_access_token")&&(/^\/s\/[^/]+\/(?:tasks|activity|inbox|threads|artifacts|saved|computers|members)(?:\/|$)/.test(p)||/[?&]thread=/.test(location.search))){W.push(C[L+":boot"]);if(${JSON.stringify(BOOT_COMPLETE_LOCALES)}.indexOf(L)<0)W.push(C["en:boot"])}
for(j=0;j<W.length;j++){if(typeof W[j]!=="string"||!/^\/assets\/[^"<>]+\.js$/.test(W[j]))continue;x=document.createElement("link");x.rel="modulepreload";x.crossOrigin="";x.href=W[j];document.head.appendChild(x)}}catch(e){}`;

/** The `<script type="application/json">` the build writes with the sign-in page's files (scripts/bootShellPlugin.ts signInPreloadFiles). */
export const BOOT_SIGN_IN_FILES_ID = "raft-boot-sign-in";

/** The `<script type="application/json">` the build writes with `{ full, publicArtifact }` entry preload files (scripts/bootShellPlugin.ts entryPreloadFiles). */
export const BOOT_ENTRY_FILES_ID = "raft-boot-entries";

/** Global slot where the inline boot script stashes an anonymous public Artifact view prefetch for publicArtifactApi.ts. */
export const BOOT_PUBLIC_ARTIFACT_GLOBAL = "__raftBootPublicArtifact";

/**
 * Modulepreloads the entry chunk (`fullAppEntry` or `publicArtifactEntry`) and
 * its static imports right in `<head>`, in parallel with `index.js`, so signed-in
 * loads pay zero extra waterfall hop and anonymous `/artifacts/:id` loads only
 * fetch the lightweight public Artifact entry. Uses `am`, `isAnonArt` from the script around it.
 */
export const BOOT_ENTRY_PRELOAD_STATEMENT = String.raw`try{var E=JSON.parse(document.getElementById(${JSON.stringify(BOOT_ENTRY_FILES_ID)}).textContent||"null"),EW=E&&(isAnonArt?E.publicArtifact:E.full);
if(EW)for(j=0;j<EW.length;j++){if(typeof EW[j]!=="string"||!/^\/assets\/[^"<>]+\.js$/.test(EW[j]))continue;x=document.createElement("link");x.rel="modulepreload";x.crossOrigin="";x.href=EW[j];document.head.appendChild(x)}}catch(e){}`;

/** pages/landingPages.ts LANDING_QUERY_PARAMS, literal (a test compares them): a link with one opens its landing page, not sign-in. */
export const BOOT_SIGN_IN_SKIP_PARAMS = [
  "reset", "revoke_device_login", "second_factor_recovery", "cancel_second_factor_recovery",
  "cancel_account_deletion", "invite", "verify", "auth_callback",
] as const;

/** pages/landingPages.ts SIGN_IN_PATHS, literal (a test compares them). */
export const BOOT_SIGN_IN_PATHS = ["/", "/login"] as const;

/**
 * A load with no stored session at an address whose page is sign-in
 * (BOOT_SIGN_IN_PATHS, with none of the landing pages' query parameters):
 * its chunks (the build's list) are asked for with modulepreload now, in
 * parallel with the app's own files, not once main.tsx runs. The same rule as
 * pages/landingPages.ts startsSignInPageEarly. Its words are in the first
 * part, preloaded above (catalogParts.ts FIRST_PART_PAGES). Nothing waits for
 * it. Uses `p`, `s` from the script around it.
 */
export const BOOT_SIGN_IN_PRELOAD_STATEMENT = String.raw`if(${JSON.stringify(BOOT_SIGN_IN_PATHS)}.indexOf(p.replace(/(.)\/+$/,"$1"))>=0&&!(s&&s.getItem("slock_access_token"))&&!/[?&](${BOOT_SIGN_IN_SKIP_PARAMS.join("|")})(=|&|$)/.test(location.search))try{W=JSON.parse(document.getElementById(${JSON.stringify(BOOT_SIGN_IN_FILES_ID)}).textContent||"[]");
for(j=0;j<W.length;j++){if(typeof W[j]!=="string"||!/^\/assets\/[^"<>]+\.js$/.test(W[j]))continue;x=document.createElement("link");x.rel="modulepreload";x.crossOrigin="";x.href=W[j];document.head.appendChild(x)}}catch(e){}`;

/** The `<script type="application/json">` the build writes with what the boot prefetch needs (scripts/bootShellPlugin.ts: the API base and this build's version). */
export const BOOT_PREFETCH_CONFIG_ID = "raft-boot-prefetch";

/** Query param fallback when sessionStorage is unavailable (bootRouteDecision.ts FORCE_FULL_APP_QUERY_PARAM). */
export const BOOT_FORCE_FULL_APP_QUERY_PARAM = FORCE_FULL_APP_QUERY_PARAM;

/**
 * Early signed-out public Artifact view prefetch at T=0ms (before JS finishes
 * downloading), consumed once by `publicArtifactView` (`apps/artifacts/publicArtifactApi.ts`).
 * Sends no Authorization, cookies (`credentials: "omit"`), or X-Server-Id.
 */
export const BOOT_PUBLIC_ARTIFACT_PREFETCH_STATEMENT = String.raw`if(isAnonArt)try{var PP=JSON.parse(document.getElementById(${JSON.stringify(BOOT_PREFETCH_CONFIG_ID)}).textContent||"null");
if(PP&&typeof PP.api==="string"&&/^(https?:\/\/[^/?#]+)?\/api$/.test(PP.api)&&typeof fetch==="function"){
var PA=PP.api.charAt(0)==="/"?location.origin+PP.api:PP.api,PR=decodeURIComponent(am[1]),PU=PA+"/public/artifacts/"+encodeURIComponent(PR),PH={"Accept":"application/json, text/plain, */*"};
if(typeof PP.version==="string"&&PP.version)PH["X-Raft-Client-Version"]=PP.version;
window[${JSON.stringify(BOOT_PUBLIC_ARTIFACT_GLOBAL)}]={rawId:PR,url:PU,promise:fetch(PU,{credentials:"omit",headers:PH})}}}catch(e){}`;


/** rootConversation.ts's ROOT_CONVERSATION_STORAGE_PREFIX and ROOT_REDIRECT_MEDIA_QUERY, literal as above (tests compare them). */
export const BOOT_ROOT_CONVERSATION_PREFIX = "raft:root-conversation:v1:";
export const BOOT_ROOT_REDIRECT_MEDIA_QUERY = "(min-width: 768px)";

/** messageTimelineShared.ts's scroll memory key for a conversation, literal as above (tests compare them). */
export const BOOT_SCROLL_MEMORY_PREFIX = "slock.scroll-memory.v1.channel:";

/** Non-home page storage keys mirrored from their modules (tests compare parity). */
export const BOOT_TASKS_TAB_PREFIX = "raft.tasks.tab.";
export const BOOT_TASKS_VIEW_MODE_KEY = "slock.tasks.viewMode";
export const BOOT_ACTIVITY_FILTER_PREFIX = "raft.activity.filter.";
export const BOOT_ARTIFACTS_PREFS_KEY = "raft:artifacts:dashboard:v1";
export const BOOT_ARTIFACTS_FILTERS_PREFIX = "raft:artifacts:filters:v1:";

/**
 * The first screen's reads, sent while the page is still downloading the
 * app's code (docs/frontend/boot-requests.md, "From the HTML"): on a
 * conversation link (`/s/<slug>/channel|dm/<id>`), a server root (`/s/<slug>`),
 * or a non-home core page (`/s/<slug>/(tasks|activity|inbox|threads|artifacts|
 * computers|members|saved)`) with a stored token that hasn't expired, the
 * signed-in check and the server list, and, for the server the URL names, the
 * page's primary reads alongside the channel and DM lists, sidebar order and
 * members. The server's id comes from the device (the theme cache keeps it
 * beside the slug); without it, from the server list this script just asked
 * for, and the list then carries that wait as `w` (a promise that settles once
 * the server's reads went out, or it is known they won't), so a server read
 * the app asks for meanwhile waits for it instead of racing it
 * (bootPrefetch.ts, bootServerWait). Each request goes out with the headers
 * the API client would send (client.ts), so the client can take its answer
 * instead of asking again (boot/bootPrefetch.ts compares them; any difference,
 * an error or a 401 and it asks itself). Nothing here reads an answer but the
 * server list, and only for the id; nothing is stored.
 *
 * Not on a thread or message link, nor where the conversation remembers a
 * scroll position, for the messages: the app opens another window there
 * (preloadServerRoute). Not in Raft Desktop, which loads its own page.
 *
 * The server's root (`/s/<slug>`) counts as a link to the conversation it last
 * landed on (store/rootConversation.ts, kept per person and server), where the
 * root redirects (the width DefaultRoute redirects at) and only when the theme
 * cache names the server: otherwise nothing is sent, as before. A guess: the
 * app takes these answers only if the channel list lands it there.
 *
 * Uses `d`, `s`, `p`, `slug` and `sid` (the server id from the theme cache, or
 * null) from the script around it.
 */
export const BOOT_PREFETCH_STATEMENT = String.raw`try{var P=JSON.parse(document.getElementById(${JSON.stringify(BOOT_PREFETCH_CONFIG_ID)}).textContent||"null"),
c=/^\/s\/[^/]+(?:\/(?:channel|dm)\/([0-9A-Za-z_-]+))?\/?$/.exec(p),
b=/^\/s\/[^/]+\/(tasks|activity|inbox|threads|artifacts|computers|members|saved)(?:\/|$)/.exec(p),
t=s.getItem("slock_access_token"),y=null,o=null,r=null,H,Q,A,F,S,G;
G=function(q){try{return matchMedia(q).matches}catch(e){return false}};
try{y=JSON.parse(atob(t.split(".")[1].replace(/-/g,"+").replace(/_/g,"/")))}catch(e){}
if(c)o=c[1]||(sid&&y&&typeof y.sub==="string"&&G(${JSON.stringify(BOOT_ROOT_REDIRECT_MEDIA_QUERY)})?s.getItem(${JSON.stringify(BOOT_ROOT_CONVERSATION_PREFIX)}+y.sub+":"+sid):null);
else if(b)r=b[1];
if(P&&((o&&/^[0-9A-Za-z_-]+$/.test(o))||r)&&t&&typeof P.api==="string"&&/^(https?:\/\/[^/?#]+)?\/api$/.test(P.api)&&typeof P.version==="string"&&typeof fetch==="function"
&&!window.raftDesktop&&!/[?&]auth_callback(=|&|$)/.test(location.search)){
if(!(y&&typeof y.exp==="number"&&isFinite(y.exp)&&y.exp*1000-30000<=Date.now())){
A=P.api.charAt(0)==="/"?location.origin+P.api:P.api;Q=window[${JSON.stringify(BOOT_FETCHES_GLOBAL)}]=[];
H={"Accept":"application/json, text/plain, */*","Authorization":"Bearer "+t,
"X-Raft-Client-Platform":navigator.standalone===true||G("(display-mode: standalone)")||G("(display-mode: window-controls-overlay)")?"pwa":"browser",
"X-Raft-Client-Version":P.version,
"X-Raft-Media-Capabilities":"signed_thumbnails_v1"};
F=function(u,i,x){var h={},k,n=new Uint8Array(24),r="",e;for(k in H)h[k]=H[k];if(i)h["X-Server-Id"]=i;for(k in x)h[k]=x[k];
crypto.getRandomValues(n);for(k=0;k<24;k++)r+=(n[k]<16?"0":"")+n[k].toString(16);h.traceparent="00-"+r.slice(0,32)+"-"+r.slice(32)+"-00";
e={u:A+u,h:h,t:Date.now(),p:fetch(A+u,{headers:h})};e.p.then(function(z){e.d=Date.now();if(z&&z.ok)e.b=z.text().catch(function(){return null})},function(){e.d=Date.now()});Q.push(e);return e};
S=function(i){var v=null,ds,sp,hasF,vm,tb,sr,af,ap,ed;if(typeof i!=="string"||!/^[0-9a-f-]{36}$/i.test(i))return;
if(o){
F("/channels/"+o,i,{"X-Raft-Fetch-Reason":"preload"});
try{v=sessionStorage.getItem(${JSON.stringify(BOOT_SCROLL_MEMORY_PREFIX)}+o)}catch(e){}
if(v===null&&!/[?&](thread|msg)(=|&|$)/.test(location.search))F("/messages/channel/"+o+"${LATEST_PAGE_QUERY}",i);
F("/channels?archived=include",i);F("${DM_LIST_PATH}",i);F("/servers/"+i+"/sidebar-order",i);F("/servers/"+i+"/members",i);
return}
if(r==="tasks"&&/^\/s\/[^/]+\/tasks\/?$/.test(p)){
ds=new Date(Math.floor(Date.now()/60000)*60000-86400000).toISOString();ed=encodeURIComponent(ds);
window.__raftBootTasksDoneSince={s:ds,t:Date.now()};
sp=new URLSearchParams(location.search);
hasF=sp.has("channel")||sp.has("status")||sp.has("creator")||sp.has("assignee")||!!(sp.get("q")||"").trim();
vm=sp.get("view")||s.getItem(${JSON.stringify(BOOT_TASKS_VIEW_MODE_KEY)})||"list";
if(!hasF&&vm!=="board"){
tb=sp.get("tab");if(tb!=="mine"&&tb!=="all")tb=y&&typeof y.sub==="string"?s.getItem(${JSON.stringify(BOOT_TASKS_TAB_PREFIX)}+i+"."+y.sub):null;if(tb!=="mine"&&tb!=="all")tb="mine";
sr=sp.get("sort");if(sr!=="activity"&&sr!=="activity_asc"&&sr!=="created")sr="activity";
if(tb==="all")F("/tasks/server?sort="+sr+"&limit=40&detail=summary",i);
else{F("/tasks/server?status=backlog%2Cin_progress%2Cin_review%2Ctodo&relation=assigned_to_me&sort="+sr+"&limit=40&detail=summary",i);
F("/tasks/server?status=backlog%2Cdone%2Cin_progress%2Cin_review%2Ctodo&relation=created_by_me&completed_since="+ed+"&sort="+sr+"&limit=40&detail=summary",i);
F("/tasks/server?status=backlog%2Cdone%2Cin_progress%2Cin_review%2Ctodo&relation=from_my_message&completed_since="+ed+"&sort="+sr+"&limit=40&detail=summary",i)}}
F("/tasks/server/counts?mine_done_since="+ed,i)}
else if(r==="activity"||r==="inbox"||r==="threads"){
af=s.getItem(${JSON.stringify(BOOT_ACTIVITY_FILTER_PREFIX)}+i);
if(af!=="unread"&&af!=="mentions"&&af!=="pinned"&&af!=="saved"&&af!=="artifacts")af="all";
if(af==="pinned"||af==="saved"||af==="artifacts"){F("/channels/inbox?filter=all&sort=desc&scope="+af+"&limit=50&offset=0",i,{"X-Raft-Fetch-Reason":"initial"});F("/channels/inbox?filter=all&limit=1&offset=0",i,{"X-Raft-Fetch-Reason":"initial"})}
else{F("/channels/inbox?filter="+af+"&sort=desc&limit=50&offset=0",i,{"X-Raft-Fetch-Reason":"initial"});if(af!=="all")F("/channels/inbox?filter=all&limit=1&offset=0",i,{"X-Raft-Fetch-Reason":"initial"})}}
else if(r==="artifacts"&&/^\/s\/[^/]+\/artifacts\/?$/.test(p)){
if(!(y&&typeof y.sub==="string"&&s.getItem(${JSON.stringify(BOOT_ARTIFACTS_FILTERS_PREFIX)}+y.sub+":"+i)!==null)){
ap=null;try{ap=JSON.parse(s.getItem(${JSON.stringify(BOOT_ARTIFACTS_PREFS_KEY)})||"null")}catch(e){}
F("/artifacts/dashboard/all"+(ap&&ap.listSort==="updated"?"":"?sort=opened"),i)}}
else if(r==="saved"){F("/channels/saved?limit=50&offset=0&sort=desc",i)}
else if(r==="computers"){F("/servers/"+i+"/machines",i);F("/agents",i)}
else if(r==="members"){F("/servers/"+i+"/members",i);F("/agents",i)}};
F("/auth/me");
x=F("/servers");
if(sid)S(sid);else Q.w=x.p.then(function(z){return z&&z.ok?(x.b||z.text()):null}).then(function(tx){var l=tx?JSON.parse(tx):null;for(j=0;l&&j<l.length;j++)if(l[j]&&l[j].slug===slug){S(l[j].id);break}}).catch(function(){})}}}catch(e){}`;

export const BOOT_HINTS_SCRIPT = `(function(){var d=document.documentElement,s=null,tok=null;try{s=localStorage;tok=s&&s.getItem("slock_access_token")}catch(e){s=null;tok=null}
var p=location.pathname,m=/^\\/s\\/([^/?#]+)/.exec(p),am=/^\\/artifacts\\/([^/]+)(?:\\/v\\/[^/]+)?\\/?$/.exec(p),ff=null;
try{ff=sessionStorage.getItem(${JSON.stringify(FORCE_FULL_APP_BOOT_KEY)})}catch(e){}
var isAnonArt=!!am&&!tok&&!(typeof window!=="undefined"&&window.raftDesktop)&&!/[?&](?:auth_callback|${BOOT_FORCE_FULL_APP_QUERY_PARAM})(=|&|$)/.test(location.search)&&!ff;
${BOOT_LOCALE_STATEMENT}
${BOOT_CATALOG_PRELOAD_STATEMENT}
${BOOT_ENTRY_PRELOAD_STATEMENT}
${BOOT_SIGN_IN_PRELOAD_STATEMENT}
if(am){d.classList.add("boot-artifact");try{x=new URLSearchParams(location.search);if(x.get("embed")===${JSON.stringify(BOOT_HOST_SHELL_EMBED)}&&x.get("shell")!=="web")d.classList.add("boot-embedded")}catch(e){}${BOOT_PUBLIC_ARTIFACT_PREFETCH_STATEMENT}return}
if(!s||!s.getItem("slock_access_token")||!(m||p==="/")){d.classList.add("boot-off");return}
try{x=new URLSearchParams(location.search);if(x.get("embed")===${JSON.stringify(BOOT_HOST_SHELL_EMBED)}&&x.get("shell")!=="web"){d.classList.add("boot-off");return}}catch(e){}
if(/[?&]thread=/.test(location.search))d.classList.add("boot-thread");
if(p==="/"||/^\\/s\\/[^/]+\\/?$/.test(p))d.classList.add("boot-home");
${bootWidthStatement("sidebar", "--boot-sidebar-width")}
${bootWidthStatement("thread", "--boot-thread-width")}
if(!m)return;
var slug=null,sid=null;try{slug=decodeURIComponent(m[1]);for(var i=0;i<s.length;i++){var k=s.key(i);if(!k||k.indexOf(${JSON.stringify(BOOT_SERVER_THEME_STORAGE_PREFIX)})!==0)continue;
var v=JSON.parse(s.getItem(k)||"null");if(!v||v.slug!==slug)continue;sid=sid||k.slice(${BOOT_SERVER_THEME_STORAGE_PREFIX.length});if(typeof v.theme!=="string"||!/^[a-z0-9-]+$/.test(v.theme))continue;
if(v.theme!=="raft")d.dataset.theme=v.theme;if(v.decor===false)d.dataset.themeDecor="off";break}}catch(e){}
${BOOT_PREFETCH_STATEMENT}})();`;

export function buildBootInlineScript(themeBootstrapSource: string): string {
  return `${themeBootstrapSource.trim()}\n${BOOT_HINTS_SCRIPT}`;
}

export async function bootInlineScriptCspSource(script: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
  const base64 = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return `'sha256-${base64}'`;
}
