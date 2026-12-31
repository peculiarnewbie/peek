//! HTTP and WebSocket front end: serves the client page, authenticates
//! sockets and requests, and passes what clients say to the screen (in this
//! process, or in a provider's) and to the other providers.

use std::borrow::Cow;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::connect_info::Connected;
use axum::extract::{ConnectInfo, Path, Query, Request, State};
use axum::body::Bytes;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::serve::{IncomingStream, Listener};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::net::{TcpListener, TcpStream};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc::unbounded_channel, Semaphore};

use crate::engine::Out;
use crate::operations::{self, Effect};
use crate::pairing::{self, Access, FrameScope, Pairing, RedeemError};
use crate::plugins::{PLUGINS, Page, provider_page};
use crate::provider::Link;
use crate::screen;

/// Close code telling the client its token is wrong (so it stops retrying).
const CLOSE_BAD_TOKEN: u16 = 4403;
/// Close code for a socket opened from a page we did not serve, or through a
/// name we do not trust (so it stops retrying).
const CLOSE_BAD_ORIGIN: u16 = 4401;
/// Close code telling a page loaded from an older host to reload itself.
const CLOSE_OUTDATED: u16 = 4426;
/// Bumped whenever the wire format changes; the client sends it as `v`.
const PROTOCOL: &str = "4";
/// Clipboard text larger than this is not synchronised.
pub const MAX_CLIPBOARD: usize = 1 << 20;
/// A pasted image (PNG) larger than this is not synchronised. A 4K
/// screenshot is a few megabytes. The client's Settings name this limit.
pub const MAX_CLIPBOARD_IMAGE: usize = 8 << 20;
const PING_EVERY: Duration = Duration::from_secs(5);
/// A client silent for this long is gone; its held keys must be released.
const DEAD_AFTER: Duration = Duration::from_secs(15);
/// First byte of the screen's binary message carrying an image copied on the
/// host, as PNG (`BIN_OUT_CLIPBOARD_PNG` in screen.rs).
const BIN_OUT_CLIPBOARD_PNG: u8 = 2;
/// How long an image copied on the host waits at `/api/clip/{id}`.
const CLIP_OFFER_TTL: Duration = Duration::from_secs(60);
/// At most this many such images wait at once, and at most this many bytes
/// in all; the oldest go first.
const CLIP_OFFERS_MAX: usize = 8;
const CLIP_OFFERS_MAX_BYTES: usize = 4 * MAX_CLIPBOARD_IMAGE;
/// At most four 64 MiB files can be staged for delivery at once.
static UPLOADS: Semaphore = Semaphore::const_new(4);
/// At most one Ctrl+Alt+Del to Windows per host in this long.
const SAS_EVERY: Duration = Duration::from_secs(2);

/// Whether Ctrl+Alt+Del may be sent now, given when the last one was.
fn sas_may_send(last: Option<Instant>, now: Instant) -> bool {
    last.is_none_or(|last| now.duration_since(last) >= SAS_EVERY)
}

/// The one-line answer to a client's `{"t":"sas"}`: sent, or why not.
fn sas_answer(why: Option<&str>) -> String {
    match why {
        Some(why) => serde_json::json!({ "t": "sas", "ok": false, "why": why }).to_string(),
        None => serde_json::json!({ "t": "sas", "ok": true }).to_string(),
    }
}

pub struct Shared {
    /// None: no token, and only Tailscale connections are accepted.
    pub token: Option<String>,
    /// Origins of the hosted clients (https://peek.peculiarnewbie.com, say),
    /// whose pages may connect with a paired token. The first is the one
    /// pairing links go to; empty refuses them all.
    pub web: Vec<String>,
    /// What Tailscale Serve passes to this peek (`pairing::serve_target`),
    /// to find the HTTPS port it does so on.
    pub serve_target: String,
    /// Where this peek listens, for the links to its own page on the LAN.
    pub listen: SocketAddr,
    pub pairing: Pairing,
    pub screen: Screen,
    /// Every other provider, by name: vitals, power, added commands and
    /// plugins, as they are turned on and off. The server passes requests
    /// and socket messages on to them, and knows nothing of what they mean.
    pub plugins: Arc<crate::plugins::Plugins>,
    /// The host ignores what clients do: nothing that acts is passed on.
    pub view_only: bool,
    /// Running as the Windows service (the core in session 0): the only
    /// process Windows lets send Ctrl+Alt+Del, when policy allows.
    pub service: bool,
    /// When Ctrl+Alt+Del was last sent, for `SAS_EVERY`.
    pub sas_sent: Mutex<Option<Instant>>,
    pub next_id: AtomicU64,
    /// Images copied on the host, waiting for a client that asked for them
    /// out of band (`clipurl=1`) to fetch them, so a big PNG does not hold
    /// up the screen's socket.
    pub clip_offers: ClipOffers,
    /// One-use destination operation grants. Keeping this on the host means
    /// grants disappear with a restart and never become provider state.
    pub operations: Mutex<operations::Grants>,
}

/// One-time downloads of images copied on the host, by an unguessable id.
#[derive(Default)]
pub struct ClipOffers(Mutex<Vec<(String, Vec<u8>, Instant)>>);

impl ClipOffers {
    /// Keeps `png` for one fetch; None if no id could be made.
    fn put(&self, png: Vec<u8>) -> Option<String> {
        self.put_at(png, Instant::now())
    }

    fn put_at(&self, png: Vec<u8>, now: Instant) -> Option<String> {
        let id = pairing::random_hex(16).ok()?;
        let mut offers = self.0.lock().unwrap();
        offers.retain(|(_, _, at)| now.duration_since(*at) < CLIP_OFFER_TTL);
        offers.push((id.clone(), png, now));
        // Oldest first, so drop from the front until within bounds.
        while offers.len() > CLIP_OFFERS_MAX
            || (offers.len() > 1 && offers.iter().map(|(_, png, _)| png.len()).sum::<usize>() > CLIP_OFFERS_MAX_BYTES)
        {
            offers.remove(0);
        }
        Some(id)
    }

    /// The image under `id`, once, unless it has expired.
    fn take(&self, id: &str) -> Option<Vec<u8>> {
        self.take_at(id, Instant::now())
    }

    fn take_at(&self, id: &str, now: Instant) -> Option<Vec<u8>> {
        let mut offers = self.0.lock().unwrap();
        offers.retain(|(_, _, at)| now.duration_since(*at) < CLIP_OFFER_TTL);
        let i = offers.iter().position(|(key, _, _)| key == id)?;
        Some(offers.remove(i).1)
    }
}

/// Where the engine, input and the clipboard are.
pub enum Screen {
    /// In this process.
    Here(Arc<screen::Shared>),
    /// In a provider process, in a session that has a display.
    #[cfg_attr(not(windows), allow(dead_code))]
    Provider(Arc<Link>),
}

pub async fn serve(shared: Arc<Shared>, listener: TcpListener) -> std::io::Result<()> {
    if matches!(shared.screen, Screen::Here(_)) {
        crate::engine::enable_warm_preview();
    }
    let app = Router::new()
        .route("/", get(index))
        .route("/manifest.webmanifest", get(|| asset("application/manifest+json", MANIFEST)))
        .route("/sw.js", get(|| asset("text/javascript; charset=utf-8", SERVICE_WORKER)))
        .route("/icon.svg", get(|| asset("image/svg+xml", ICON_SVG)))
        .route("/icon-192.png", get(|| asset("image/png", ICON_192)))
        .route("/icon-512.png", get(|| asset("image/png", ICON_512)))
        .route("/ws", get(ws))
        .route("/.well-known/peek", get(about).options(preflight))
        .route("/api/pair", post(pair).options(preflight))
        .route("/api/provider/{name}", post(provider).options(preflight))
        .route("/api/operations/{name}", post(operation).options(preflight))
        .route("/api/operations/{name}/file", post(operation_file).options(preflight))
        .route("/api/update", post(update).options(preflight))
        .route("/api/restart", post(restart).options(preflight))
        .route("/api/plugins", post(plugins_api).options(preflight))
        .route("/api/frame/{name}", post(frame_ticket).options(preflight))
        .route("/api/frame/{name}/ws", get(frame_ws))
        .route("/api/frame/{name}/file/{id}", get(frame_file))
        .route("/api/clip/{id}", get(clip_image).options(preflight))
        .route("/p/_sdk.js", get(page_sdk))
        .route("/p/{name}/", get(page_index))
        .route("/p/{name}/{*path}", get(page_file))
        .route("/api/pair-code", post(local_pair_code))
        .route("/api/clients", get(local_clients))
        .route("/api/clients/revoke", post(local_revoke))
        .route("/api/logs", get(local_logs))
        .route("/api/plugins/reload", post(local_plugins_reload))
        .layer(middleware::from_fn_with_state(shared.clone(), ip_guard))
        .with_state(shared);
    // Input and small screen updates must not sit in Nagle's buffer.
    let listener = NoDelay(listener);
    axum::serve(listener, app.into_make_service_with_connect_info::<Peer>()).await
}

/// Both ends of a connection: who it is from, and which of our addresses it
/// reached.
#[derive(Clone)]
pub struct Peer {
    tcp: Option<Arc<std::net::TcpStream>>,
    remote: SocketAddr,
    local: Option<SocketAddr>,
}

/// A TCP listener whose connections skip Nagle's buffer.
struct NoDelay(TcpListener);

impl Listener for NoDelay {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        let (stream, addr) = Listener::accept(&mut self.0).await; // retries errors itself
        let _ = stream.set_nodelay(true);
        (stream, addr)
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        Listener::local_addr(&self.0)
    }
}

impl Connected<IncomingStream<'_, NoDelay>> for Peer {
    fn connect_info(stream: IncomingStream<'_, NoDelay>) -> Self {
        Peer {
            remote: *stream.remote_addr(),
            local: stream.io().local_addr().ok(),
            tcp: crate::tcp_tune::duplicate(stream.io()),
        }
    }
}

/// An IPv4 address carried in IPv6 counts as the IPv4 address.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    }
}

