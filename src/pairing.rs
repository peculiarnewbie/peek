//! Pairing browsers with this host, for the hosted client: a page served
//! from another origin (by default https://peek.peculiarnewbie.com) that
//! connects straight to each paired machine at its Tailscale HTTPS name.
//!
//! The host makes a one-time code (`peek pair`, or "Pair a device" in a
//! connected client). The browser trades it for a token of its own, which
//! only that browser holds. Here only a hash of each token is kept, with a
//! label, so a browser can be unpaired on its own.

use std::collections::VecDeque;
use std::fmt::Write as _;
use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Codes use letters and digits that cannot be mistaken for one another.
const CODE_ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
/// 12 characters of 32 kinds: 60 bits, far beyond guessing in `CODE_TTL`.
const CODE_LEN: usize = 12;
pub const CODE_TTL: Duration = Duration::from_secs(5 * 60);
/// At most this many codes wait to be used at once; older ones lapse.
const MAX_CODES: usize = 8;
/// Wrong codes allowed per minute before every attempt is refused for a while.
const MAX_FAILURES: usize = 20;

#[derive(Clone, Serialize, Deserialize)]
pub struct Client {
    pub id: String,
    pub label: String,
    /// SHA-256 of the token, hex.
    hash: String,
    /// Unix seconds.
    pub created: u64,
    pub last_seen: u64,
    /// Shared by all authenticated copies, including sockets still upgrading.
    #[serde(skip)]
    revoked: tokio::sync::watch::Sender<bool>,
}

/// The authority behind a host token or a verified page ticket.
pub enum Access {
    Direct,
    Paired(Client),
}

impl Access {
    pub async fn revoked(&self) {
        match self {
            Self::Direct => std::future::pending().await,
            Self::Paired(client) => {
                let mut signal = client.revoked.subscribe();
                // wait_for checks the current value before waiting for a change.
                let _ = signal.wait_for(|revoked| *revoked).await;
            }
        }
    }
}

/// Authenticated context for a page socket. Only the issuer ID and expiry
/// travel with the signature. Credentials and installation IDs stay here.
#[derive(Clone, Copy)]
pub struct FrameScope<'a> {
    pub provider: &'a str,
    pub installation: &'a str,
    pub view_only: bool,
    pub host_token: Option<&'a str>,
}

struct Code {
    code: String,
    expires: Instant,
}

pub enum RedeemError {
    /// Unknown, used or expired.
    Invalid,
    /// Too many wrong codes lately.
    Busy,
}

pub struct Pairing {
    dir: PathBuf,
    /// Tells this machine apart from others in a browser's list, whatever
    /// address it is reached at.
    pub host_id: String,
    /// Lets `peek pair` on this machine ask the running host for codes.
    /// Only readable by this user.
    pub local_secret: String,
    clients: Mutex<Vec<Client>>,
    codes: Mutex<Vec<Code>>,
    failures: Mutex<VecDeque<Instant>>,
}

pub fn random_hex(bytes: usize) -> std::io::Result<String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(std::io::Error::other)?;
    Ok(hex(&buf))
}

fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(text, "{byte:02x}").unwrap();
    }
    text
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

/// HMAC-SHA256 (RFC 2104), using SHA-256's 64-byte block size.
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let hashed;
    let key = if key.len() > BLOCK {
        hashed = Sha256::digest(key);
        hashed.as_slice()
    } else {
        key
    };
    let mut inner = [0x36; BLOCK];
    let mut outer = [0x5c; BLOCK];
    for (i, byte) in key.iter().enumerate() {
        inner[i] ^= byte;
        outer[i] ^= byte;
    }
    let digest = Sha256::new().chain_update(inner).chain_update(message).finalize();
    Sha256::new().chain_update(outer).chain_update(digest).finalize().into()
}

/// Write a file other users cannot read, replacing it in one step.
fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    // The mode applies only to a file it creates, not to one left over.
    let _ = fs::remove_file(&tmp);
    {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        use std::io::Write;
        options.open(&tmp)?.write_all(contents.as_bytes())?;
    }
    fs::rename(tmp, path)
}