/// Tailscale's address ranges: 100.64.0.0/10 and fd7a:115c:a1e0::/48.
pub fn tailnet(ip: IpAddr) -> bool {
    match canonical(ip) {
        IpAddr::V4(a) => {
            let o = a.octets();
            o[0] == 100 && o[1] & 0xC0 == 64
        }
        IpAddr::V6(a) => a.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

/// Without a token, the connection must come in over Tailscale: from a
/// tailnet address to one of ours. Checking our end as well means a device
/// on the LAN that gives itself a 100.x address still cannot reach us, and
/// it keeps working when Tailscale comes up after peek does.
pub fn tailnet_connection(remote: IpAddr, local: Option<IpAddr>) -> bool {
    let local = local.map(canonical);
    (tailnet(remote) && local.is_some_and(tailnet))
        || (canonical(remote).is_loopback() && local.is_some_and(|l| l.is_loopback()))
}

/// Only private, link-local and tailnet addresses may talk to us at all.
pub fn allowed(ip: IpAddr) -> bool {
    match canonical(ip) {
        IpAddr::V4(a) => a.is_loopback() || a.is_private() || a.is_link_local() || tailnet(ip),
        IpAddr::V6(a) => {
            let first = a.segments()[0];
            a.is_loopback() || first & 0xFE00 == 0xFC00 || first & 0xFFC0 == 0xFE80
        }
    }
}

async fn ip_guard(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    req: Request,
    next: Next,
) -> Response {
    let ip = peer.remote.ip();
    let ok = match shared.token {
        Some(_) => allowed(ip),
        None => tailnet_connection(ip, peer.local.map(|l| l.ip())),
    };
    if ok {
        next.run(req).await
    } else {
        let why = if shared.token.is_some() { "not a private address" } else { "not over Tailscale" };
        crate::log!("rejected {ip}: {why}");
        // One line for whoever opened it in a browser, rather than a blank page.
        let page = if shared.token.is_some() {
            "peek answers only devices on a private network or on Tailscale, and this one is on neither."
        } else {
            "This peek runs without a token (--no-token), so it answers only over Tailscale. \
             Connect this device to the same tailnet and open the machine by its Tailscale name or 100.x address."
        };
        let html = format!(
            "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>peek</title>\
             <p style=\"font:16px system-ui,sans-serif;max-width:36em;margin:2em auto;padding:0 16px\">{page}</p>"
        );
        (StatusCode::FORBIDDEN, [(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
    }
}

/// A browser lets any page open a WebSocket to any address, and the request
/// then comes from a device we trust. So a socket must come from our own
/// page: its Origin must name the very host it connected to.
///
/// Without a token, that host must also be a name no stranger can point at
/// us (DNS rebinding: their domain resolving to our address would make the
/// Origin match): an IP address, localhost, a bare machine name, or a
/// Tailscale MagicDNS name.
fn origin_ok(headers: &HeaderMap, need_trusted_name: bool) -> bool {
    let get = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let (Some(host), Some(origin)) = (get(header::HOST), get(header::ORIGIN)) else {
        return false;
    };
    let Some(origin_host) = origin.strip_prefix("http://").or_else(|| origin.strip_prefix("https://")) else {
        return false;
    };
    origin_host.eq_ignore_ascii_case(host) && (!need_trusted_name || trusted_name(host))
}

fn trusted_name(host: &str) -> bool {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split_once(']').is_some_and(|(ip, _)| ip.parse::<Ipv6Addr>().is_ok());
    }
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    let name = name.strip_suffix('.').unwrap_or(name).to_ascii_lowercase();
    !name.is_empty()
        && (name.parse::<Ipv4Addr>().is_ok()
            || name == "localhost"
            || !name.contains('.')
            || name.ends_with(".ts.net"))
}

// What makes the client installable as an app: a manifest, icons, and a
// service worker (see client/public/).
const MANIFEST: &[u8] = include_bytes!("../client/dist/manifest.webmanifest");
const SERVICE_WORKER: &[u8] = include_bytes!("../client/dist/sw.js");
const ICON_SVG: &[u8] = include_bytes!("../client/dist/icon.svg");
const ICON_192: &[u8] = include_bytes!("../client/dist/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../client/dist/icon-512.png");

async fn asset(content_type: &'static str, body: &'static [u8]) -> impl IntoResponse {
    ([(header::CONTENT_TYPE, content_type), (header::CACHE_CONTROL, "no-cache")], body)
}

// All three representations are the same static page. Only an authenticated
// socket can receive screen pixels.
const INDEX: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/index.html"));
const INDEX_BR: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/index.html.br"));
const INDEX_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/index.html.gz"));

/// One entity tag for each representation, from the page's hash
/// (client/build-boot.mjs). A browser that still has the page is told so in
/// a few bytes, and a host with another page is noticed on the next visit.
macro_rules! index_tag {
    ($coding:literal) => {
        concat!("\"", include_str!(concat!(env!("OUT_DIR"), "/index.html.hash")), $coding, "\"")
    };
}
const INDEX_TAG: &str = index_tag!("");
const INDEX_BR_TAG: &str = index_tag!("-br");
const INDEX_GZ_TAG: &str = index_tag!("-gz");

// Takes the request itself: the HeaderMap extractor would copy every header.
async fn index(req: Request) -> Response {
    let page = [
        (header::CONTENT_TYPE, "text/html; charset=utf-8"),
        (header::CACHE_CONTROL, "no-cache"),
        (header::VARY, "Accept-Encoding"),
    ];
    let (tag, coding, body) = match page_encoding(req.headers()) {
        Encoding::Brotli => (INDEX_BR_TAG, Some("br"), INDEX_BR),
        Encoding::Gzip => (INDEX_GZ_TAG, Some("gzip"), INDEX_GZ),
        Encoding::Identity => (INDEX_TAG, None, INDEX),
        Encoding::None => return (StatusCode::NOT_ACCEPTABLE, page).into_response(),
    };
    let tag = [(header::ETAG, tag)];
    if has_tag(req.headers(), tag[0].1) {
        return (StatusCode::NOT_MODIFIED, page, tag).into_response();
    }
    match coding {
        Some(coding) => (page, tag, [(header::CONTENT_ENCODING, coding)], body).into_response(),
        None => (page, tag, body).into_response(),
    }
}

/// Whether `If-None-Match` names this tag (RFC 9110 13.1.2). A proxy may
/// have marked it weak, which says the same here. Our tags hold no commas.
fn has_tag(headers: &HeaderMap, tag: &str) -> bool {
    headers.get_all(header::IF_NONE_MATCH).iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .any(|t| t == "*" || t.strip_prefix("W/").unwrap_or(t) == tag)
}

#[derive(Debug, PartialEq, Eq)]
enum Encoding { Brotli, Gzip, Identity, None }

/// RFC 9110 12.5.3. Prefer br, gzip, then identity at equal weight.
/// Keep the lowest weight across repeated entries, including exclusions.
fn page_encoding(headers: &HeaderMap) -> Encoding {
    let (mut br, mut gzip, mut identity, mut any) = (None, None, None, None);
    let lower = |slot: &mut Option<f32>, q: f32| *slot = Some(slot.map_or(q, |s| s.min(q)));
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else { return Encoding::Identity };
        for item in value.split(',') {
            let mut parts = item.splitn(2, ';');
            let coding = parts.next().unwrap().trim();
            // Only one optional weight is valid. A malformed explicit entry
            // must not fall back to a wildcard or override an earlier q=0.
            let q = match parts.next() {
                None => 1.0,
                Some(weight) => weight.split_once('=')
                    .filter(|(name, _)| name.trim().eq_ignore_ascii_case("q"))
                    .and_then(|(_, v)| qvalue(v.trim()))
                    .unwrap_or(0.0),
            };
            if coding.eq_ignore_ascii_case("br") {
                lower(&mut br, q);
            } else if coding.eq_ignore_ascii_case("gzip") || coding.eq_ignore_ascii_case("x-gzip") {
                lower(&mut gzip, q);
            } else if coding.eq_ignore_ascii_case("identity") {
                lower(&mut identity, q);
            } else if coding == "*" {
                lower(&mut any, q);
            }
        }
    }
    let br = br.or(any).unwrap_or(0.0);
    let gzip = gzip.or(any).unwrap_or(0.0);
    // Implicit identity is a fallback even if no codings were advertised.
    let plain = identity.or(any);
    if br > 0.0 && br >= gzip && br >= plain.unwrap_or_default() {
        Encoding::Brotli
    } else if gzip > 0.0 && gzip >= plain.unwrap_or_default() {
        Encoding::Gzip
    } else if plain == Some(0.0) {
        Encoding::None
    } else {
        Encoding::Identity
    }
}

/// An RFC 9110 qvalue: 0 to 1 with at most three decimals.
fn qvalue(v: &str) -> Option<f32> {
    let (whole, frac) = v.split_once('.').unwrap_or((v, ""));
    if !matches!(whole, "0" | "1") || frac.len() > 3 || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let q: f32 = v.parse().ok()?;
    (q <= 1.0).then_some(q)
}

/// Constant-time comparison, so response timing says nothing about the token.
fn token_matches(given: &str, expected: &str) -> bool {
    pairing::same(given, expected)
}

fn header_str<'a>(headers: &'a HeaderMap, name: header::HeaderName) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

pub(crate) fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = header_str(headers, header::AUTHORIZATION)?.trim().split_once(' ')?;
    let token = token.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

/// The request comes from a page of the hosted client.
fn from_web(shared: &Shared, headers: &HeaderMap) -> bool {
    header_str(headers, header::ORIGIN).is_some_and(|origin| shared.web.iter().any(|web| web == origin))
}

/// CORS headers letting the hosted client, and only it, read a response.
/// Chrome also asks before a public page may reach a private address.
fn cors(shared: &Shared, req: &HeaderMap) -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    if from_web(shared, req) {
        if let Some(origin) = req.get(header::ORIGIN) {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        }
        h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST"));
        h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("content-type, authorization, x-peek-grant, x-peek-source"));
        h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        if req.contains_key("access-control-request-private-network") {
            h.insert("access-control-allow-private-network", HeaderValue::from_static("true"));
        }
    }
    h
}

async fn preflight(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    (StatusCode::NO_CONTENT, cors(&shared, &headers)).into_response()
}

/// Who this host is: the hosted client checks it before pairing, and to
/// show which paired machines are up.
async fn about(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    // Each provider's name, with whatever it says of itself (where it has
    // something to show, for one).
    let mut providers = vec![serde_json::json!({ "name": "screen" })];
    for (name, link) in shared.plugins.running() {
        let announced = link.about();
        let frame = provider_page(&name, announced.as_ref()).is_some();
        let mut about = announced.unwrap_or_default();
        // Where its page is stays here; the client hears only that there is one.
        about.remove("page");
        about.remove("events");
        about.remove("frame");
        if frame {
            about.insert("frame".into(), true.into());
        }
        about.insert("name".into(), name.as_str().into());
        providers.push(about.into());
    }
    // The plugins page, which peek serves itself.
    providers.push(serde_json::json!({ "name": "plugins", "frame": true }));
    let mut body = serde_json::json!({
        "id": shared.pairing.host_id,
        "name": pairing::machine_name(),
        "os": std::env::consts::OS,
        "protocol": PROTOCOL.parse::<u32>().unwrap_or(0),
        "providers": providers,
        "version": env!("PEEK_VERSION"),
        "instance": crate::update::instance(),
        "update_check": true,
        // A newer version it can update itself to, when there is one: a
        // view-only host takes no such request.
        "update": if shared.view_only { None } else { crate::update::available() },
    });
    // Whether Ctrl+Alt+Del can be sent from here, on Windows only. The
    // policy is read afresh each time.
    if let Some(sas) = crate::platform::sas_state(shared.service).word() {
        body["sas"] = sas.into();
    }
    (cors(&shared, &headers), [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], body.to_string())
        .into_response()
}

/// Where a request really came from: behind `tailscale serve` every
/// connection is from loopback, and the proxy names the client.
fn client_ip(peer: &Peer, headers: &HeaderMap) -> String {
    let ip = peer.remote.ip();
    if canonical(ip).is_loopback() {
        if let Some(fwd) = header_str(headers, header::HeaderName::from_static("x-forwarded-for")) {
            return fwd.split(',').next().unwrap_or(fwd).trim().to_string();
        }
    }
    ip.to_string()
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    #[serde(default)]
    label: String,
}

/// Trade a one-time code for a token of this browser's own.
async fn pair(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let cors = cors(&shared, &headers);
    let json = |status: StatusCode, body: serde_json::Value| {
        (status, cors.clone(), [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], body.to_string())
            .into_response()
    };
    // The hosted client, or the client this machine serves itself. Other pages
    // must not even try; requests from outside a browser carry no Origin.
    if headers.contains_key(header::ORIGIN) && !from_web(&shared, &headers) && !origin_ok(&headers, shared.token.is_none()) {
        return json(StatusCode::FORBIDDEN, serde_json::json!({ "error": "origin" }));
    }
    let Ok(req) = serde_json::from_slice::<PairRequest>(&body) else {
        return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "request" }));
    };
    match shared.pairing.redeem(&req.code, &req.label) {
        Ok((client, token)) => {
            crate::log!("paired a browser: {} ({}) from {}", client.label, client.id, client_ip(&peer, &headers));
            json(
                StatusCode::OK,
                serde_json::json!({
                    "token": token,
                    "client": client.id,
                    "id": shared.pairing.host_id,
                    "name": pairing::machine_name(),
                }),
            )
        }
        Err(RedeemError::Invalid) => {
            crate::log!("wrong pairing code from {}", client_ip(&peer, &headers));
            json(StatusCode::FORBIDDEN, serde_json::json!({ "error": "code" }))
        }
        Err(RedeemError::Busy) => json(StatusCode::TOO_MANY_REQUESTS, serde_json::json!({ "error": "busy" })),
    }
}

/// The hosted client always needs a token, even on a host started with `--no-token`.
fn authenticate(shared: &Shared, given: &str, web: bool) -> Option<Access> {
    if let Some(client) = shared.pairing.check(given) {
        Some(Access::Paired(client))
    } else if shared.token.as_deref().map_or(!web, |token| token_matches(given, token)) {
        Some(Access::Direct)
    } else {
        None
    }
}

/// Whether a message to a provider asks it to act (`do`, or `peer`: the
/// same on another machine's behalf), which a view-only host refuses for
/// every provider alike. Looking is always allowed.
fn acts(message: &serde_json::Value) -> bool {
    matches!(message["t"].as_str(), Some("do" | "peer"))
}

const VIEW_ONLY: &str = "this machine is view-only";