/// A file's trimmed contents, or `make()` written there first.
pub(crate) fn read_or_create(path: &Path, make: impl FnOnce() -> std::io::Result<String>) -> std::io::Result<String> {
    if let Ok(existing) = fs::read_to_string(path) {
        let existing = existing.trim();
        if !existing.is_empty() {
            return Ok(existing.to_string());
        }
    }
    let value = make()?;
    write_private(path, &format!("{value}\n"))?;
    Ok(value)
}

/// What a person typed or pasted as a code, as the code itself.
pub fn normalize_code(input: &str) -> String {
    input.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_uppercase()).collect()
}

/// A code as shown: XXXX-XXXX-XXXX.
pub fn format_code(code: &str) -> String {
    code.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

/// Constant-time comparison, so timing says nothing about how much matched.
pub fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Pairing {
    pub fn load(dir: &Path) -> std::io::Result<Self> {
        fs::create_dir_all(dir)?;
        let host_id = read_or_create(&dir.join("host-id"), || random_hex(8))?;
        let local_secret = read_or_create(&dir.join("local-secret"), || random_hex(24))?;
        let clients = match fs::read_to_string(dir.join("clients.json")) {
            Ok(text) => serde_json::from_str(&text).map_err(std::io::Error::other)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e),
        };
        Ok(Pairing {
            dir: dir.to_path_buf(),
            host_id,
            local_secret,
            clients: Mutex::new(clients),
            codes: Mutex::new(Vec::new()),
            failures: Mutex::new(VecDeque::new()),
        })
    }

    /// A paired ticket needs the same pairing on every new connection.
    /// Direct access follows the host token (or its tokenless mode).
    pub fn frame_ticket(&self, scope: FrameScope<'_>, client: Option<&Client>, lifetime: Duration) -> String {
        let expiry = now_secs() + lifetime.as_secs();
        let issuer = client.map_or("host", |c| &c.id);
        format!("{expiry:x}.{issuer}.{}", self.frame_signature(scope, client, expiry))
    }

    pub fn frame_access(&self, ticket: &str, scope: FrameScope<'_>) -> Option<Access> {
        let (expiry, signed) = ticket.split_once('.')?;
        let (issuer, signature) = signed.split_once('.')?;
        if expiry.len() > 16 || !expiry.bytes().all(|b| b.is_ascii_hexdigit()) || signature.len() != 64 {
            return None;
        }
        let expiry = u64::from_str_radix(expiry, 16).ok()?;
        if now_secs() >= expiry { return None; }
        if issuer == "host" {
            return same(signature, &self.frame_signature(scope, None, expiry)).then_some(Access::Direct);
        }
        let clients = self.clients.lock().unwrap();
        let client = clients.iter().find(|c| c.id == issuer)?;
        same(signature, &self.frame_signature(scope, Some(client), expiry))
            .then(|| Access::Paired(client.clone()))
    }

    fn frame_signature(&self, scope: FrameScope<'_>, client: Option<&Client>, expiry: u64) -> String {
        let FrameScope { provider, installation, view_only, host_token } = scope;
        let authority = match client {
            Some(c) => format!("client:{}:{}", c.id, c.hash),
            None => host_token.map_or_else(|| "tailnet".into(), |token| format!("host:{}", hash(token))),
        };
        let message = format!("peek-frame-ticket-v2\0{provider}\0{installation}\0{view_only}\0{authority}\0{expiry}");
        hex(&hmac_sha256(self.local_secret.as_bytes(), message.as_bytes()))
    }

    fn save(&self, clients: &[Client]) {
        let text = serde_json::to_string_pretty(clients).unwrap_or_default();
        if let Err(e) = write_private(&self.dir.join("clients.json"), &text) {
            crate::log!("cannot save paired browsers: {e}");
        }
    }

    /// A new one-time code, valid for `CODE_TTL`.
    pub fn new_code(&self) -> std::io::Result<String> {
        let mut bytes = [0u8; CODE_LEN];
        getrandom::fill(&mut bytes).map_err(std::io::Error::other)?;
        // 256 is a multiple of 32, so masking keeps every symbol equally likely.
        let code: String = bytes.iter().map(|b| CODE_ALPHABET[(b & 31) as usize] as char).collect();
        let mut codes = self.codes.lock().unwrap();
        let now = Instant::now();
        codes.retain(|c| c.expires > now);
        if codes.len() >= MAX_CODES {
            codes.remove(0);
        }
        codes.push(Code { code: code.clone(), expires: now + CODE_TTL });
        Ok(code)
    }

    /// Spend a code: the browser gets a token of its own, labelled `label`.
    pub fn redeem(&self, code: &str, label: &str) -> Result<(Client, String), RedeemError> {
        let now = Instant::now();
        {
            let mut failures = self.failures.lock().unwrap();
            while failures.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                failures.pop_front();
            }
            if failures.len() >= MAX_FAILURES {
                return Err(RedeemError::Busy);
            }
        }
        let code = normalize_code(code);
        let found = {
            let mut codes = self.codes.lock().unwrap();
            codes.retain(|c| c.expires > now);
            let position = codes.iter().position(|c| same(&c.code, &code));
            position.map(|i| codes.remove(i))
        };
        if found.is_none() {
            self.failures.lock().unwrap().push_back(now);
            return Err(RedeemError::Invalid);
        }
        let token = random_hex(32).map_err(|_| RedeemError::Invalid)?;
        let label: String = label.chars().filter(|c| !c.is_control()).take(80).collect();
        let client = Client {
            id: random_hex(4).map_err(|_| RedeemError::Invalid)?,
            label: if label.trim().is_empty() { "browser".into() } else { label.trim().to_string() },
            hash: hash(&token),
            created: now_secs(),
            last_seen: now_secs(),
            revoked: Default::default(),
        };
        let mut clients = self.clients.lock().unwrap();
        clients.push(client.clone());
        self.save(&clients);
        Ok((client, token))
    }

    /// The paired browser this token belongs to, if any.
    pub fn check(&self, token: &str) -> Option<Client> {
        if token.is_empty() {
            return None;
        }
        let hashed = hash(token);
        let mut clients = self.clients.lock().unwrap();
        let client = clients.iter_mut().find(|c| same(&c.hash, &hashed))?;
        let now = now_secs();
        if client.last_seen == now { return Some(client.clone()); }
        client.last_seen = now;
        let found = client.clone();
        self.save(&clients);
        Some(found)
    }

    pub fn list(&self) -> Vec<Client> {
        self.clients.lock().unwrap().clone()
    }

    /// Revoke under the same lock used to authenticate tokens and page tickets.
    pub fn revoke(&self, id: &str) -> bool {
        let mut clients = self.clients.lock().unwrap();
        let before = clients.len();
        clients.retain(|c| {
            if c.id != id { return true; }
            c.revoked.send_replace(true);
            false
        });
        let removed = clients.len() != before;
        if removed {
            self.save(&clients);
        }
        removed
    }
}

/// This machine's name, as people know it.
pub fn machine_name() -> String {
    let name = if cfg!(windows) {
        std::env::var("COMPUTERNAME").ok()
    } else {
        fs::read_to_string("/proc/sys/kernel/hostname").or_else(|_| fs::read_to_string("/etc/hostname")).ok()
    };
    name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| "peek".into())
}

/// The tailscale command, if Tailscale is installed.
pub fn tailscale_cmd() -> Option<&'static str> {
    let candidates: &[&'static str] = if cfg!(windows) {
        &["tailscale", r"C:\Program Files\Tailscale\tailscale.exe"]
    } else {
        &["tailscale"]
    };
    candidates
        .iter()
        .copied()
        .find(|cmd| std::process::Command::new(cmd).arg("version").output().is_ok_and(|o| o.status.success()))
}

/// This machine's Tailscale name (machine.tailnet.ts.net), which the hosted
/// client reaches over HTTPS through Tailscale Serve (`peek pair` sets it
/// up). `None` when Tailscale is not installed or up.
pub fn tailscale_name() -> Option<String> {
    let out = std::process::Command::new(tailscale_cmd()?).args(["status", "--json", "--peers=false"]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let status: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let name = status.get("Self")?.get("DNSName")?.as_str()?.trim_end_matches('.').to_string();
    (!name.is_empty()).then_some(name)
}

/// The HTTPS ports Tailscale Serve offers, the default first.
pub const SERVE_PORTS: [u16; 3] = [443, 8443, 10000];

/// What Tailscale Serve should pass to a peek listening here.
pub fn serve_target(bind: IpAddr, port: u16) -> String {
    let ip = if bind.is_unspecified() {
        if bind.is_ipv6() { IpAddr::from([0, 0, 0, 0, 0, 0, 0, 1]) } else { IpAddr::from([127, 0, 0, 1]) }
    } else {
        bind
    };
    format!("http://{}", SocketAddr::new(ip, port))
}

/// What Tailscale Serve does with one HTTPS port on this machine.
#[derive(Debug, PartialEq)]
pub enum Serve {
    /// It forwards to peek.
    Peek,
    /// It forwards somewhere else, which we leave alone.
    Other(String),
    Unset,
}

/// `tailscale serve status --json`.
pub fn serve_status(tailscale: &str) -> Result<serde_json::Value, String> {
    let out = std::process::Command::new(tailscale)
        .args(["serve", "status", "--json"])
        .output()
        .map_err(|e| format!("could not run tailscale: {e}"))?;
    if !out.status.success() {
        return Err(format!("`tailscale serve status` failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(serde_json::from_slice(&out.stdout).unwrap_or_default())
}

/// What Serve does with HTTPS port `port` of `host`, per `serve_status`.
pub fn serve_on(status: &serde_json::Value, host: &str, port: u16, target: &str) -> Serve {
    let web = &status["Web"][format!("{host}:{port}")]["Handlers"];
    if let Some(handlers) = web.as_object() {
        let proxy = |h: &serde_json::Value| h["Proxy"].as_str().unwrap_or("").trim_end_matches('/').to_string();
        return match handlers.get("/").map(proxy) {
            Some(p)
                if p == target
                    || p == target.replace("127.0.0.1", "localhost")
                    || p == target.replace("[::1]", "localhost") =>
            {
                Serve::Peek
            }
            Some(p) if !p.is_empty() => Serve::Other(p),
            _ => Serve::Other(format!("{} path(s)", handlers.len())),
        };
    }
    if !status["TCP"][port.to_string()].is_null() {
        return Serve::Other("a TCP forward".into());
    }
    Serve::Unset
}

/// The HTTPS port Serve passes to peek on, 443 if it does on several.
pub fn peek_port(status: &serde_json::Value, host: &str, target: &str) -> Option<u16> {
    SERVE_PORTS.into_iter().find(|&port| serve_on(status, host, port, target) == Serve::Peek)
}

/// Where the hosted client reaches peek: the Tailscale name, with the port
/// when Serve passes peek on one other than 443.
pub fn serve_host(name: &str, port: u16) -> String {
    if port == 443 { name.to_string() } else { format!("{name}:{port}") }
}

/// The link that pairs a browser through the hosted client.
pub fn pair_link(web: &str, host: &str, name: &str, code: &str) -> String {
    let enc = |s: &str| -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect()
    };
    format!("{web}/pair?host={}&name={}#code={}", enc(host), enc(name), format_code(code))
}

/// The link that pairs a browser with the client this machine serves itself.
pub fn own_link(host: &str, code: &str) -> String {
    format!("https://{host}/#code={}", format_code(code))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("peek-pairing-{}", random_hex(6).unwrap()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        assert_eq!(
            hex(&hmac_sha256(&[0x0b; 20], b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
        );
        assert_eq!(
            hex(&hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First")),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
        );
    }

    const FILES: FrameScope<'static> = FrameScope {
        provider: "files", installation: "built-in", view_only: false, host_token: Some("test token"),
    };

    #[test]
    fn frame_tickets_verify_until_expiry_and_only_for_their_scope() {
        let dir = temp_dir();
        let p = Pairing::load(&dir).unwrap();
        let ticket = p.frame_ticket(FILES, None, Duration::from_secs(60));
        assert!(p.frame_access(&ticket, FILES).is_some());
        for other in [
            FrameScope { provider: "processes", ..FILES },
            FrameScope { installation: "reinstalled", ..FILES },
            FrameScope { view_only: true, ..FILES },
            FrameScope { host_token: Some("rotated"), ..FILES },
            FrameScope { host_token: None, ..FILES },
        ] {
            assert!(p.frame_access(&ticket, other).is_none());
        }

        let (expiry, signature) = ticket.split_once(".host.").unwrap();
        let changed = if signature.starts_with('0') { '1' } else { '0' };
        let later = u64::from_str_radix(expiry, 16).unwrap() + 1;
        for invalid in [
            format!("{expiry}.host.{changed}{}", &signature[1..]),
            format!("{later:x}.host.{signature}"),
            format!("+{expiry}.host.{signature}"),
            format!("10000000000000000.host.{signature}"),
            format!("no-expiry.host.{signature}"),
            format!("{expiry}.{signature}"),
            format!("{ticket}.extra"),
            expiry.to_owned(),
            p.frame_ticket(FILES, None, Duration::ZERO),
        ] {
            assert!(p.frame_access(&invalid, FILES).is_none(), "{invalid}");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn frame_tickets_survive_reloading_the_same_config() {
        let dir = temp_dir();
        let ticket = Pairing::load(&dir).unwrap().frame_ticket(FILES, None, Duration::from_secs(60));
        let reloaded = Pairing::load(&dir).unwrap();
        assert!(reloaded.frame_access(&ticket, FILES).is_some());
        let other_dir = temp_dir();
        assert!(Pairing::load(&other_dir).unwrap().frame_access(&ticket, FILES).is_none());
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(other_dir).unwrap();
    }

    #[test]
    fn unpairing_invalidates_only_that_browsers_tickets_even_after_restart() {
        let dir = temp_dir();
        let p = Pairing::load(&dir).unwrap();
        let issue = |name| {
            let (client, _) = p.redeem(&p.new_code().unwrap(), name).ok().unwrap();
            let ticket = p.frame_ticket(FILES, Some(&client), Duration::from_secs(60));
            (client.id, ticket)
        };
        let (id, phone) = issue("phone");
        let (other, laptop) = issue("laptop");
        let direct = p.frame_ticket(FILES, None, Duration::from_secs(60));
        let p = Pairing::load(&dir).unwrap();
        assert!(p.frame_access(&phone, FILES).is_some());
        assert!(p.frame_access(&phone.replace(&id, &other), FILES).is_none());
        assert!(p.revoke(&id));
        assert!(p.frame_access(&phone, FILES).is_none());
        let _ = p.redeem(&p.new_code().unwrap(), "phone").ok().unwrap();
        let p = Pairing::load(&dir).unwrap();
        assert!(p.frame_access(&phone, FILES).is_none());
        assert!(p.frame_access(&laptop, FILES).is_some());
        assert!(p.frame_access(&direct, FILES).is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn unpairing_reaches_waiting_sockets_and_upgrades_still_in_progress() {
        use futures_util::FutureExt;
        let dir = temp_dir();
        let p = Pairing::load(&dir).unwrap();
        let (client, token) = p.redeem(&p.new_code().unwrap(), "phone").ok().unwrap();
        let ticket = p.frame_ticket(FILES, Some(&client), Duration::from_secs(60));
        let desktop = Access::Paired(p.check(&token).unwrap());
        let page = p.frame_access(&ticket, FILES).unwrap();
        let waiting = desktop.revoked();
        tokio::pin!(waiting);
        assert!(futures_util::poll!(&mut waiting).is_pending());
        assert!(p.revoke(&client.id));
        assert!(waiting.now_or_never().is_some());
        // The ticket was accepted, but its socket had not started listening.
        assert!(page.revoked().now_or_never().is_some());

        let (fresh, _) = p.redeem(&p.new_code().unwrap(), "phone").ok().unwrap();
        assert!(Access::Paired(fresh).revoked().now_or_never().is_none());
        assert!(Access::Direct.revoked().now_or_never().is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_code_pairs_once_and_the_token_then_works() {
        let dir = temp_dir();
        let p = Pairing::load(&dir).unwrap();
        let code = p.new_code().unwrap();
        assert_eq!(code.len(), CODE_LEN);
        let (client, token) = p.redeem(&format_code(&code).to_lowercase(), "phone").ok().unwrap();
        assert_eq!(client.label, "phone");
        assert!(matches!(p.redeem(&code, "again"), Err(RedeemError::Invalid)));
        assert_eq!(p.check(&token).unwrap().id, client.id);
        assert!(p.check("nope").is_none());
        // Survives a restart; the token itself is never stored.
        let reloaded = Pairing::load(&dir).unwrap();
        assert_eq!(reloaded.host_id, p.host_id);
        assert!(reloaded.check(&token).is_some());
        assert!(!fs::read_to_string(dir.join("clients.json")).unwrap().contains(&token));
        assert!(reloaded.revoke(&client.id));
        assert!(reloaded.check(&token).is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn guessing_is_cut_off() {
        let dir = temp_dir();
        let p = Pairing::load(&dir).unwrap();
        let code = p.new_code().unwrap();
        for _ in 0..MAX_FAILURES {
            assert!(matches!(p.redeem("AAAAAAAAAAAA", ""), Err(RedeemError::Invalid)));
        }
        assert!(matches!(p.redeem(&code, ""), Err(RedeemError::Busy)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn links_carry_the_code_in_the_fragment() {
        let link = pair_link("https://peek.example.com", "hp-book.tail1.ts.net", "hp book", "ABCDEFGHJKLM");
        assert_eq!(link, "https://peek.example.com/pair?host=hp-book.tail1.ts.net&name=hp%20book#code=ABCD-EFGH-JKLM");
        assert_eq!(own_link("hp-book.tail1.ts.net:8443", "ABCDEFGHJKLM"), "https://hp-book.tail1.ts.net:8443/#code=ABCD-EFGH-JKLM");
    }

    #[test]
    fn links_name_a_serve_port_other_than_443() {
        let host = serve_host("hp-book.tail1.ts.net", 8443);
        assert_eq!(serve_host("hp-book.tail1.ts.net", 443), "hp-book.tail1.ts.net");
        let link = pair_link("https://peek.example.com", &host, "hp", "ABCDEFGHJKLM");
        assert_eq!(link, "https://peek.example.com/pair?host=hp-book.tail1.ts.net%3A8443&name=hp#code=ABCD-EFGH-JKLM");
    }

    #[test]
    fn serve_status_per_port() {
        let host = "hp-book.tail1.ts.net";
        let target = serve_target("0.0.0.0".parse().unwrap(), 9182);
        assert_eq!(target, "http://127.0.0.1:9182");
        // As T3 Code leaves it on 443, with peek moved to 8443.
        let status = serde_json::json!({
            "TCP": { "443": { "HTTPS": true }, "8443": { "HTTPS": true } },
            "Web": {
                "hp-book.tail1.ts.net:443": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3773" } } },
                "hp-book.tail1.ts.net:8443": { "Handlers": { "/": { "Proxy": "http://localhost:9182/" } } },
            },
        });
        assert_eq!(serve_on(&status, host, 443, &target), Serve::Other("http://127.0.0.1:3773".into()));
        assert_eq!(serve_on(&status, host, 8443, &target), Serve::Peek);
        assert_eq!(serve_on(&status, host, 10000, &target), Serve::Unset);
        assert_eq!(peek_port(&status, host, &target), Some(8443));
        assert_eq!(peek_port(&status, host, "http://127.0.0.1:9183"), None);
        // A TCP forward with no web handler still takes the port.
        let tcp = serde_json::json!({ "TCP": { "10000": { "TCPForward": "127.0.0.1:22" } } });
        assert_eq!(serve_on(&tcp, host, 10000, &target), Serve::Other("a TCP forward".into()));
        assert_eq!(peek_port(&serde_json::Value::Null, host, &target), None);
        // IPv6 loopback and unspecified bind keep IPv6 loopback as the Serve target.
        assert_eq!(serve_target("::1".parse().unwrap(), 9182), "http://[::1]:9182");
        assert_eq!(serve_target("::".parse().unwrap(), 9182), "http://[::1]:9182");
        assert_eq!(serve_target("127.0.0.1".parse().unwrap(), 9182), "http://127.0.0.1:9182");
        assert_eq!(serve_on(&status, host, 8443, "http://[::1]:9182"), Serve::Peek);
    }
}