/// One request to a provider, with a token in the Authorization header or
/// the JSON body, and the provider's answer as it gave it.
async fn provider(
    State(shared): State<Arc<Shared>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let cors = cors(&shared, &headers);
    let reply = |status: StatusCode, body: String| {
        (status, cors.clone(), [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], body)
            .into_response()
    };
    let error = |status: StatusCode, why: &str| reply(status, serde_json::json!({ "t": "error", "why": why }).to_string());
    let web = from_web(&shared, &headers);
    // Only our own pages, and the hosted client's; requests from outside a
    // browser carry no Origin.
    if headers.contains_key(header::ORIGIN) && !web && !origin_ok(&headers, shared.token.is_none()) {
        return error(StatusCode::FORBIDDEN, "origin");
    }
    let Ok(serde_json::Value::Object(mut req)) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "request");
    };
    let body_token = req.remove("token");
    let given = bearer_token(&headers).or_else(|| body_token.as_ref().and_then(|t| t.as_str())).unwrap_or_default();
    if authenticate(&shared, given, web).is_none() {
        return error(StatusCode::FORBIDDEN, "token");
    }
    let Some(link) = shared.plugins.get(&name) else {
        return error(StatusCode::NOT_FOUND, "no such provider");
    };
    let req = serde_json::Value::Object(req);
    if shared.view_only && acts(&req) {
        return error(StatusCode::FORBIDDEN, VIEW_ONLY);
    }
    let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
    match link.ask(id, &req.to_string()).await {
        Some(answer) => reply(StatusCode::OK, answer),
        None => error(StatusCode::SERVICE_UNAVAILABLE, "the provider did not answer"),
    }
}

/// Browser-mediated operations are deliberately a separate surface from the
/// ordinary provider transport. They require a paired browser and the exact
/// hosted Origin, and each write is represented by a one-use grant.
async fn operation(
    State(shared): State<Arc<Shared>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    use operations::Request::*;
    use serde_json::json;
    let reply = |value| host_reply(&shared, &headers, StatusCode::OK, value);
    let error = |status, why: &str| host_reply(&shared, &headers, status, json!({ "t": "error", "why": why }));
    if !from_web(&shared, &headers) {
        return error(StatusCode::FORBIDDEN, "origin");
    }
    let Some(client) = bearer_token(&headers).and_then(|token| shared.pairing.check(token)) else {
        return error(StatusCode::FORBIDDEN, "paired browser required");
    };
    let Ok(request) = serde_json::from_slice::<operations::Request>(&body) else {
        return error(StatusCode::BAD_REQUEST, "request");
    };
    let Some(link) = shared.plugins.get(&name) else {
        return error(StatusCode::NOT_FOUND, "no such provider");
    };
    let Some(spec) = link.remote() else {
        return error(StatusCode::NOT_FOUND, "provider has no operations");
    };
    match request {
        Describe { ticket } => {
            // The source page must still belong to this pairing and installation.
            // Discovery on a destination does not require opening a page there.
            if let Some(ticket) = ticket {
                let scope = frame_scope(&shared, &name, Some(&link));
                if !matches!(shared.pairing.frame_access(&ticket, scope), Some(Access::Paired(c)) if c.id == client.id) {
                    return error(StatusCode::FORBIDDEN, "ticket");
                }
            }
            reply(json!({
                "t": "operations", "machine": shared.pairing.host_id, "viewOnly": shared.view_only,
                "installation": spec.installation, "contract": spec.contract, "operations": spec.operations,
            }))
        }
        Grant { source, installation, contract, operation, effect, args, file } => {
            // The source ID scopes this browser's selection. It is never a
            // credential. Authority on this host comes from its own pairing.
            if source == shared.pairing.host_id || source.is_empty() || source.len() > 128
                || !source.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            {
                return error(StatusCode::BAD_REQUEST, "source");
            }
            let Some(declared) = spec.operations.get(&operation) else {
                return error(StatusCode::CONFLICT, "operation changed or unavailable");
            };
            if installation != spec.installation || contract != spec.contract
                || declared.effect != effect
                || declared.file != file.is_some()
            {
                return error(StatusCode::CONFLICT, "operation changed or unavailable");
            }
            if let Some(file) = &file {
                if let Err(why) = file.validate() {
                    return error(StatusCode::BAD_REQUEST, why);
                }
            }
            if shared.view_only && effect == Effect::Write {
                return error(StatusCode::FORBIDDEN, VIEW_ONLY);
            }
            if args.to_string().len() > operations::MAX_ARGS {
                return error(StatusCode::BAD_REQUEST, "arguments too large");
            }
            let grant = operations::Grant { spec, client: client.id, source, operation, args, file };
            match shared.operations.lock().unwrap().issue(grant) {
                Some(token) => reply(json!({ "t": "grant", "grant": token })),
                None => error(StatusCode::SERVICE_UNAVAILABLE, "could not issue grant"),
            }
        }
        Invoke { grant, source } => {
            let spent = shared.operations.lock().unwrap().take(&grant, &client.id, &source, &spec, false);
            let Some(approved) = spent else {
                return error(StatusCode::FORBIDDEN, "grant invalid, expired or already used");
            };
            let op = &spec.operations[&approved.operation];
            if shared.view_only && op.effect == Effect::Write {
                return error(StatusCode::FORBIDDEN, VIEW_ONLY);
            }
            let payload = json!({
                "t": "operation", "contract": spec.contract, "name": approved.operation,
                "effect": op.effect, "args": approved.args,
            });
            let channel = shared.next_id.fetch_add(1, Ordering::Relaxed);
            operation_answer(&shared, &headers, link.operation(&spec, channel, &payload.to_string()).await)
        }
    }
}

/// Receive the bytes for a file-capable operation. Authentication and the
/// one-use grant are checked before the request body is read, so an upload
/// cannot consume memory or disk without an approved destination operation.
async fn operation_file(
    State(shared): State<Arc<Shared>>,
    Path(name): Path<String>,
    request: Request,
) -> Response {
    let headers = request.headers().clone();
    let error = |status, why: &str| host_reply(&shared, &headers, status, serde_json::json!({ "t": "error", "why": why }));
    if !from_web(&shared, &headers) {
        return error(StatusCode::FORBIDDEN, "origin");
    }
    let Some(client) = bearer_token(&headers).and_then(|token| shared.pairing.check(token)) else {
        return error(StatusCode::FORBIDDEN, "paired browser required");
    };
    if shared.view_only {
        return error(StatusCode::FORBIDDEN, VIEW_ONLY);
    }
    let Ok(_upload_permit) = UPLOADS.try_acquire() else {
        return error(StatusCode::TOO_MANY_REQUESTS, "uploads busy");
    };
    if headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()) != Some("application/octet-stream") {
        return error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "content type");
    }
    let Some(grant_token) = headers.get("x-peek-grant").and_then(|value| value.to_str().ok()) else {
        return error(StatusCode::BAD_REQUEST, "grant");
    };
    let Some(source) = headers.get("x-peek-source").and_then(|value| value.to_str().ok()) else {
        return error(StatusCode::BAD_REQUEST, "source");
    };
    let Some(link) = shared.plugins.get(&name) else {
        return error(StatusCode::NOT_FOUND, "no such provider");
    };
    let Some(spec) = link.remote() else {
        return error(StatusCode::NOT_FOUND, "provider has no operations");
    };
    let Some(grant) = shared.operations.lock().unwrap().take(grant_token, &client.id, source, &spec, true) else {
        return error(StatusCode::FORBIDDEN, "grant invalid, expired or already used");
    };
    let Some(file) = grant.file else {
        return error(StatusCode::CONFLICT, "operation does not accept a file");
    };
    let Some(declared) = spec.operations.get(&grant.operation) else {
        return error(StatusCode::CONFLICT, "operation changed or unavailable");
    };
    if !declared.file || declared.effect != Effect::Write {
        return error(StatusCode::CONFLICT, "operation does not accept a file");
    }
    if let Some(length) = headers.get(header::CONTENT_LENGTH).and_then(|value| value.to_str().ok()) {
        if length.parse::<u64>().ok() != Some(file.size) {
            return error(StatusCode::BAD_REQUEST, "file size");
        }
    }

    let Ok(Ok(temp)) = tokio::task::spawn_blocking(tempfile::NamedTempFile::new).await else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "cannot create upload");
    };
    // The TempPath removes the upload on every exit, including cancellation.
    // Close the writer before dispatch so the provider can open it on Windows.
    let (writer, path) = temp.into_parts();
    let mut output = tokio::io::BufWriter::with_capacity(128 << 10, tokio::fs::File::from_std(writer));
    let mut body = request.into_body().into_data_stream();
    let expected = file.size;
    let uploaded = tokio::time::timeout(Duration::from_secs(120), async {
        let mut total = 0u64;
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|_| ())?;
            total = total.checked_add(chunk.len() as u64).ok_or(())?;
            if total > expected || total > operations::MAX_FILE_SIZE {
                return Err(());
            }
            output.write_all(&chunk).await.map_err(|_| ())?;
        }
        output.flush().await.map_err(|_| ())?;
        (total == expected).then_some(()).ok_or(())
    }).await;
    drop(output);
    if !matches!(uploaded, Ok(Ok(()))) {
        return error(StatusCode::BAD_REQUEST, "incomplete or oversized file");
    }

    // The grant was spent before upload. Recheck the pairing and declaration
    // after the potentially slow body transfer before invoking the provider.
    let Some(token) = bearer_token(&headers) else {
        return error(StatusCode::FORBIDDEN, "paired browser required");
    };
    if shared.pairing.check(token).is_none_or(|current| current.id != client.id) {
        return error(StatusCode::FORBIDDEN, "pairing changed");
    }
    let Some(current_link) = shared.plugins.get(&name) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "provider unavailable");
    };
    let Some(current_spec) = current_link.remote() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "provider unavailable");
    };
    if !Arc::ptr_eq(&current_link, &link) || !Arc::ptr_eq(&current_spec, &spec) {
        return error(StatusCode::CONFLICT, "operation changed or unavailable");
    }
    let payload = serde_json::json!({
        "t": "operation", "contract": spec.contract, "name": grant.operation,
        "effect": declared.effect, "args": grant.args,
        "file": { "name": file.name, "size": file.size, "path": &*path },
    });
    let channel = shared.next_id.fetch_add(1, Ordering::Relaxed);
    operation_answer(&shared, &headers, current_link.operation(&spec, channel, &payload.to_string()).await)
}

fn operation_answer(shared: &Shared, headers: &HeaderMap, answer: Option<String>) -> Response {
    let error = |status, why: &str| host_reply(shared, headers, status, serde_json::json!({ "t": "error", "why": why }));
    let Some(answer) = answer else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "provider unavailable");
    };
    if answer.len() > operations::MAX_RESPONSE {
        return error(StatusCode::BAD_GATEWAY, "provider response too large");
    }
    let answer: serde_json::Value = serde_json::from_str(&answer).unwrap_or_default();
    match answer["t"].as_str() {
        Some("result") if answer.get("value").is_some() => host_reply(shared, headers, StatusCode::OK, serde_json::json!({ "t": "result", "value": answer["value"] })),
        Some("error") => host_reply(shared, headers, StatusCode::OK, serde_json::json!({ "t": "error", "why": answer["why"].as_str().unwrap_or("operation failed") })),
        _ => error(StatusCode::BAD_GATEWAY, "invalid provider response"),
    }
}

fn host_reply(shared: &Shared, headers: &HeaderMap, status: StatusCode, body: serde_json::Value) -> Response {
    (status, cors(shared, headers), [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], body.to_string())
        .into_response()
}

fn host_request(shared: &Shared, headers: &HeaderMap, body: &[u8]) -> Result<(bool, serde_json::Map<String, serde_json::Value>), Response> {
    let error = |status, why| host_reply(shared, headers, status, serde_json::json!({ "t": "error", "why": why }));
    let local = local_ok(shared, headers);
    let web = from_web(shared, headers);
    if !local && headers.contains_key(header::ORIGIN) && !web && !origin_ok(headers, shared.token.is_none()) {
        return Err(error(StatusCode::FORBIDDEN, "origin"));
    }
    let bearer = bearer_token(headers);
    let body = if body.is_empty() && bearer.is_some() { b"{}" } else { body };
    let Ok(serde_json::Value::Object(req)) = serde_json::from_slice::<serde_json::Value>(body) else {
        return Err(error(StatusCode::BAD_REQUEST, "request"));
    };
    let given = bearer.or_else(|| req.get("token").and_then(|t| t.as_str())).unwrap_or_default();
    if !local && authenticate(shared, given, web).is_none() {
        return Err(error(StatusCode::FORBIDDEN, "token"));
    }
    if shared.view_only && !local {
        return Err(error(StatusCode::FORBIDDEN, VIEW_ONLY));
    }
    Ok((local, req))
}

/// Check or update this peek from its release channel. The owner may also
/// choose another channel or roll back.
async fn update(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (local, req) = match host_request(&shared, &headers, &body) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let reply = |status, body| host_reply(&shared, &headers, status, body);
    let error = |status, why: &str| reply(status, serde_json::json!({ "t": "error", "why": why }));
    if req.get("check").and_then(|v| v.as_bool()) == Some(true) {
        return match tokio::task::spawn_blocking(crate::update::check_self).await.unwrap_or_else(|e| Err(e.to_string())) {
            Ok(checked) => reply(StatusCode::OK, serde_json::json!({
                "t": "checked", "version": checked.version, "latest": checked.latest, "update": checked.update,
            })),
            Err(why) => error(StatusCode::CONFLICT, &why),
        };
    }
    // Only from this machine: another channel, or the version before.
    let channel = req.get("channel").and_then(|c| c.as_str()).filter(|_| local).map(str::to_owned);
    if channel.as_deref().is_some_and(|c| !matches!(c, "stable" | "next")) {
        return error(StatusCode::BAD_REQUEST, "no such channel");
    }
    let back = local && req.get("rollback").and_then(|r| r.as_bool()) == Some(true);
    let who = if local { "peek update on this machine".to_string() } else { client_ip(&peer, &headers) };
    crate::log!("update: asked by {who}");
    let done = tokio::task::spawn_blocking(move || {
        if back { crate::update::rollback_self() } else { crate::update::update_self(channel.as_deref()) }
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match done {
        Ok(crate::update::Outcome::Current(version)) => reply(StatusCode::OK, serde_json::json!({ "t": "current", "version": version })),
        Ok(crate::update::Outcome::Changed { from, to }) => {
            crate::log!("update: {from} to {to}; restarting");
            reply(StatusCode::OK, serde_json::json!({ "t": "updated", "from": from, "to": to, "instance": crate::update::instance() }))
        }
        Err(why) => {
            crate::log!("update: {why}");
            error(StatusCode::CONFLICT, &why)
        }
    }
}

async fn restart(State(shared): State<Arc<Shared>>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(response) = host_request(&shared, &headers, &body) {
        return response;
    }
    let (status, answer) = match crate::update::restart_soon() {
        Ok(()) => (StatusCode::OK, serde_json::json!({ "t": "restarting", "instance": crate::update::instance() })),
        Err(why) => (StatusCode::CONFLICT, serde_json::json!({ "t": "error", "why": why })),
    };
    host_reply(&shared, &headers, status, answer)
}

/// The plugins page's requests (`list`, `on`, `inspect`, `install`, …) from
/// a paired browser without the page: the hosted client asks every machine
/// for its list, to show them side by side, and turns plugins on and off
/// there. The same rules hold as on the page (Plugins::answer): view-only
/// machines only answer `list`, and `remote-install off` refuses changes.
async fn plugins_api(State(shared): State<Arc<Shared>>, headers: HeaderMap, body: Bytes) -> Response {
    let cors = cors(&shared, &headers);
    let reply = |status: StatusCode, body: String| {
        (status, cors.clone(), [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], body)
            .into_response()
    };
    let error = |status: StatusCode, why: &str| reply(status, serde_json::json!({ "t": "error", "why": why }).to_string());
    let web = from_web(&shared, &headers);
    if headers.contains_key(header::ORIGIN) && !web && !origin_ok(&headers, shared.token.is_none()) {
        return error(StatusCode::FORBIDDEN, "origin");
    }
    let Ok(serde_json::Value::Object(mut ask)) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return error(StatusCode::BAD_REQUEST, "request");
    };
    let body_token = ask.remove("token");
    let given = bearer_token(&headers).or_else(|| body_token.as_ref().and_then(|t| t.as_str())).unwrap_or_default();
    if authenticate(&shared, given, web).is_none() {
        return error(StatusCode::FORBIDDEN, "token");
    }
    let plugins = shared.plugins.clone();
    let ask = serde_json::Value::Object(ask);
    // Installing fetches and copies: off the async threads.
    let answer = tokio::task::spawn_blocking(move || plugins.answer(&ask)).await.unwrap_or_default();
    reply(StatusCode::OK, answer.to_string())
}

// ---- providers' own pages ----
//
// A provider may have a page of its own: a folder it names in what it says
// of itself (`"page": "C:\\…"`). Peek serves it here at /p/<name>/, so it
// runs as this machine's origin, never the hosted client's: a frame there
// cannot reach the hosted client's tokens. What the page learns of this
// machine, its provider (running here, as peek's user) had already.
//
// The page talks to its provider on a socket of its own, with a ticket the
// client that shows it asked for: good for that provider only, and never
// the token itself.

/// How long a ticket lasts.
const TICKET_FOR: Duration = Duration::from_secs(12 * 60 * 60);

fn current_page(name: &str, link: Option<&Link>) -> Option<Page> {
    provider_page(name, link.and_then(Link::about).as_ref())
}

fn frame_scope<'a>(shared: &'a Shared, name: &'a str, link: Option<&'a Link>) -> FrameScope<'a> {
    FrameScope {
        provider: name,
        installation: link.map_or("manager", |l| &l.installation),
        view_only: shared.view_only,
        host_token: shared.token.as_deref(),
    }
}

/// A ticket for a provider's page: asked for with a token, as a request to
/// the provider is.
async fn frame_ticket(
    State(shared): State<Arc<Shared>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let cors = cors(&shared, &headers);
    let reply = |status: StatusCode, body: serde_json::Value| {
        (status, cors.clone(), [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], body.to_string())
            .into_response()
    };
    let web = from_web(&shared, &headers);
    if headers.contains_key(header::ORIGIN) && !web && !origin_ok(&headers, shared.token.is_none()) {
        return reply(StatusCode::FORBIDDEN, serde_json::json!({ "error": "origin" }));
    }
    let req;
    let given = match bearer_token(&headers) {
        Some(token) => token,
        None => {
            req = serde_json::from_slice::<serde_json::Value>(&body).unwrap_or_default();
            req["token"].as_str().unwrap_or_default()
        }
    };
    let Some(access) = authenticate(&shared, given, web) else {
        return reply(StatusCode::FORBIDDEN, serde_json::json!({ "error": "token" }));
    };
    let link = shared.plugins.get(&name);
    if current_page(&name, link.as_deref()).is_none() {
        return reply(StatusCode::NOT_FOUND, serde_json::json!({ "error": "no page" }));
    }
    let client = match &access { Access::Direct => None, Access::Paired(c) => Some(c) };
    let ticket = shared.pairing.frame_ticket(frame_scope(&shared, &name, link.as_deref()), client, TICKET_FOR);
    let remote = matches!(access, Access::Paired(_)) && link.as_ref().and_then(|l| l.remote()).is_some();
    reply(StatusCode::OK, serde_json::json!({ "ticket": ticket, "path": format!("/p/{name}/"), "viewOnly": shared.view_only, "remote": remote }))
}

pub(crate) async fn page_sdk() -> impl IntoResponse {
    ([
        (header::CONTENT_TYPE, content_type("sdk.js")),
        (header::CACHE_CONTROL, "no-cache"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ], include_str!("page_sdk.js"))
}

async fn page_index(state: State<Arc<Shared>>, Path(name): Path<String>) -> Response {
    page(state, name, String::new()).await
}

async fn page_file(state: State<Arc<Shared>>, Path((name, path)): Path<(String, String)>) -> Response {
    page(state, name, path).await
}

/// A file of a provider's page. Only the hosted client, and this machine's
/// own pages, may frame it.
async fn page(State(shared): State<Arc<Shared>>, name: String, path: String) -> Response {
    serve_page(current_page(&name, shared.plugins.get(&name).as_deref()), path, &shared.web).await
}

pub(crate) async fn serve_page(page: Option<Page>, path: String, web: &[String]) -> Response {
    let mime = content_type(&path);
    let body = match page {
        Some(Page::Builtin(page)) if path.is_empty() || path == "index.html" => page.as_bytes().to_vec(),
        Some(Page::Folder(dir)) => {
            let Ok(Ok(body)) = tokio::task::spawn_blocking(move || {
                let file = page_path(&dir, &path).ok_or_else(|| std::io::Error::other("invalid page path"))?;
                let root = std::fs::canonicalize(&dir)?;
                let file = std::fs::canonicalize(file)?;
                if !file.starts_with(root) { return Err(std::io::Error::other("page path leaves its folder")); }
                std::fs::read(file)
            }).await else { return StatusCode::NOT_FOUND.into_response(); };
            body
        }
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    let ancestors = std::iter::once("frame-ancestors 'self'").chain(web.iter().map(String::as_str)).collect::<Vec<_>>().join(" ");
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if let Ok(v) = HeaderValue::from_str(&ancestors) {
        h.insert(header::CONTENT_SECURITY_POLICY, v);
    }
    (h, body).into_response()
}

/// The file a page's path names, inside its folder and nowhere else.
fn page_path(dir: &std::path::Path, path: &str) -> Option<std::path::PathBuf> {
    let path = if path.is_empty() || path.ends_with('/') { format!("{path}index.html") } else { path.to_string() };
    let mut file = dir.to_path_buf();
    for part in path.split('/') {
        let plain = !part.is_empty()
            && !part.starts_with('.')
            && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
        if !plain {
            return None;
        }
        file.push(part);
    }
    Some(file)
}

fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map_or("html", |(_, e)| e);
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// An image copied on the host, fetched once by the client it was offered to
/// (`clipimg` on its socket). The id is the secret, as with `frame_file`.
async fn clip_image(State(shared): State<Arc<Shared>>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let mut h = cors(&shared, &headers);
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    match shared.clip_offers.take(&id) {
        Some(png) => {
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
            (StatusCode::OK, h, png).into_response()
        }
        None => (StatusCode::NOT_FOUND, h, "This image is fetched or expired.").into_response(),
    }
}

/// A file a provider offered (`Link::offer`), streamed once as a download:
/// the browser's own download manager takes it from there, however big.
async fn frame_file(State(shared): State<Arc<Shared>>, Path((name, id)): Path<(String, String)>) -> Response {
    send_offer(shared.plugins.get(&name), name, id).await
}

pub(crate) async fn send_offer(link: Option<Arc<Link>>, name: String, id: String) -> Response {
    let Some((path, file_name)) = link.and_then(|link| link.take_offer(&id)) else {
        return (StatusCode::NOT_FOUND, "This link is used or expired.").into_response();
    };
    let opened = tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(&path)?;
        let len = file.metadata()?.len();
        Ok::<_, std::io::Error>((file, len))
    })
    .await;
    let Ok(Ok((mut file, len))) = opened else {
        return (StatusCode::NOT_FOUND, "The file cannot be read.").into_response();
    };
    crate::log!("{name}: sending {file_name} ({len} bytes)");
    let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<Bytes>>(8);
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut buf = vec![0u8; 256 << 10];
        loop {
            match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.blocking_send(Ok(Bytes::copy_from_slice(&buf[..n]))).is_err() {
                        break; // the browser went away
                    }
                }
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    break;
                }
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|chunk| (chunk, rx)) });
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if let Ok(v) = HeaderValue::from_str(&attachment(&file_name)) {
        h.insert(header::CONTENT_DISPOSITION, v);
    }
    (h, axum::body::Body::from_stream(stream)).into_response()
}

/// `Content-Disposition` for a download named `name`: a plain fallback, and
/// the name itself in UTF-8.
fn attachment(name: &str) -> String {
    let plain: String =
        name.chars().map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' }).collect();
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    format!("attachment; filename=\"{plain}\"; filename*=UTF-8''{encoded}")
}

/// A page's socket to its provider: text and binary both ways, as they
/// are. Only the page itself may open it (its Origin is this host), with a
/// ticket for that provider.
async fn frame_ws(
    State(shared): State<Arc<Shared>>,
    Path(name): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let ticket = query.get("ticket").map_or("", String::as_str);
    // Validate against exactly the link that will own the upgraded socket.
    let link = shared.plugins.get(&name);
    // A temporary stop during an update should trigger a retry, not renewal.
    if name != PLUGINS && link.is_none() { return StatusCode::NOT_FOUND.into_response(); }
    let scope = frame_scope(&shared, &name, link.as_deref());
    let access = if origin_ok(&headers, shared.token.is_none()) {
        shared.pairing.frame_access(ticket, scope)
    } else { None };
    let Some(access) = access else {
        return upgrade.on_upgrade(|mut socket| async move {
            let _ = socket
                .send(Message::Close(Some(CloseFrame { code: CLOSE_BAD_TOKEN, reason: "bad ticket".into() })))
                .await;
        });
    };
    if current_page(&name, link.as_deref()).is_none() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    upgrade.on_upgrade(move |mut socket| async move {
        let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
        // Interrupt an idle socket, a blocked send or a pending management reply.
        let revoked = tokio::select! {
            biased;
            () = access.revoked() => true,
            () = async {
                match &link {
                    Some(link) => frame_client(&mut socket, shared.view_only, link, id).await,
                    None => plugins_client(&mut socket, &shared).await,
                }
            } => false,
        };
        if revoked { close_revoked(&mut socket).await; }
        // Release the network connection before writing CLOSE to a provider pipe.
        drop(socket);
        if let Some(link) = link { link.close(id); }
    })
}

/// Stop retrying on an unpaired browser, even if other output was queued.
async fn close_revoked(socket: &mut (impl futures_util::Sink<Message> + Unpin)) {
    let close = Message::Close(Some(CloseFrame { code: CLOSE_BAD_TOKEN, reason: "unpaired".into() }));
    // A non-reading peer must not keep the connection alive.
    let _ = tokio::time::timeout(Duration::from_millis(250), socket.send(close)).await;
}

/// The plugins page's socket: pushes the current list immediately on connect,
/// then answers each request in turn.
async fn plugins_client(socket: &mut WebSocket, shared: &Shared) {
    let plugins = shared.plugins.clone();
    let initial = tokio::task::spawn_blocking(move || plugins.answer(&serde_json::json!({ "t": "list" })))
        .await
        .unwrap_or_default();
    if socket.send(Message::Text(initial.to_string().into())).await.is_err() {
        return;
    }
    while let Ok(Some(Ok(msg))) = tokio::time::timeout(DEAD_AFTER, socket.next()).await {
        match msg {
            Message::Text(text) => {
                let Ok(ask) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
                let plugins = shared.plugins.clone();
                // Installing fetches and copies: off the async threads.
                let answer = tokio::task::spawn_blocking(move || plugins.answer(&ask)).await.unwrap_or_default();
                if socket.send(Message::Text(answer.to_string().into())).await.is_err() {
                    break;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
}

pub(crate) async fn frame_client(socket: &mut WebSocket, view_only: bool, link: &Link, id: u64) {
    // Never let an unwatched or slow page accumulate an unlimited stream.
    // On overflow close the channel; silently dropping frames would lose ACKs.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Out>(8);
    let overflow = Arc::new(tokio::sync::Notify::new());
    let full = overflow.clone();
    let how = HashMap::from([("from".to_string(), "page".to_string())]);
    link.open(id, &how, Arc::new(move |out| {
        if tx.try_send(out).is_err() { full.notify_one(); }
    }));
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut last_read = tokio::time::Instant::now();
    loop {
        let msg = tokio::select! {
            _ = overflow.notified() => Message::Close(Some(CloseFrame { code: 1013, reason: "slow page; reconnect".into() })),
            _ = tokio::time::sleep_until(last_read + DEAD_AFTER) => break,
            out = rx.recv() => match out {
                Some(Out::Text(text)) => Message::Text(text.into()),
                Some(Out::Binary(bytes)) => Message::Binary(bytes.into()),
                None => Message::Close(Some(CloseFrame { code: 1012, reason: "provider restarted".into() })),
            },
            incoming = socket.next() => {
                last_read = tokio::time::Instant::now();
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if view_only && let Ok(ask) = serde_json::from_str::<serde_json::Value>(&text) && acts(&ask) {
                            let mut error = serde_json::json!({"t":"error", "why":VIEW_ONLY});
                            if let Some(id) = ask.get("ref") { error["ref"] = id.clone(); }
                            Message::Text(error.to_string().into())
                        } else { link.text(id, &text); continue; }
                    }
                    Some(Ok(Message::Binary(bytes))) if !view_only => { link.binary(id, &bytes); continue; }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => continue,
                }
            },
            _ = ping.tick() => Message::Ping(Default::default()),
        };
        let closing = matches!(msg, Message::Close(_));
        if !matches!(tokio::time::timeout(DEAD_AFTER, socket.send(msg)).await, Ok(Ok(()))) || closing { break; }
    }
}

/// A new pairing code, with the link that uses it.
pub fn pairing_offer(shared: &Shared) -> serde_json::Value {
    let code = match shared.pairing.new_code() {
        Ok(code) => code,
        Err(e) => return serde_json::json!({ "error": e.to_string() }),
    };
    let name = pairing::machine_name();
    let ts_name = pairing::tailscale_name();
    let host = ts_name.as_deref().and_then(|host| {
        let status = pairing::tailscale_cmd().and_then(|ts| pairing::serve_status(ts).ok())?;
        let port = pairing::peek_port(&status, host, &shared.serve_target)?;
        Some(pairing::serve_host(host, port))
    });
    let serve_unset = ts_name.is_some() && host.is_none();
    let link = match (shared.web.first(), &host) {
        (Some(web), Some(host)) => Some(pairing::pair_link(web, host, &name, &code)),
        _ => None,
    };
    let own = host.as_deref().map(|host| pairing::own_link(host, &code));
    // Its own page on this network, for when Tailscale is not up. Without a
    // token only Tailscale gets in, so there is none.
    let lan: Vec<String> = match shared.token {
        Some(_) => lan_addresses(shared.listen.ip())
            .into_iter()
            .map(|ip| format!("http://{}/#code={}", SocketAddr::new(ip, shared.listen.port()), pairing::format_code(&code)))
            .collect(),
        None => Vec::new(),
    };
    serde_json::json!({
        "code": pairing::format_code(&code),
        "expires": pairing::CODE_TTL.as_secs(),
        "host": host,
        "name": name,
        "web": shared.web.first(),
        "link": link,
        "own": own,
        "lan": lan,
        "serve_unset": serve_unset,
        "tailscale_only": shared.token.is_none(),
    })
}

/// This machine's addresses on private networks that a peek listening on
/// `bind` answers on: not loopback, and not Tailscale's, which has a name.
pub fn lan_addresses(bind: IpAddr) -> Vec<IpAddr> {
    let lan = |ip: &IpAddr| ip.is_ipv4() && !ip.is_loopback() && !tailnet(*ip) && allowed(*ip);
    if !bind.is_unspecified() {
        return Some(bind).filter(lan).into_iter().collect();
    }
    own_addresses().into_iter().filter(lan).collect()
}

/// This machine's IPv4 addresses that another device could reach it at:
/// none of loopback, nor of the bridges containers and virtual machines get.
pub fn own_addresses() -> Vec<IpAddr> {
    let mut ips: Vec<IpAddr> = if_addrs::get_if_addrs()
        .map(|all| all.iter().filter(|a| !virtual_bridge(&a.name)).map(|a| a.ip()).collect())
        .unwrap_or_default();
    ips.retain(|ip| ip.is_ipv4() && !ip.is_loopback());
    ips.dedup();
    ips
}

/// A bridge to containers or virtual machines on this machine, by the name
/// its tool gives it (Docker, libvirt, LXC, Podman, VirtualBox, VMware, and
/// on Windows WSL's and Hyper-V's Default Switch). A bridge to the real
/// network (br0, a Hyper-V external switch) keeps its address.
pub fn virtual_bridge(name: &str) -> bool {
    const NAMES: [&str; 17] = [
        "docker", "br-", "veth", "virbr", "vnet", "vmnet", "vboxnet", "cni", "flannel", "podman", "lxcbr", "lxdbr",
        "incusbr", "vEthernet (WSL", "vEthernet (Default Switch)", "VirtualBox Host-Only", "VMware Network Adapter",
    ];
    NAMES.iter().any(|n| name.starts_with(n))
}

/// Requests from `peek` commands on this machine: they hold the secret in
/// the config folder, and browsers (which send an Origin) are refused.
fn local_ok(shared: &Shared, headers: &HeaderMap) -> bool {
    let bearer = header_str(headers, header::AUTHORIZATION).and_then(|v| v.strip_prefix("Bearer "));
    !headers.contains_key(header::ORIGIN) && bearer.is_some_and(|b| token_matches(b, &shared.pairing.local_secret))
}

async fn local_pair_code(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    if !local_ok(&shared, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let offer = tokio::task::spawn_blocking(move || pairing_offer(&shared)).await.unwrap_or_default();
    ([(header::CONTENT_TYPE, "application/json")], offer.to_string()).into_response()
}

async fn local_clients(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    if !local_ok(&shared, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let list = serde_json::to_string(&shared.pairing.list()).unwrap_or_default();
    ([(header::CONTENT_TYPE, "application/json")], list).into_response()
}

async fn local_logs(
    State(shared): State<Arc<Shared>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if !local_ok(&shared, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let number = |key: &str| query.get(key).and_then(|v| v.parse::<u64>().ok());
    let (last, lines) = crate::recent_log(number("after").unwrap_or(0), number("limit").unwrap_or(50) as usize);
    let file = crate::LOG_PATH.get().map(|p| p.display().to_string());
    let body = serde_json::json!({ "last": last, "lines": lines, "file": file });
    ([(header::CONTENT_TYPE, "application/json")], body.to_string()).into_response()
}

/// After `peek plugin add` or `remove`: start and stop providers to match.
async fn local_plugins_reload(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    if !local_ok(&shared, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let plugins = shared.plugins.clone();
    let _ = tokio::task::spawn_blocking(move || plugins.reconcile()).await;
    StatusCode::NO_CONTENT.into_response()
}

async fn local_revoke(State(shared): State<Arc<Shared>>, headers: HeaderMap, body: Bytes) -> Response {
    if !local_ok(&shared, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let id = String::from_utf8_lossy(&body).trim().to_string();
    if shared.pairing.revoke(&id) {
        crate::engine::invalidate_preview();
        crate::log!("unpaired browser {id}");
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}

async fn ws(
    State(shared): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let addr = peer.remote;
    let web = from_web(&shared, &headers);
    if !web && !origin_ok(&headers, shared.token.is_none()) {
        let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or("none");
        crate::log!("rejected socket from {} with origin {origin}", addr.ip());
        // Upgrade only to say why, so our own page stops retrying.
        return upgrade.on_upgrade(|mut socket| async move {
            let _ = socket
                .send(Message::Close(Some(CloseFrame { code: CLOSE_BAD_ORIGIN, reason: "bad origin".into() })))
                .await;
        });
    }
    upgrade
        .max_message_size((MAX_CLIPBOARD * 4).max(MAX_CLIPBOARD_IMAGE) + 4096)
        .on_upgrade(move |socket| client(socket, shared, query, peer, web))
}

/// The messages the server answers itself, or passes to a provider by
/// name. Everything else a client says belongs to the screen.
#[derive(Deserialize)]
#[serde(tag = "t")]
enum CoreMsg {
    /// Open this socket's channel on a provider. What the provider sends
    /// on it comes back as `{"t":"from","p":name,"m":...}`.
    #[serde(rename = "open")]
    Open { p: String },
    /// A message for that provider, on that channel.
    #[serde(rename = "to")]
    To { p: String, m: serde_json::Value },
    #[serde(rename = "close")]
    Close { p: String },
    /// Answered straight away, for the client's round-trip measurement.
    #[serde(rename = "ping")]
    Ping { n: u32 },
    /// A one-time code for pairing another browser through the hosted client.
    #[serde(rename = "paircode")]
    PairCode,
    /// Ctrl+Alt+Del, which only the core (as the Windows service) can send.
    #[serde(rename = "sas")]
    Sas,
}

impl CoreMsg {
    fn parse(text: &str) -> Option<Self> {
        match message_tag(text)?.as_ref() {
            "open" | "to" | "close" | "ping" | "paircode" | "sas" => serde_json::from_str(text).ok(),
            _ => None,
        }
    }
}

/// Look only as far as the tag. Browser messages put it first, so the
/// screen's input and acknowledgements can skip core deserialization.
fn message_tag(text: &str) -> Option<Cow<'_, str>> {
    let text = text.trim_ascii_start();
    // Serde also accepts internally tagged messages as sequences.
    if let Some(mut rest) = text.strip_prefix('[') {
        return take_json_string(&mut rest);
    }
    let mut rest = text.strip_prefix('{')?;
    loop {
        let key = take_json_string(&mut rest)?;
        rest = rest.trim_ascii_start().strip_prefix(':')?;
        if key == "t" {
            return take_json_string(&mut rest);
        }
        take_json::<serde::de::IgnoredAny>(&mut rest)?;
        rest = rest.trim_ascii_start().strip_prefix(',')?;
    }
}

fn take_json_string<'a>(text: &mut &'a str) -> Option<Cow<'a, str>> {
    let (value, rest) = text.trim_ascii_start().strip_prefix('"')?.split_once('"')?;
    if !value.contains('\\') {
        *text = rest;
        return Some(Cow::Borrowed(value));
    }
    #[derive(Deserialize)]
    struct JsonString<'a>(#[serde(borrow)] Cow<'a, str>);
    take_json::<JsonString<'a>>(text).map(|value| value.0)
}

fn take_json<'a, T: Deserialize<'a>>(text: &mut &'a str) -> Option<T> {
    let mut values = serde_json::Deserializer::from_str(text).into_iter::<T>();
    let value = values.next()?.ok()?;
    *text = &text[values.byte_offset()..];
    Some(value)
}

/// Where a provider's messages on a socket's channel go: onto the socket,
/// marked with the provider's name. A provider speaks JSON here; anything
/// else of its is dropped, as there is nowhere to put the name.
fn from_provider(name: &str, tx: tokio::sync::mpsc::UnboundedSender<Out>) -> screen::Sink {
    let head = format!(r#"{{"t":"from","p":{},"m":"#, serde_json::Value::from(name));
    Arc::new(move |out| {
        if let Out::Text(text) = out
            && serde_json::from_str::<serde::de::IgnoredAny>(&text).is_ok()
        {
            let _ = tx.send(Out::Text(format!("{head}{text}}}")));
        }
    })
}

/// `web`: opened by the hosted client, which always needs a token (a paired
/// one, or the host's own), even on a host started with `--no-token`.
async fn client(mut socket: WebSocket, shared: Arc<Shared>, query: HashMap<String, String>, peer: Peer, web: bool) {
    let addr = peer.remote;
    let given = query.get("token").map_or("", String::as_str);
    let Some(access) = authenticate(&shared, given, web) else {
        crate::log!("bad token from {}", addr.ip());
        let _ = socket
            .send(Message::Close(Some(CloseFrame { code: CLOSE_BAD_TOKEN, reason: "bad token".into() })))
            .await;
        return;
    };

    if query.get("v").map(String::as_str) != Some(PROTOCOL) {
        // A tab left open across a host upgrade: its script predates this protocol.
        let _ = socket
            .send(Message::Close(Some(CloseFrame { code: CLOSE_OUTDATED, reason: "client out of date".into() })))
            .await;
        return;
    }

    // The client fetches images copied on the host over HTTP rather than in
    // the socket, where a big one would hold up the frames behind it.
    let clip_url = query.get("clipurl").is_some_and(|v| v == "1");
    let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
    if query.get("vis").is_none_or(|v| v != "0") {
        shared.plugins.set_screen_visible(id, true);
    }
    // Loopback sockets behind `tailscale serve` (or another local proxy) only
    // observe the localhost hop, whose sub-millisecond RTT and huge delivery
    // rate mislead TCP_INFO pacing and window sizing for the real client path.
    let tcp = peer.tcp.filter(|_| !canonical(addr.ip()).is_loopback());
    if let Some(tcp) = &tcp {
        crate::tcp_tune::tune(tcp);
    }
    let (tx, mut rx) = unbounded_channel::<Out>();
    let reply = tx.clone();
    // The providers this socket has a channel on.
    let mut opened: HashMap<String, String> = HashMap::new();
    // Keep the screen bounded even if a blocked writer stops draining.
    // Dropping a committed delta would invalidate later copies and cache hits.
    let (frames, mut pictures) = tokio::sync::mpsc::channel(16);
    let overflow = Arc::new(tokio::sync::Notify::new());
    let transport = Arc::new(screen::Transport::new(tcp.clone()));
    let full = overflow.clone();
    let screen_sink: screen::Sink = Arc::new(move |out| {
        if frames.try_send(out).is_err() { full.notify_one(); }
    });
    let mut session = match &shared.screen {
        Screen::Here(screen) => Some(screen::open_socket(screen, id, &query, screen_sink, Some(transport.clone()))),
        Screen::Provider(link) => {
            // The service provider reserves each wave against browser
            // ACKs before it crosses the process boundary.
            link.open_to(id, &query, tx);
            None
        }
    };
    match &access {
        Access::Paired(c) => crate::log!("client connected: {} ({})", addr.ip(), c.label),
        Access::Direct => crate::log!("client connected: {}", addr.ip()),
    }

    let (sink, stream) = socket.split();
    let revoked = access.revoked();
    tokio::pin!(revoked);
    let stopped = async {
        tokio::select! {
            _ = &mut revoked => true,
            _ = overflow.notified() => false,
        }
    };
    tokio::pin!(stopped);
    let mut stream = stream.take_until(stopped);
    // The writer owns the sink for its whole lifetime. On revocation we
    // abort it and reclaim the sink, bypassing queued frames and blocked sends.
    let sink = Arc::new(tokio::sync::Mutex::new(sink));
    let output = sink.clone();
    let clips = shared.clone();
    let writer = tokio::spawn(async move {
        let mut sink = output.lock().await;
        let mut ping = tokio::time::interval(PING_EVERY);
        loop {
            let out = tokio::select! {
                out = pictures.recv(), if matches!(clips.screen, Screen::Here(_)) => out,
                _ = transport.ready.notified() => match transport.claim(&mut pictures) {
                    Some((out, seq)) => {
                        if let (Some(seq), Screen::Here(screen), Out::Binary(msg)) = (seq, &clips.screen, &out) {
                            screen.wave_started(id, seq, msg.len());
                        }
                        Some(out)
                    }
                    None => continue,
                },
                out = rx.recv() => out,
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Default::default())).await.is_err() { break; }
                    continue;
                }
            };
            let msg = match out {
                Some(Out::Text(text)) => Message::Text(text.into()),
                Some(Out::Binary(mut bytes)) if clip_url && bytes.len() > 1 && bytes[0] == BIN_OUT_CLIPBOARD_PNG => {
                    bytes.remove(0);
                    match clips.clip_offers.put(bytes) {
                        Some(id) => Message::Text(serde_json::json!({ "t": "clipimg", "id": id }).to_string().into()),
                        None => continue,
                    }
                }
                Some(Out::Binary(bytes)) => Message::Binary(bytes.into()),
                None => break,
            };
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut last_service_sample: Option<Instant> = None;
    // Browsers answer pings on their own, so silence means the client is gone.
    while let Ok(Some(Ok(msg))) = tokio::time::timeout(DEAD_AFTER, stream.next()).await {
        let text = match msg {
            Message::Text(text) => text,
            // A tile inventory is a screen capability, including for viewers.
            Message::Binary(bytes) => {
                if bytes.first() == Some(&screen::BIN_INVENTORY) {
                    if bytes.len() > 1 + crate::engine::opfs_cache::MAX_INVENTORY { continue; }
                } else if shared.view_only { continue; }
                match (&shared.screen, &mut session) {
                    (Screen::Here(screen), Some(session)) => session.binary(screen, &bytes),
                    (Screen::Provider(link), _) => link.binary(id, &bytes),
                    (Screen::Here(_), None) => {}
                }
                continue;
            }
            Message::Close(_) => break,
            _ => continue,
        };
        match CoreMsg::parse(&text) {
            Some(CoreMsg::Open { p }) => {
                if let Some(link) = shared.plugins.get(&p) {
                    opened.insert(p.clone(), link.installation.clone());
                    link.open(id, &HashMap::new(), from_provider(&p, reply.clone()));
                }
            }
            Some(CoreMsg::To { p, m }) => {
                let Some(installation) = opened.get(&p) else { continue };
                if shared.view_only && acts(&m) {
                    let refused = serde_json::json!({ "t": "error", "why": VIEW_ONLY });
                    from_provider(&p, reply.clone())(Out::Text(refused.to_string()));
                } else if m == serde_json::json!({ "t": "view", "place": "page" }) {
                    shared.plugins.watch_page(&p, id, installation, from_provider(&p, reply.clone()));
                } else if let Some(link) = shared.plugins.get(&p).filter(|l| &l.installation == installation) {
                    link.text(id, &m.to_string());
                } else {
                    from_provider(&p, reply.clone())(Out::Text(r#"{"t":"error","why":"provider changed or unavailable"}"#.into()));
                }
            }
            Some(CoreMsg::Close { p }) => {
                if opened.remove(&p).is_some() {
                    shared.plugins.close_channel(p, id);
                }
            }
            Some(CoreMsg::PairCode) => {
                let shared = shared.clone();
                let reply = reply.clone();
                tokio::task::spawn_blocking(move || {
                    let mut offer = pairing_offer(&shared);
                    offer["t"] = "paircode".into();
                    let _ = reply.send(Out::Text(offer.to_string()));
                });
            }
            Some(CoreMsg::Sas) => {
                // Only the core can send it, and only as the Windows
                // service when policy allows; injected keys never reach.
                crate::log!("Ctrl+Alt+Del asked by {}", addr.ip());
                let refused = if shared.view_only {
                    Some("This machine is view-only.")
                } else {
                    match crate::platform::sas_state(shared.service) {
                        crate::platform::SasState::NotWindows => Some("Ctrl+Alt+Del is for Windows machines."),
                        crate::platform::SasState::Service => {
                            Some("Ctrl+Alt+Del needs peek running as a service: run peek install --service on the machine.")
                        }
                        crate::platform::SasState::Policy => {
                            Some("Windows does not let services send Ctrl+Alt+Del yet: turn on software Ctrl+Alt+Del for services (see peek's README).")
                        }
                        crate::platform::SasState::Ready => None,
                    }
                };
                match refused {
                    Some(why) => {
                        crate::log!("Ctrl+Alt+Del not sent: {why}");
                        let _ = reply.send(Out::Text(sas_answer(Some(why))));
                    }
                    None => {
                        // Reserve the slot before sending, so two sockets
                        // asking together still send only one.
                        let mut last = shared.sas_sent.lock().unwrap();
                        if sas_may_send(*last, Instant::now()) {
                            *last = Some(Instant::now());
                            drop(last);
                            let reply = reply.clone();
                            tokio::spawn(async move {
                                let answer = match tokio::task::spawn_blocking(crate::platform::send_sas).await {
                                    Ok(Ok(())) => {
                                        crate::log!("Ctrl+Alt+Del sent");
                                        sas_answer(None)
                                    }
                                    Ok(Err(why)) => {
                                        crate::log!("Ctrl+Alt+Del not sent: {why}");
                                        sas_answer(Some(why))
                                    }
                                    Err(e) => {
                                        crate::log!("Ctrl+Alt+Del not sent: {e}");
                                        sas_answer(Some("Sending Ctrl+Alt+Del failed."))
                                    }
                                };
                                let _ = reply.send(Out::Text(answer));
                            });
                        } else {
                            drop(last);
                            let why = "Sent a moment ago.";
                            crate::log!("Ctrl+Alt+Del not sent: {why}");
                            let _ = reply.send(Out::Text(sas_answer(Some(why))));
                        }
                    }
                }
            }
            Some(CoreMsg::Ping { n }) => {
                // Queued behind any frames already waiting, which is the
                // delay a fresh frame would see too.
                let _ = reply.send(Out::Text(serde_json::json!({ "t": "pong", "n": n }).to_string()));
            }
            None => {
                if text.contains("\"vis\"")
                    && let Ok(v) = serde_json::from_str::<serde_json::Value>(&text)
                    && v["t"] == "vis"
                    && let Some(vis) = v["v"].as_bool()
                {
                    shared.plugins.set_screen_visible(id, vis);
                }
                match (&shared.screen, &mut session) {
                    (Screen::Here(screen), Some(session)) => session.message(screen, &text),
                    (Screen::Provider(link), _) => {
                        // Only the service owns the socket. Send its latest
                        // path measurements to the capture provider with
                        // the draw ACK, entirely inside the private pipe.
                        if last_service_sample.is_none_or(|at| at.elapsed() >= Duration::from_millis(100))
                            && message_tag(&text).as_deref() == Some("ack")
                            && let Some(tcp) = tcp.as_deref()
                            && let Some(ack) = screen::provider_ack(&text, tcp)
                        {
                            last_service_sample = Some(Instant::now());
                            link.text(id, &ack);
                        } else {
                            link.text(id, &text);
                        }
                    }
                    (Screen::Here(_), None) => {}
                }
            }
        }
    }

    writer.abort();
    match (&shared.screen, session) {
        (Screen::Here(screen), Some(session)) => session.close(screen),
        (Screen::Provider(link), _) => link.close(id),
        (Screen::Here(_), None) => {}
    }
    if stream.take_result() == Some(true) {
        close_revoked(&mut *sink.lock().await).await;
    }
    drop((stream, sink));
    shared.plugins.set_screen_visible(id, false);
    for p in opened.into_keys() {
        shared.plugins.close_channel(p, id);
    }
    crate::log!("client disconnected: {}", addr.ip());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoding(values: &[&str]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for value in values {
            headers.append(header::ACCEPT_ENCODING, HeaderValue::from_str(value).unwrap());
        }
        headers
    }

    #[test]
    fn the_machine_page_prefers_the_best_acceptable_encoding() {
        use Encoding::{Brotli, Gzip, Identity};
        for (header, expected) in [
            ("gzip, deflate, br, zstd", Brotli), ("  Br ,\tGZip  ", Brotli), ("*", Brotli),
            ("br;q=1, *;q=0.1", Brotli), ("gzip;q=0, *", Brotli), ("br;q=0.1", Brotli),
            ("gzip;q=0.5, *", Brotli), ("br, identity", Brotli), ("br, *;q=0", Brotli),
            ("gzip", Gzip), ("gzip ; Q=1.000", Gzip), ("x-gzip", Gzip),
            ("br;q=0.2, gzip;q=0.3", Gzip), ("gzip;q=0.5, identity;q=0.5", Gzip),
            ("br;q=0, *", Gzip), ("br;q=abc, *", Gzip), ("br;q=0, gzip, identity;q=0", Gzip),
            ("", Identity), ("identity", Identity), ("deflate, zstd", Identity), ("gzips", Identity),
            ("gzip;q=0", Identity), ("gzip; q=0.000", Identity), ("GZIP;Q=0.0", Identity),
            ("gzip;q=2", Identity), ("gzip;q=abc", Identity), ("gzip;q=0;q=1", Identity),
            ("gzip;q", Identity), ("gzip;q=0.1234", Identity), ("gzip;q=-1", Identity),
            ("br;q=0.4, gzip;q=0.5, identity", Identity), ("gzip, gzip;q=0", Identity),
            ("br, br;q=0", Identity), ("br; q=0.000, gzip;q=0, *", Identity), (",;,", Identity),
            ("*;q=0, identity", Identity), ("*;q=0", Encoding::None),
            ("identity;q=0", Encoding::None), ("br;q=0, gzip;q=0, identity;q=0", Encoding::None),
        ] {
            assert_eq!(page_encoding(&encoding(&[header])), expected, "{header:?}");
        }
        assert_eq!(page_encoding(&HeaderMap::new()), Identity);
        assert_eq!(page_encoding(&encoding(&["gzip", "br"])), Brotli);
        assert_eq!(page_encoding(&encoding(&["gzip, br", "br;q=0"])), Gzip);
        assert_eq!(page_encoding(&encoding(&["gzip", "x-gzip;q=0"])), Identity);
        let mut odd = HeaderMap::new();
        odd.insert(header::ACCEPT_ENCODING, HeaderValue::from_bytes(b"gzip\xff").unwrap());
        assert_eq!(page_encoding(&odd), Identity);
    }

    #[test]
    fn the_brotli_page_expands_to_the_exact_embedded_page() {
        use std::process::{Command, Stdio};
        use std::io::Write;
        assert!(INDEX_BR.len() < INDEX_GZ.len());
        let mut child = Command::new(env!("PEEK_BUILD_JS"))
            .args(["-e", "process.stdout.write(require('node:zlib').brotliDecompressSync(require('node:fs').readFileSync(0)))"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(INDEX_BR).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success() && out.stdout == INDEX);
    }

    #[test]
    fn the_gzipped_machine_page_is_the_page_and_built_the_same_every_time() {
        use std::io::Read;
        assert!(INDEX_GZ.len() < INDEX.len());
        let mut back = Vec::new();
        flate2::read::GzDecoder::new(INDEX_GZ).read_to_end(&mut back).unwrap();
        assert!(back == INDEX, "gzip copy does not expand to the page");
        // Gzip header: magic, deflate, no flags (so no file name), zero mtime.
        assert_eq!(&INDEX_GZ[..8], &[0x1f, 0x8b, 8, 0, 0, 0, 0, 0]);
    }

    #[tokio::test]
    async fn the_machine_page_says_how_it_was_encoded_and_that_it_varies() {
        for (accept, coding, expected) in [
            (None, None, INDEX),
            (Some("gzip, br"), Some("br"), INDEX_BR),
            (Some("br;q=0, gzip"), Some("gzip"), INDEX_GZ),
            (Some("gzip;q=0, br;q=0"), None, INDEX),
            (Some("*;q=0"), None, &[][..]),
        ] {
            let mut req = Request::new(axum::body::Body::empty());
            if let Some(a) = accept {
                *req.headers_mut() = encoding(&[a]);
            }
            let res = index(req).await;
            assert_eq!(res.status(), if expected.is_empty() { StatusCode::NOT_ACCEPTABLE } else { StatusCode::OK });
            let h = res.headers();
            assert_eq!(h[header::CONTENT_TYPE], "text/html; charset=utf-8");
            assert_eq!(h[header::CACHE_CONTROL], "no-cache");
            assert_eq!(h[header::VARY], "Accept-Encoding");
            assert_eq!(h.get(header::CONTENT_ENCODING).map(|v| v.to_str().unwrap()), coding, "{accept:?}");
            let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
            assert_eq!(&body[..], expected, "{accept:?}");
        }
    }

    #[tokio::test]
    async fn a_browser_that_has_the_machine_page_is_not_sent_it_again() {
        let get = async |accept: &str, tags: &[&str]| {
            let mut req = Request::new(axum::body::Body::empty());
            *req.headers_mut() = encoding(&[accept]);
            for tag in tags {
                req.headers_mut().append(header::IF_NONE_MATCH, HeaderValue::from_str(tag).unwrap());
            }
            let res = index(req).await;
            let (status, headers) = (res.status(), res.headers().clone());
            (status, headers, axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap().len())
        };
        let mut seen = std::collections::HashSet::new();
        for (accept, full) in [("br", INDEX_BR.len()), ("gzip", INDEX_GZ.len()), ("identity", INDEX.len())] {
            let (status, headers, len) = get(accept, &[]).await;
            assert_eq!((status, len), (StatusCode::OK, full));
            let tag = headers[header::ETAG].to_str().unwrap();
            assert!(tag.len() > 32 && tag.starts_with('"') && tag.ends_with('"'), "{tag}");
            assert!(seen.insert(tag.to_owned()), "each encoding needs its own tag");
            let (weak, list) = (format!("W/{tag}"), format!("\"old\" , {tag}"));
            for tags in [&[tag][..], &[&weak], &[&list], &["\"old\"", tag], &["*"]] {
                let (status, h, len) = get(accept, tags).await;
                assert_eq!((status, len), (StatusCode::NOT_MODIFIED, 0), "{tags:?}");
                assert_eq!(h[header::ETAG], tag);
                assert_eq!(h[header::CACHE_CONTROL], "no-cache");
                assert_eq!(h[header::VARY], "Accept-Encoding");
            }
            for tags in [&["\"old\""][..], &[tag.trim_matches('"')], &[""]] {
                assert_eq!(get(accept, tags).await.0, StatusCode::OK, "{tags:?}");
            }
        }
        // The page as another encoding is not the page this browser asked for.
        assert_eq!(get("br", &[INDEX_GZ_TAG]).await.0, StatusCode::OK);
        // Nothing acceptable stays an error, whatever the browser has.
        assert_eq!(get("*;q=0", &["*"]).await.0, StatusCode::NOT_ACCEPTABLE);
    }

    #[test]
    fn a_view_only_host_passes_on_looking_and_not_acting() {
        assert!(acts(&serde_json::json!({ "t": "do", "do": { "t": "anything" } })));
        assert!(acts(&serde_json::json!({ "t": "peer", "do": {} })));
        assert!(!acts(&serde_json::json!({ "t": "view", "place": "card" })));
        assert!(!acts(&serde_json::json!({ "t": "info" })));
    }

    #[test]
    fn a_providers_message_reaches_the_socket_under_its_name() {
        let (tx, mut rx) = unbounded_channel();
        let sink = from_provider("jobs", tx);
        sink(Out::Text(r#"{"t":"view"}"#.into()));
        // Not JSON, and not text: there is nowhere to put the name.
        sink(Out::Text("3 jobs".into()));
        sink(Out::Binary(vec![1, 2, 3]));
        assert!(matches!(rx.try_recv(), Ok(Out::Text(t)) if t == r#"{"t":"from","p":"jobs","m":{"t":"view"}}"#));
        assert!(rx.try_recv().is_err());
        // And a socket's messages for a provider are the server's to route.
        for text in [r#"{"t":"open","p":"jobs"}"#, r#"{"t":"to","p":"jobs","m":{"t":"view"}}"#, r#"{"t":"close","p":"jobs"}"#] {
            assert!(serde_json::from_str::<CoreMsg>(text).is_ok(), "{text}");
        }
    }

    #[test]
    fn built_in_pages_require_a_running_provider() {
        assert!(provider_page("files", None).is_none());
        assert!(current_page("files", Some(&Link::new("files"))).is_none());
        assert!(matches!(provider_page("files", Some(&serde_json::Map::new())), Some(Page::Builtin(p)) if p == peek_files::PAGE));
        assert!(matches!(provider_page("plugins", None), Some(Page::Builtin(_))));
    }

    #[test]
    fn a_page_serves_only_files_inside_its_folder() {
        let dir = std::path::Path::new("pages");
        assert_eq!(page_path(dir, ""), Some(dir.join("index.html")));
        assert_eq!(page_path(dir, "app/main.js"), Some(dir.join("app").join("main.js")));
        assert_eq!(page_path(dir, "app/"), Some(dir.join("app").join("index.html")));
        for bad in ["../secret", "a/../../b", ".hidden", "a//b", "C:/x", "a\\b", "%2e%2e/x"] {
            assert_eq!(page_path(dir, bad), None, "{bad}");
        }
    }

    #[test]
    fn a_download_keeps_its_name() {
        assert_eq!(attachment("report.pdf"), "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf");
        assert_eq!(
            attachment("a \"b\" é.txt"),
            "attachment; filename=\"a _b_ _.txt\"; filename*=UTF-8''a%20%22b%22%20%C3%A9.txt"
        );
    }

    #[test]
    fn only_private_addresses_are_allowed() {
        for ok in [
            "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.20",
            "100.64.0.1", "100.101.102.103", "100.127.255.255", "169.254.1.1", "::1",
            "fd7a:115c:a1e0::1", "fe80::1", "::ffff:192.168.1.5",
        ] {
            assert!(allowed(ok.parse().unwrap()), "{ok} should be allowed");
        }
        for bad in [
            "8.8.8.8", "172.32.0.1", "100.63.255.255", "100.128.0.1", "192.169.0.1",
            "2001:4860:4860::8888", "::ffff:8.8.8.8",
        ] {
            assert!(!allowed(bad.parse().unwrap()), "{bad} should be rejected");
        }
    }

    #[test]
    fn tailnet_connections() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let here = Some(ip("100.97.2.26"));
        assert!(tailnet_connection(ip("100.64.38.83"), here));
        assert!(tailnet_connection(ip("fd7a:115c:a1e0::5"), Some(ip("fd7a:115c:a1e0::1"))));
        assert!(tailnet_connection(ip("::ffff:100.64.38.83"), Some(ip("::ffff:100.97.2.26"))));
        assert!(tailnet_connection(ip("127.0.0.1"), Some(ip("127.0.0.1"))));
        // A LAN device posing as a tailnet address, reaching our LAN address.
        assert!(!tailnet_connection(ip("100.64.38.83"), Some(ip("192.168.1.10"))));
        assert!(!tailnet_connection(ip("192.168.1.20"), here));
        assert!(!tailnet_connection(ip("100.64.38.83"), None));
        assert!(!tailnet_connection(ip("fd00::1"), Some(ip("fd7a:115c:a1e0::1"))));
    }

    #[test]
    fn origin_checks() {
        let headers = |host: &str, origin: Option<&str>| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, host.parse().unwrap());
            if let Some(o) = origin {
                h.insert(header::ORIGIN, o.parse().unwrap());
            }
            h
        };
        for (host, origin) in [
            ("100.97.2.26:9182", "http://100.97.2.26:9182"),
            ("[fd7a:115c:a1e0::1]:9182", "http://[fd7a:115c:a1e0::1]:9182"),
            ("desktop-work-ar:9182", "http://DESKTOP-WORK-AR:9182"),
            ("desktop-work-ar.tail1234.ts.net:9182", "http://desktop-work-ar.tail1234.ts.net:9182"),
            // Through Tailscale Serve on a port other than 443.
            ("desktop-work-ar.tail1234.ts.net:8443", "https://desktop-work-ar.tail1234.ts.net:8443"),
            ("localhost:9182", "http://localhost:9182"),
        ] {
            assert!(origin_ok(&headers(host, Some(origin)), true), "{host} from {origin}");
        }
        // Another site, a missing Origin, a different port.
        assert!(!origin_ok(&headers("100.97.2.26:9182", Some("https://evil.example")), false));
        assert!(!origin_ok(&headers("100.97.2.26:9182", None), false));
        assert!(!origin_ok(&headers("100.97.2.26:9182", Some("http://100.97.2.26:8080")), false));
        // DNS rebinding: Origin and Host agree, but on a stranger's domain.
        let rebound = headers("evil.example:9182", Some("http://evil.example:9182"));
        assert!(origin_ok(&rebound, false));
        assert!(!origin_ok(&rebound, true));
    }

    #[test]
    fn the_server_answers_only_its_own_messages() {
        let core = |text: &str| {
            let parsed = CoreMsg::parse(text).is_some();
            assert_eq!(parsed, serde_json::from_str::<CoreMsg>(text).is_ok(), "{text}");
            parsed
        };
        assert!(core(r#"{"t":"ping","n":3}"#));
        assert!(core(r#"{"t":"paircode"}"#));
        assert!(core(r#"{"t": "ping", "n": 3}"#));
        assert!(core(r#" { "n":3,"t" : "ping" } "#));
        assert!(core(r#"{"extra":{"t":"ack"},"\u0074":"p\u0069ng","n":3}"#));
        assert!(core(r#"["ping",3]"#));
        for screen in [
            r#"{"t":"ack","s":7}"#,
            r#"{"s":7,"t": "ack","extra":{"t":"ping"}}"#,
            r#"{"t":"vis","v":true}"#,
            r#"{"t":"cfg","q":"high"}"#,
            r#"{"t":"m","x":0.5,"y":0.5}"#,
            r#"{"t":"k","c":"KeyA","d":1}"#,
            r#"{"t":"clip","s":"text"}"#,
            r#"{"t":"ping","t":"ack","n":3}"#,
            r#"{"t":"ping","n":3"#,
            r#"{"t":"ping","n":3} trailing"#,
            "not json",
        ] {
            assert!(!core(screen), "{screen} is for the screen");
        }
    }

    #[test]
    fn a_sas_message_is_the_servers_and_only_once_a_while() {
        assert!(matches!(CoreMsg::parse(r#"{"t":"sas"}"#), Some(CoreMsg::Sas)));
        let now = Instant::now();
        assert!(sas_may_send(None, now));
        assert!(!sas_may_send(Some(now), now));
        assert!(!sas_may_send(Some(now), now + SAS_EVERY - Duration::from_millis(1)));
        assert!(sas_may_send(Some(now), now + SAS_EVERY));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&sas_answer(None)).unwrap(),
            serde_json::json!({ "t": "sas", "ok": true })
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&sas_answer(Some("Sent a moment ago."))).unwrap(),
            serde_json::json!({ "t": "sas", "ok": false, "why": "Sent a moment ago." })
        );
    }

    #[test]
    fn token_comparison() {
        assert!(token_matches("abc", "abc"));
        assert!(!token_matches("abd", "abc"));
        assert!(!token_matches("ab", "abc"));
        assert!(!token_matches("", "abc"));
    }

    #[test]
    fn bearer_token_parsing() {
        let mut headers = HeaderMap::new();
        assert_eq!(bearer_token(&headers), None);
        for value in ["Bearer abc", "bEaReR abc", "  Bearer   abc  "] {
            headers.insert(header::AUTHORIZATION, HeaderValue::from_static(value));
            assert_eq!(bearer_token(&headers), Some("abc"), "{value:?}");
        }
        for value in ["Basic abc", "Bearer", "Bearer   ", "Bearerabc", ""] {
            headers.insert(header::AUTHORIZATION, HeaderValue::from_static(value));
            assert_eq!(bearer_token(&headers), None, "{value:?}");
        }
    }

    #[tokio::test]
    async fn http_api_accepts_bearer_and_body_tokens() {
        let dir = std::env::temp_dir().join(format!("peek-http-{}", pairing::random_hex(6).unwrap()));
        let listen: SocketAddr = "127.0.0.1:9182".parse().unwrap();
        let shared = Arc::new(Shared {
            token: Some("test-token".into()),
            web: vec!["https://peek.example.com".into()],
            serve_target: pairing::serve_target(listen.ip(), listen.port()),
            listen,
            pairing: Pairing::load(&dir).unwrap(),
            screen: Screen::Provider(Link::new("screen")),
            plugins: crate::plugins::Plugins::start(crate::plugins::Catalog::new(dir.clone(), vec![]), true),
            view_only: true,
            service: false,
            sas_sent: Mutex::new(None),
            next_id: AtomicU64::new(1),
            clip_offers: ClipOffers::default(),
            operations: Default::default(),
        });
        let state = State(shared.clone());
        let mut web = HeaderMap::new();
        web.insert(header::ORIGIN, HeaderValue::from_static("https://peek.example.com"));
        let allowed = preflight(state.clone(), web.clone()).await;
        assert_eq!(allowed.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS], "content-type, authorization, x-peek-grant, x-peek-source");

        let mut bearer = web.clone();
        bearer.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer test-token"));
        let with_body = Bytes::from_static(br#"{"t":"list","token":"test-token"}"#);
        let no_token = Bytes::from_static(br#"{"t":"list"}"#);
        for (headers, body) in [(web.clone(), with_body.clone()), (bearer.clone(), no_token)] {
            let res = provider(state.clone(), Path("missing".into()), headers.clone(), body.clone()).await;
            assert_eq!(res.status(), StatusCode::NOT_FOUND);
            let res = plugins_api(state.clone(), headers, body).await;
            assert_eq!(res.status(), StatusCode::OK);
        }
        let peer = ConnectInfo(Peer { remote: listen, local: Some(listen), tcp: None });
        for (headers, body) in [(web, with_body.clone()), (bearer.clone(), Bytes::new())] {
            let res = frame_ticket(state.clone(), Path(PLUGINS.into()), headers.clone(), body.clone()).await;
            assert_eq!(res.status(), StatusCode::OK);
            let res = update(state.clone(), peer.clone(), headers.clone(), body.clone()).await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN);
            let reply = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&reply).unwrap()["why"], VIEW_ONLY);
            let res = restart(state.clone(), headers, body).await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN);
            let reply = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&reply).unwrap()["why"], VIEW_ONLY);
        }
        bearer.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer wrong-token"));
        let res = frame_ticket(state.clone(), Path(PLUGINS.into()), bearer, with_body).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // A manager ticket issued over HTTP must retain the paired identity.
        let (client, token) = shared.pairing.redeem(&shared.pairing.new_code().unwrap(), "phone").ok().unwrap();
        let body = Bytes::from(serde_json::json!({"token": token}).to_string());
        let res = frame_ticket(state.clone(), Path(PLUGINS.into()), HeaderMap::new(), body).await;
        let reply = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
        let reply = serde_json::from_slice::<serde_json::Value>(&reply).unwrap();
        let ticket = reply["ticket"].as_str().unwrap();
        let scope = frame_scope(&shared, PLUGINS, None);
        assert!(shared.pairing.frame_access(ticket, scope).is_some());
        assert!(shared.pairing.revoke(&client.id));
        assert!(shared.pairing.frame_access(ticket, scope).is_none());

        let mut local = HeaderMap::new();
        local.insert(header::AUTHORIZATION, format!("Bearer {}", shared.pairing.local_secret).parse().unwrap());
        let res = update(state, peer, local, Bytes::from_static(br#"{"channel":"invalid"}"#)).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()["why"], "no such channel");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn clip_images_are_fetched_once() {
        let dir = std::env::temp_dir().join(format!("peek-clip-{}", pairing::random_hex(6).unwrap()));
        let listen: SocketAddr = "127.0.0.1:9182".parse().unwrap();
        let shared = Arc::new(Shared {
            token: Some("test-token".into()),
            web: vec!["https://peek.example.com".into()],
            serve_target: pairing::serve_target(listen.ip(), listen.port()),
            listen,
            pairing: Pairing::load(&dir).unwrap(),
            screen: Screen::Provider(Link::new("screen")),
            plugins: crate::plugins::Plugins::start(crate::plugins::Catalog::new(dir.clone(), vec![]), true),
            view_only: true,
            service: false,
            sas_sent: Mutex::new(None),
            next_id: AtomicU64::new(1),
            clip_offers: ClipOffers::default(),
            operations: Default::default(),
        });
        let state = State(shared.clone());
        let mut web = HeaderMap::new();
        web.insert(header::ORIGIN, HeaderValue::from_static("https://peek.example.com"));

        let id = shared.clip_offers.put(b"\x89PNG fake".to_vec()).unwrap();
        assert_eq!(id.len(), 32);
        let res = clip_image(state.clone(), Path(id.clone()), web.clone()).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://peek.example.com");
        let body = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
        assert_eq!(&body[..], b"\x89PNG fake");
        // Once only, and nothing under an id never given.
        let res = clip_image(state.clone(), Path(id), web.clone()).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://peek.example.com");
        let res = clip_image(state.clone(), Path("0".repeat(32)), web).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        std::fs::remove_dir_all(dir).unwrap();

        // Expired after a minute.
        let offers = ClipOffers::default();
        let start = Instant::now();
        let id = offers.put_at(vec![1], start).unwrap();
        assert_eq!(offers.take_at(&id, start + CLIP_OFFER_TTL), None);
        let id = offers.put_at(vec![1], start).unwrap();
        assert_eq!(offers.take_at(&id, start + CLIP_OFFER_TTL - Duration::from_secs(1)), Some(vec![1]));

        // At most CLIP_OFFERS_MAX wait; the oldest go first.
        let ids: Vec<String> = (0..CLIP_OFFERS_MAX + 2).map(|i| offers.put_at(vec![i as u8], start).unwrap()).collect();
        assert_eq!(offers.0.lock().unwrap().len(), CLIP_OFFERS_MAX);
        assert_eq!(offers.take_at(&ids[0], start), None);
        assert_eq!(offers.take_at(&ids[1], start), None);
        assert_eq!(offers.take_at(&ids[2], start), Some(vec![2]));

        // And at most CLIP_OFFERS_MAX_BYTES in all.
        let offers = ClipOffers::default();
        let big = |b: u8| vec![b; MAX_CLIPBOARD_IMAGE];
        let ids: Vec<String> = (0..5).map(|i| offers.put_at(big(i), start).unwrap()).collect();
        assert_eq!(offers.0.lock().unwrap().len(), 4);
        assert_eq!(offers.take_at(&ids[0], start), None);
        assert_eq!(offers.take_at(&ids[4], start).map(|png| png[0]), Some(4));
    }

    #[test]
    fn container_and_vm_bridges_are_not_listed() {
        for bridge in ["docker0", "br-3f2a9c", "veth12ab", "virbr0", "vboxnet0", "vEthernet (WSL (Hyper-V firewall))", "vEthernet (Default Switch)"] {
            assert!(virtual_bridge(bridge), "{bridge}");
        }
        for real in ["eth0", "enp5s0", "wlan0", "br0", "tailscale0", "Ethernet", "Wi-Fi", "vEthernet (External)"] {
            assert!(!virtual_bridge(real), "{real}");
        }
    }
}
