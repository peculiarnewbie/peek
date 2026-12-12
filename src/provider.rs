//! Providers: what peek does beyond listening, each in a process of its own.
//!
//! The server is the core: it listens, authenticates and routes. A provider
//! is a process the core talks to over a pair of pipes (the provider's stdin
//! and stdout): another peek (`peek --provider <name>`), or any program
//! named in `providers.json`. A client's socket, or one request, is a
//! channel on a provider, and what the provider sends on that channel goes
//! back to it. The core knows a provider by its name and nothing else;
//! docs/providers.md says what a provider and a client say to each other.
//!
//! - `screen`: the engine, input and the clipboard. In the Windows service
//!   it runs in the session at the console, since the service has no
//!   display; elsewhere it is in the core's own process.
//! - `vitals`: processor, memory and storage.
//! - `power`: sleep, and waking another machine on the same network.
//!
//! A provider can end (the screen's goes with its session, at a sign-out or
//! a switch of user). The core and its sockets stay, and each open channel
//! is opened again on the next provider, as the client last had it.
//!
//! Messages on a pipe: u32 payload length, u8 kind, u64 channel
//! (little-endian), then the payload.
//!
//! - To the provider: `OPEN` (how to open the channel: the client's query,
//!   as JSON), `TEXT` and `BINARY` (a client's message, untouched), `CLOSE`.
//! - From it: `TEXT` and `BINARY` for the client, `STATE` (how to open this
//!   channel again as it is now, which the core keeps and does not read),
//!   `LOG` (a line for the core's log), and `ABOUT` (what the provider says
//!   of itself, as a JSON object, for `/.well-known/peek`), and `OFFER` (a
//!   file the client on that channel may download, once: see `Link::offer`).

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufReader, IoSlice, Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::mpsc::UnboundedSender;

use crate::engine::Out;
use crate::operations::RemoteSpec;
use crate::screen::{self, Sink};

/// How a provider's process is started.
#[derive(Clone)]
pub enum Start {
    /// `peek --provider <name>`, with these flags.
    Own { flags: Vec<String>, env: Vec<(String, String)> },
    /// Another program.
    Program(Program),
}

/// A program to start: the command, then its arguments; where it starts,
/// and what it is told in its environment beside what peek has.
#[derive(Clone, Default)]
pub struct Program {
    pub words: Vec<String>,
    pub dir: Option<std::path::PathBuf>,
    pub env: Vec<(String, String)>,
}

/// How many of a provider's log lines are kept, for the plugins page.
const KEEP_LOG: usize = 40;

/// Whether a provider runs, and what it said last.
#[derive(Default)]
struct Status {
    running: bool,
    starts: u32,
    /// How it last ended, or why it could not start.
    ended: Option<String>,
    log: std::collections::VecDeque<String>,
}

const OPEN: u8 = 1;
const CLOSE: u8 = 2;
const TEXT: u8 = 3;
const BINARY: u8 = 4;
const STATE: u8 = 5;
const LOG: u8 = 6;
const ABOUT: u8 = 7;
const OFFER: u8 = 8;
/// A host-originated, typed operation request. It is deliberately separate
/// from TEXT so a browser page cannot forge one through the generic socket.
const OPERATION: u8 = 9;
/// How long an offered file waits to be downloaded.
const OFFER_FOR: Duration = Duration::from_secs(60);
/// More than a provider has to say of itself.
pub(crate) const MAX_ABOUT: usize = 4096;
const HEADER: usize = 13;
/// Larger than any frame; a length above it means the stream is out of step.
const MAX_PAYLOAD: usize = 256 << 20;
/// How long before a provider that ended is started again: at first, and
/// at most, while it keeps ending.
const RESTART_FIRST: Duration = Duration::from_secs(1);
const RESTART_MAX: Duration = Duration::from_secs(60);
/// How long a request waits for a provider's answer.
const ANSWER_WITHIN: Duration = Duration::from_secs(10);

fn write_frame(w: &mut impl Write, kind: u8, channel: u64, payload: &[u8]) -> io::Result<()> {
    let mut head = [0u8; HEADER];
    head[0..4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    head[4] = kind;
    head[5..13].copy_from_slice(&channel.to_le_bytes());
    if payload.len() <= 4096 {
        // One write for a small message, so the reader wakes once.
        let mut whole = Vec::with_capacity(HEADER + payload.len());
        whole.extend_from_slice(&head);
        whole.extend_from_slice(payload);
        return w.write_all(&whole);
    }

    let mut parts = [IoSlice::new(&head), IoSlice::new(payload)];
    let mut remaining = &mut parts[..];
    while remaining.len() > 1 {
        match w.write_vectored(remaining) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => IoSlice::advance_slices(&mut remaining, n),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    if let Some(last) = remaining.first() {
        w.write_all(last)?;
    }
    Ok(())
}

fn read_frame(r: &mut impl Read) -> io::Result<(u8, u64, Vec<u8>)> {
    let mut head = [0u8; HEADER];
    r.read_exact(&mut head)?;
    let len = u32::from_le_bytes(head[0..4].try_into().unwrap()) as usize;
    if len > MAX_PAYLOAD {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    let channel = u64::from_le_bytes(head[5..13].try_into().unwrap());
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok((head[4], channel, payload))
}

// ---- the core's end ----

/// A provider's stdout, keeping its first bytes to show when they turn out
/// not to be peek messages. Its first read takes what there is, up to 64
/// bytes, so text shows more than a message header's worth.
struct Opening<R> {
    inner: R,
    first: Vec<u8>,
    /// How much of `first` has been passed on; `None` before the first read.
    served: Option<usize>,
}

impl<R: Read> Read for Opening<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let served = match self.served {
            Some(served) => served,
            None => {
                let mut head = [0u8; 64];
                let n = self.inner.read(&mut head)?;
                self.first.extend_from_slice(&head[..n]);
                0
            }
        };
        if served < self.first.len() {
            let n = buf.len().min(self.first.len() - served);
            buf[..n].copy_from_slice(&self.first[served..served + n]);
            self.served = Some(served + n);
            return Ok(n);
        }
        self.served = Some(served);
        self.inner.read(buf)
    }
}

struct Channel {
    /// The `OPEN` payload that opens this channel as it is now: the client's
    /// query at first, then whatever the provider last sent as `STATE`.
    open: Vec<u8>,
    sink: Sink,
    /// Only the standard Stats subscription can be replayed as a read.
    watch_page: bool,
    /// One-shot host operations must never be reopened after a provider
    /// restart. Ordinary page/card channels may be replayed.
    replay: bool,
}

const WATCH_PAGE: &[u8] = br#"{"t":"view","place":"page"}"#;

/// Development sees each child start (None), then its original announcements
/// before any private fields are removed for discovery.
pub type AboutObserver = Box<dyn Fn(Option<&[u8]>) + Send + Sync>;

/// The pipe to the provider, if there is one, and how many there have been.
type Pipe = (u64, Option<Box<dyn Write + Send>>);

/// Management reads the process status and its announcement together. With
/// no supervised process the default status serializes as null.
#[derive(Default)]
pub struct Snapshot {
    pub status: serde_json::Value,
    pub about: Option<serde_json::Map<String, serde_json::Value>>,
}

/// A provider's channels, and the process serving them at the moment.
pub struct Link {
    name: String,
    pub installation: String,
    /// Private declaration of the live receiver. Writers hold the pipe lock.
    remote: Mutex<Option<Arc<RemoteSpec>>>,
    /// Locked before `channels`, always.
    to: Mutex<Pipe>,
    channels: Mutex<HashMap<u64, Channel>>,
    /// What the current process announced, cleared when it leaves.
    about: Mutex<Option<serde_json::Map<String, serde_json::Value>>>,
    observe_about: Option<AboutObserver>,
    screen_active: std::sync::atomic::AtomicBool,
    /// Files offered for download, by link: the file, its name, until when.
    offers: Mutex<HashMap<String, (std::path::PathBuf, String, Instant)>>,
    status: Mutex<Status>,
    /// The provider's process while it runs, so that `stop` can end it.
    child: Mutex<Option<std::process::Child>>,
    /// Stopped for good: not started again.
    stopped: std::sync::atomic::AtomicBool,
    /// The folder it runs in, if not peek's: a relative page is in it.
    dir: std::sync::OnceLock<std::path::PathBuf>,
}

impl Link {
    /// A link with no provider yet. Channels opened on it wait for one.
    #[cfg(any(windows, test))]
    pub fn new(name: &str) -> Arc<Link> {
        Self::with_installation(name, "original", false, None)
    }

    fn with_installation(name: &str, installation: &str, screen_active: bool, observe_about: Option<AboutObserver>) -> Arc<Link> {
        Arc::new(Link {
            observe_about,
            name: name.into(), installation: installation.into(), remote: Mutex::default(), screen_active: screen_active.into(),
            to: Mutex::new((0, None)), channels: Mutex::default(), about: Mutex::default(), offers: Mutex::default(),
            status: Mutex::default(), child: Mutex::default(), stopped: Default::default(), dir: Default::default(),
        })
    }

    /// None until the current process sends ABOUT. Even an empty object counts.
    pub fn about(&self) -> Option<serde_json::Map<String, serde_json::Value>> {
        self.about.lock().unwrap().clone()
    }

    /// A validated private operation declaration from the provider's ABOUT.
    pub fn remote(&self) -> Option<Arc<RemoteSpec>> {
        self.remote.lock().unwrap().clone()
    }

    /// A link to a provider started here as a child of this process, and
    /// started again whenever it ends. `view_only`: the host ignores what
    /// clients do, which the child is told (`PEEK_VIEW_ONLY=1`).
    pub fn spawn(name: &str, start: Start, view_only: bool, installation: &str, screen_active: bool, observe_about: Option<AboutObserver>) -> Arc<Link> {
        let link = Link::with_installation(name, installation, screen_active, observe_about);
        if let Start::Program(Program { dir: Some(dir), .. }) = &start {
            let _ = link.dir.set(dir.clone());
        }
        let keep = link.clone();
        let name = name.to_string();
        let started = std::thread::Builder::new().name(format!("{name}-provider")).spawn(move || {
            let mut wait = RESTART_FIRST;
            loop {
                let since = Instant::now();
                let ended = match keep.start_child(&start, view_only) {
                    Ok(()) => {
                        let ended = keep.wait_child();
                        keep.detach(None);
                        keep.note(|s| s.running = false);
                        ended
                    }
                    Err(e) => format!("cannot start: {e}"),
                };
                if keep.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                    keep.note(|s| s.ended = Some("stopped".into()));
                    break;
                }
                crate::log!("{name}: the provider {ended}");
                keep.note(|s| { s.ended = Some(ended.clone()); s.log.push_back(ended); });
                // Quickly after a long run; ever more slowly while it keeps failing.
                wait = if since.elapsed() > RESTART_MAX { RESTART_FIRST } else { (wait * 2).min(RESTART_MAX) };
                std::thread::sleep(wait);
                if keep.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
            }
        });
        if let Err(e) = started {
            crate::log!("{}: cannot start the provider ({e})", link.name);
        }
        link
    }

    /// Wait for the running process to end, without holding it from `stop`.
    fn wait_child(&self) -> String {
        loop {
            {
                let mut child = self.child.lock().unwrap();
                let Some(c) = child.as_mut() else { return "was stopped".into() };
                match c.try_wait() {
                    Ok(Some(status)) => {
                        *child = None;
                        return format!("exited ({status})");
                    }
                    Ok(None) => {}
                    Err(e) => {
                        *child = None;
                        return format!("was lost ({e})");
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn note(&self, change: impl FnOnce(&mut Status)) {
        let mut status = self.status.lock().unwrap();
        change(&mut status);
        while status.log.len() > KEEP_LOG {
            status.log.pop_front();
        }
    }

    /// End the provider for good: its process, and the restarts.
    pub fn stop(&self) {
        self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.detach(None);
        // End page sockets too. Otherwise a restarted plugin leaves its pages
        // attached to this stopped link instead of reconnecting to the new one.
        self.channels.lock().unwrap().clear();
        self.note(|s| { s.running = false; s.ended = Some("stopped".into()); });
    }

    /// Whether it runs, how often it started, how it last ended, and its
    /// last log lines when requested by the full manager.
    pub fn snapshot(&self, with_log: bool) -> Snapshot {
        let s = self.status.lock().unwrap();
        let about = self.about();
        let mut status = serde_json::json!({
            "running": s.running, "ready": about.is_some(), "starts": s.starts, "ended": s.ended,
        });
        if with_log {
            status["log"] = serde_json::json!(s.log);
        }
        Snapshot { status, about }
    }

    fn start_child(self: &Arc<Self>, start: &Start, view_only: bool) -> io::Result<()> {
        use std::process::{Command, Stdio};
        let mut command = match start {
            Start::Own { flags, env } => {
                let mut command = Command::new(std::env::current_exe()?);
                command.args(["--provider", &self.name]).args(flags).envs(env.iter().map(|(k, v)| (k, v)));
                command
            }
            Start::Program(program) => {
                let (first, args) = program.words.split_first().ok_or_else(|| io::Error::other("no command"))?;
                let mut command = Command::new(first);
                command.args(args).envs(program.env.iter().map(|(k, v)| (k, v)));
                if let Some(dir) = &program.dir {
                    command.current_dir(dir);
                }
                command
            }
        };
        if view_only {
            command.env("PEEK_VIEW_ONLY", "1");
        }
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let (to, from, err) = {
            // Publish the child before releasing the lock so stop() can
            // reap it even when shutdown overlaps a spawn.
            let mut running = self.child.lock().unwrap();
            if self.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok(());
            }
            let mut child = command.spawn()?;
            let pipes = (child.stdin.take(), child.stdout.take(), child.stderr.take());
            *running = Some(child);
            if let Some(observe) = &self.observe_about { observe(None); }
            self.note(|s| { s.running = true; s.starts += 1; });
            pipes
        };
        if let (Some(to), Some(from)) = (to, from) {
            self.attach(to, from);
        }
        if let Some(err) = err {
            self.read_stderr(err);
        }
        Ok(())
    }

    /// The provider's stderr, a line at a time into its recent log (the
    /// plugins page shows it), and the first lines of each run into peek's
    /// own. Always read, so a provider never blocks on a full pipe.
    fn read_stderr(self: &Arc<Self>, from: impl Read + Send + 'static) {
        /// More of a line than anyone reads; the rest of it is dropped.
        const MAX_LINE: usize = 1000;
        /// Lines of each run that go to peek's log too, so a chatty provider
        /// cannot fill it.
        const TO_LOG: usize = 20;
        let link = self.clone();
        let started = std::thread::Builder::new().name(format!("stderr-{}", self.name)).spawn(move || {
            let (mut from, mut buf, mut line, mut lines) = (from, [0u8; 4096], Vec::new(), 0);
            let mut done = |line: &mut Vec<u8>| {
                let text = String::from_utf8_lossy(line).trim_end().to_string();
                line.clear();
                if text.is_empty() {
                    return;
                }
                lines += 1;
                if lines <= TO_LOG || link.observe_about.is_some() {
                    crate::log!("{}: {text}", link.name);
                } else if lines == TO_LOG + 1 {
                    crate::log!("{}: (more on stderr: see its Plugins page)", link.name);
                }
                link.note(|s| s.log.push_back(text));
            };
            while let Ok(n @ 1..) = from.read(&mut buf) {
                for part in buf[..n].split_inclusive(|&b| b == b'\n') {
                    let (text, end) = part.strip_suffix(b"\n").map_or((part, false), |t| (t, true));
                    line.extend_from_slice(&text[..text.len().min(MAX_LINE.saturating_sub(line.len()))]);
                    if end {
                        done(&mut line);
                    }
                }
            }
            done(&mut line);
        });
        if let Err(e) = started {
            crate::log!("{}: cannot read the provider's stderr ({e})", self.name);
        }
    }

    /// Make the provider on these pipes the one serving this link, and open
    /// on it every channel that is open already.
    pub fn attach(self: &Arc<Self>, to: impl Write + Send + 'static, from: impl Read + Send + 'static) {
        let generation = {
            let mut pipe = self.to.lock().unwrap();
            if self.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            pipe.0 += 1;
            self.remote.lock().unwrap().take();
            self.about.lock().unwrap().take();
            let mut to: Box<dyn Write + Send> = Box::new(to);
            let mut channels = self.channels.lock().unwrap();
            channels.retain(|_, channel| channel.replay);
            for (id, channel) in channels.iter() {
                let _ = write_frame(&mut to, OPEN, *id, &channel.open);
                if channel.watch_page {
                    let _ = write_frame(&mut to, TEXT, *id, WATCH_PAGE);
                }
            }
            if !channels.is_empty() {
                crate::log!("{}: the new provider took over {} open connection(s)", self.name, channels.len());
            }
            pipe.1 = Some(to);
            pipe.0
        };
        let link = self.clone();
        let reader = std::thread::Builder::new().name(format!("from-{}", self.name)).spawn(move || {
            let mut from = Opening { inner: BufReader::with_capacity(64 * 1024, from), first: Vec::new(), served: None };
            let mut frames = 0u64;
            let error = loop {
                match read_frame(&mut from) {
                    Ok((kind, channel, payload)) => {
                        frames += 1;
                        link.receive(generation, kind, channel, payload);
                    }
                    Err(e) => break e,
                }
            };
            // Text on stdout (a banner, a print left in) reads as a length
            // far too large; one that ends mid-way without a whole message
            // is the same mistake. Say so once, rather than go quiet.
            if error.kind() == io::ErrorKind::InvalidData || frames == 0 && !from.first.is_empty() {
                let line = format!(
                    "{}: its output is not peek messages, so peek stopped reading it. It began {:?}. \
                     A provider writes only framed messages to stdout (docs/providers.md), and anything else to stderr.",
                    link.name,
                    String::from_utf8_lossy(&from.first)
                );
                crate::log!("{line}");
                link.note(|s| s.log.push_back(line));
            }
            link.detach(Some(generation));
        });
        if let Err(e) = reader {
            crate::log!("{}: cannot read from the provider ({e})", self.name);
        }
    }

    fn detach(&self, generation: Option<u64>) {
        let mut pipe = self.to.lock().unwrap();
        if generation.is_none_or(|g| g == pipe.0) {
            pipe.1 = None;
            self.remote.lock().unwrap().take();
            self.about.lock().unwrap().take();
        }
    }

    fn receive(&self, generation: u64, kind: u8, channel: u64, payload: Vec<u8>) {
        match kind {
            TEXT | BINARY => {
                let out = match kind {
                    BINARY => Out::Binary(payload),
                    _ => match String::from_utf8(payload) {
                        Ok(text) => Out::Text(text),
                        Err(_) => return,
                    },
                };
                // Outside the lock: a sink may take its time.
                let sink = self.channels.lock().unwrap().get(&channel).map(|c| c.sink.clone());
                if let Some(sink) = sink {
                    sink(out);
                }
            }
            STATE => {
                if let Some(c) = self.channels.lock().unwrap().get_mut(&channel) {
                    c.open = payload;
                    // Provider-supplied STATE takes precedence over a fresh view request.
                    c.watch_page = false;
                }
            }
            LOG => {
                let line = String::from_utf8_lossy(&payload).into_owned();
                crate::log!("{line}");
                self.note(|s| s.log.push_back(line));
            }
            OFFER => {
                let answer = self.offer(&payload);
                let sink = self.channels.lock().unwrap().get(&channel).map(|c| c.sink.clone());
                if let Some(sink) = sink {
                    sink(Out::Text(answer.to_string()));
                }
            }
            ABOUT => {
                if let Some(observe) = &self.observe_about { observe(Some(&payload)); }
                if payload.len() > MAX_ABOUT { return; }
                if let Ok(serde_json::Value::Object(mut about)) = serde_json::from_slice(&payload) {
                    self.place_page(&mut about);
                    let mut pipe = self.to.lock().unwrap();
                    if pipe.0 != generation || pipe.1.is_none() { return; }
                    *self.remote.lock().unwrap() = about.remove("remote").and_then(RemoteSpec::parse);
                    let subscribed = self.wants_event("screen");
                    *self.about.lock().unwrap() = Some(about);
                    if !subscribed && self.wants_event("screen") {
                        self.send_screen_state(&mut pipe);
                    }
                }
            }
            _ => {}
        }
    }

    /// A page named relative to the folder the provider runs in (a plugin's),
    /// which peek, running elsewhere, would not find. A page that is not
    /// there is dropped, and the log says why, rather than a button that
    /// opens a 404.
    fn place_page(&self, about: &mut serde_json::Map<String, serde_json::Value>) {
        let Some(page) = about.get("page").and_then(|p| p.as_str()).map(std::path::PathBuf::from) else { return };
        let page = match self.dir.get() {
            Some(dir) if page.is_relative() => dir.join(page),
            _ => page,
        };
        if page.is_dir() {
            about.insert("page".into(), page.display().to_string().into());
        } else {
            crate::log!("{}: its page, {}, is not a folder, so it has none", self.name, page.display());
            about.remove("page");
        }
    }

    /// A file the provider offers the client on a channel: `{"path": …,
    /// "name": …, "ref": …}`. The client gets a link that downloads it once,
    /// within a minute, as `{"t":"file","ref":…,"url":…}` on that channel.
    /// Which files a provider may offer is its own business: it runs as
    /// peek's user, and could send the bytes itself.
    fn offer(&self, payload: &[u8]) -> serde_json::Value {
        let ask: serde_json::Value = serde_json::from_slice(payload).unwrap_or_default();
        let at = ask["ref"].clone();
        let Some(path) = ask["path"].as_str().map(std::path::PathBuf::from) else {
            return serde_json::json!({ "t": "file", "ref": at, "error": "no path" });
        };
        let Some(meta) = std::fs::metadata(&path).ok().filter(|m| m.is_file()) else {
            return serde_json::json!({ "t": "file", "ref": at, "error": "not a file" });
        };
        let name = ask["name"].as_str().map(str::to_string).or_else(|| path.file_name().map(|n| n.to_string_lossy().into_owned()));
        let name = name.unwrap_or_else(|| "download".into());
        let Ok(id) = crate::pairing::random_hex(24) else {
            return serde_json::json!({ "t": "file", "ref": at, "error": "no link" });
        };
        let now = Instant::now();
        let mut offers = self.offers.lock().unwrap();
        offers.retain(|_, (_, _, until)| *until > now);
        offers.insert(id.clone(), (path, name.clone(), now + OFFER_FOR));
        let url = format!("/api/frame/{}/file/{id}", self.name);
        serde_json::json!({ "t": "file", "ref": at, "url": url, "name": name, "size": meta.len() })
    }

    /// The file behind a download link, once.
    pub fn take_offer(&self, id: &str) -> Option<(std::path::PathBuf, String)> {
        let (path, name, until) = self.offers.lock().unwrap().remove(id)?;
        (until > Instant::now()).then_some((path, name))
    }

    fn send(pipe: &mut Pipe, kind: u8, channel: u64, payload: &[u8]) {
        if let Some(to) = &mut pipe.1 {
            let _ = write_frame(to, kind, channel, payload);
        }
    }

    /// Open `channel`, with the query the client connected with. What the
    /// provider sends on it goes to `sink`.
    pub fn open(&self, channel: u64, query: &HashMap<String, String>, sink: Sink) {
        let open = serde_json::to_vec(query).unwrap_or_default();
        let mut pipe = self.to.lock().unwrap();
        if self.stopped.load(std::sync::atomic::Ordering::SeqCst) { return; }
        // Register before writing OPEN. The child can answer immediately.
        {
            let mut channels = self.channels.lock().unwrap();
            if channels.contains_key(&channel) { return; }
            channels.insert(channel, Channel { open: open.clone(), sink, watch_page: false, replay: true });
        }
        Self::send(&mut pipe, OPEN, channel, &open);
    }

    pub fn watch_page(&self, channel: u64, sink: Sink) {
        self.open(channel, &HashMap::new(), sink);
        let mut pipe = self.to.lock().unwrap();
        if let Some(c) = self.channels.lock().unwrap().get_mut(&channel) {
            c.watch_page = true;
        } else { return; }
        Self::send(&mut pipe, TEXT, channel, WATCH_PAGE);
    }

    /// The same, for a socket's queue.
    pub fn open_to(&self, channel: u64, query: &HashMap<String, String>, tx: UnboundedSender<Out>) {
        self.open(channel, query, Arc::new(move |out| drop(tx.send(out))));
    }

    /// Pass a client's message on as it arrived.
    pub fn text(&self, channel: u64, text: &str) {
        Self::send(&mut self.to.lock().unwrap(), TEXT, channel, text.as_bytes());
    }

    /// Recheck the chosen receiver under the lock that guards ABOUT, attach
    /// and detach. OPEN and OPERATION must reach the same process.
    fn send_operation(&self, spec: &Arc<RemoteSpec>, channel: u64, text: &str, sink: Sink) -> bool {
        let mut pipe = self.to.lock().unwrap();
        if pipe.1.is_none() || self.stopped.load(std::sync::atomic::Ordering::SeqCst)
            || !self.remote().is_some_and(|current| Arc::ptr_eq(&current, spec))
        {
            return false;
        }
        {
            let mut channels = self.channels.lock().unwrap();
            if channels.contains_key(&channel) { return false; }
            channels.insert(channel, Channel { open: Vec::new(), sink, watch_page: false, replay: false });
        }
        Self::send(&mut pipe, OPEN, channel, b"{}");
        Self::send(&mut pipe, OPERATION, channel, text.as_bytes());
        true
    }

    /// Whether this provider opted into host `event` in its `ABOUT` message.
    pub fn wants_event(&self, event: &str) -> bool {
        self.about
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|a| a.get("events"))
            .and_then(|e| e.as_array())
            .is_some_and(|list| list.iter().any(|v| v.as_str() == Some(event)))
    }

    /// Serialize transitions with the first snapshot on subscription.
    pub fn screen_visible(&self, active: bool) {
        if self.screen_active.swap(active, std::sync::atomic::Ordering::Relaxed) != active && self.wants_event("screen") {
            self.send_screen_state(&mut self.to.lock().unwrap());
        }
    }

    fn send_screen_state(&self, pipe: &mut Pipe) {
        let state = if self.screen_active.load(std::sync::atomic::Ordering::Relaxed) { "active" } else { "idle" };
        let msg = serde_json::json!({ "t": "event", "screen": state });
        Self::send(pipe, TEXT, 0, msg.to_string().as_bytes());
    }

    /// The same, for binary: a provider's own page, or an image pasted on
    /// the screen.
    pub fn binary(&self, channel: u64, bytes: &[u8]) {
        Self::send(&mut self.to.lock().unwrap(), BINARY, channel, bytes);
    }

    pub fn close(&self, channel: u64) {
        let mut pipe = self.to.lock().unwrap();
        let removed = self.channels.lock().unwrap().remove(&channel);
        if removed.is_some() { Self::send(&mut pipe, CLOSE, channel, &[]); }
    }

    /// One message on a channel of its own, for a request: the provider's
    /// first answer, or None if it gives none in time.
    pub async fn ask(&self, channel: u64, text: &str) -> Option<String> {
        self.request(channel, text, None).await
    }

    pub async fn operation(&self, spec: &Arc<RemoteSpec>, channel: u64, text: &str) -> Option<String> {
        self.request(channel, text, Some(spec)).await
    }

    async fn request(&self, channel: u64, text: &str, operation: Option<&Arc<RemoteSpec>>) -> Option<String> {
        // Closing also on cancellation matters when an HTTP client goes away.
        struct Request<'a>(&'a Link, u64);
        impl Drop for Request<'_> {
            fn drop(&mut self) { self.0.close(self.1); }
        }
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let sink: Sink = Arc::new(move |out| {
            if let Out::Text(text) = out { let _ = tx.try_send(text); }
        });
        if let Some(spec) = operation {
            if !self.send_operation(spec, channel, text, sink) { return None; }
        } else {
            self.to.lock().unwrap().1.as_ref()?;
            self.open(channel, &HashMap::new(), sink);
            self.text(channel, text);
        }
        let _request = Request(self, channel);
        tokio::time::timeout(ANSWER_WITHIN, rx.recv()).await.ok().flatten()
    }
}

// ---- the provider's end ----

/// This process's stdin and stdout as plain files: unbuffered, and with no
/// line handling in the way of binary data.
fn stdio() -> (File, File) {
    #[cfg(windows)]
    unsafe {
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        (File::from_raw_handle(io::stdin().as_raw_handle()), File::from_raw_handle(io::stdout().as_raw_handle()))
    }
    #[cfg(unix)]
    unsafe {
        use std::os::fd::FromRawFd;
        (File::from_raw_fd(0), File::from_raw_fd(1))
    }
}

/// The pipe to the core, for whatever in this process has something to
/// send: sessions, and the log.
pub struct ToCore(Mutex<File>);

impl ToCore {
    fn send(&self, kind: u8, channel: u64, payload: &[u8]) {
        let _ = write_frame(&mut *self.0.lock().unwrap(), kind, channel, payload);
    }

    /// A line for the core's log, which is the only one there is: this
    /// process has no console, and one file wants one writer.
    pub fn log(&self, line: &str) {
        self.send(LOG, 0, line.as_bytes());
    }

    /// A message for the client on `channel`.
    pub fn text(&self, channel: u64, text: &str) {
        self.send(TEXT, channel, text.as_bytes());
    }

    /// How to open `channel` again as it is now, for the provider after
    /// this one: it gets this back as the channel's opening.
    pub fn state(&self, channel: u64, json: &str) {
        self.send(STATE, channel, json.as_bytes());
    }

    /// What this provider says of itself: a JSON object.
    pub fn about(&self, json: &str) {
        self.send(ABOUT, 0, json.as_bytes());
    }
}

/// Take this process's stdin and stdout as the pipes to and from a core.
pub fn connect() -> (File, Arc<ToCore>) {
    let (input, output) = stdio();
    (input, Arc::new(ToCore(Mutex::new(output))))
}

/// What the core asks of a provider.
pub enum Event {
    /// A channel opened, with how: `{}` for a new one, or what this
    /// provider's predecessor last gave as its state.
    Open(u64, String),
    /// A client's message.
    Text(u64, String),
    Close(u64),
}

/// Hand each thing the core says to `on`, until the core goes away. For
/// providers simpler than the screen, which need no state kept for the next.
pub fn serve(input: File, mut on: impl FnMut(Event)) {
    let mut input = BufReader::new(input);
    while let Ok((kind, channel, payload)) = read_frame(&mut input) {
        match kind {
            OPEN => on(Event::Open(channel, String::from_utf8(payload).unwrap_or_default())),
            TEXT => {
                if let Ok(text) = String::from_utf8(payload) {
                    on(Event::Text(channel, text));
                }
            }
            CLOSE => on(Event::Close(channel)),
            _ => {}
        }
    }
}

/// `peek --provider screen`: sessions of the screen, one for each channel
/// the core opens. Returns when the core goes away.
pub fn run_screen(shared: Arc<screen::Shared>, input: File, core: Arc<ToCore>) {
    let mut input = BufReader::new(input);
    let mut sessions: HashMap<u64, screen::Session> = HashMap::new();
    while let Ok((kind, channel, payload)) = read_frame(&mut input) {
        match kind {
            OPEN => {
                let mut query: HashMap<String, String> = serde_json::from_slice(&payload).unwrap_or_default();
                // A page has not sent its visibility/settings yet. Don't start
                // capture until it explicitly subscribes, especially in a hidden tab.
                if query.get("from").is_some_and(|v| v == "page") && !query.contains_key("vis") {
                    query.insert("vis".into(), "0".into());
                }
                let to = core.clone();
                let sink: Sink = Arc::new(move |out| match out {
                    Out::Text(text) => to.send(TEXT, channel, text.as_bytes()),
                    Out::Binary(bytes) => to.send(BINARY, channel, &bytes),
                });
                // Opened twice: the later one stands.
                if let Some(old) = sessions.insert(channel, screen::open(&shared, channel, &query, sink)) {
                    old.close(&shared);
                }
            }
            TEXT => {
                if let (Some(session), Ok(text)) = (sessions.get_mut(&channel), std::str::from_utf8(&payload)) {
                    session.message(&shared, text);
                    // What the client now has, for the provider after this one.
                    if let Some(query) = session.changed() {
                        core.send(STATE, channel, &serde_json::to_vec(query).unwrap_or_default());
                    }
                }
            }
            BINARY => {
                if let Some(session) = sessions.get_mut(&channel) {
                    session.binary(&shared, &payload);
                }
            }
            CLOSE => {
                if let Some(session) = sessions.remove(&channel) {
                    session.close(&shared);
                }
            }
            _ => {}
        }
    }
    // The core is gone, and every client with it: let go of what they held.
    for (_, session) in sessions.drain() {
        session.close(&shared);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    use tokio::sync::mpsc::unbounded_channel;

    #[tokio::test]
    async fn cancelled_requests_close_their_provider_channels() {
        let link = Link::new("sample");
        assert!(link.ask(9, "{}").await.is_none());
        let (_keep, never) = std::sync::mpsc::channel::<u8>();
        link.attach(Sent::default(), Blocked(never));
        assert!(tokio::time::timeout(Duration::from_millis(10), link.ask(9, "{}")).await.is_err());
        assert!(link.channels.lock().unwrap().is_empty());
    }

    #[test]
    fn stopping_a_provider_closes_page_channels() {
        let link = Link::new("sample");
        let (tx, mut rx) = unbounded_channel();
        link.open_to(1, &HashMap::new(), tx);
        link.stop();
        assert!(matches!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)));
        assert_eq!(link.snapshot(true).status["running"], false);
    }

    #[test]
    fn a_late_screen_subscriber_gets_the_current_state_once() {
        let link = Link::new("sample");
        link.screen_visible(true);
        let sent = Sent::default();
        let (_keep, wait) = std::sync::mpsc::channel();
        link.attach(sent.clone(), Blocked(wait));
        for _ in 0..2 {
            link.receive(1, ABOUT, 0, br#"{"events":["screen"]}"#.to_vec());
        }
        assert_eq!(sent.frames(), vec![(TEXT, 0, r#"{"screen":"active","t":"event"}"#.into())]);
    }

    #[test]
    fn operation_is_private_to_the_chosen_receiver_and_never_replayed() {
        let link = Link::new("jobs");
        let sent = Sent::default();
        let (_hold, wait) = std::sync::mpsc::channel();
        link.attach(sent.clone(), Blocked(wait));
        let about = br#"{"remote":{"contract":"jobs.v1","operations":{"run":{"label":"Run","effect":"write"}}}}"#;
        link.receive(1, ABOUT, 0, about.to_vec());
        assert!(!link.about().unwrap().contains_key("remote"));
        let selected = link.remote().unwrap();
        let sink: Sink = Arc::new(|_| {});
        assert!(link.send_operation(&selected, 1, "approved", sink.clone()));
        assert_eq!(sent.frames(), vec![(OPEN, 1, "{}".into()), (OPERATION, 1, "approved".into())]);

        // Even an identical announcement invalidates outstanding selections.
        link.receive(1, ABOUT, 0, about.to_vec());
        assert!(!link.send_operation(&selected, 2, "stale", sink.clone()));
        let next = Sent::default();
        let (_hold_next, wait_next) = std::sync::mpsc::channel();
        link.attach(next.clone(), Blocked(wait_next));
        link.receive(2, ABOUT, 0, about.to_vec());
        assert!(!link.send_operation(&selected, 3, "stale", sink));
        assert!(next.frames().is_empty());
    }

    #[test]
    fn restart_restores_a_watch_once_and_never_replays_an_action() {
        let link = Link::new("sample");
        let sink: Sink = Arc::new(|_| {});
        link.watch_page(1, sink.clone());
        link.watch_page(2, sink);
        let first = Sent::default();
        let (_hold, wait) = std::sync::mpsc::channel();
        link.attach(first.clone(), Blocked(wait));
        link.receive(1, STATE, 2, br#"{"watch":true}"#.to_vec());
        link.text(1, r#"{"t":"do"}"#);
        let next = Sent::default();
        let (_hold_next, wait_next) = std::sync::mpsc::channel();
        link.attach(next.clone(), Blocked(wait_next));
        link.receive(1, ABOUT, 0, br#"{"places":["card"]}"#.to_vec());
        assert!(link.about().is_none());
        link.receive(2, ABOUT, 0, b"{}".to_vec());
        link.detach(Some(1));
        assert!(link.about().is_some());
        let mut frames = next.frames();
        frames.sort_by_key(|f| f.1);
        assert_eq!(frames, vec![
            (OPEN, 1, "{}".into()),
            (TEXT, 1, r#"{"t":"view","place":"page"}"#.into()),
            (OPEN, 2, r#"{"watch":true}"#.into()),
        ]);
    }

    #[test]
    fn frames_round_trip() {
        let mut pipe = Vec::new();
        let big = vec![7u8; 300_000];
        write_frame(&mut pipe, TEXT, 3, b"{\"t\":\"ack\",\"s\":1}").unwrap();
        write_frame(&mut pipe, BINARY, u64::MAX, &big).unwrap();
        write_frame(&mut pipe, CLOSE, 3, &[]).unwrap();
        let mut r = &pipe[..];
        assert_eq!(read_frame(&mut r).unwrap(), (TEXT, 3, b"{\"t\":\"ack\",\"s\":1}".to_vec()));
        assert_eq!(read_frame(&mut r).unwrap(), (BINARY, u64::MAX, big));
        assert_eq!(read_frame(&mut r).unwrap(), (CLOSE, 3, Vec::new()));
        assert!(read_frame(&mut r).is_err(), "end of stream");
    }

    #[test]
    fn vectored_frame_write_resumes_after_short_writes() {
        #[derive(Default)]
        struct ShortWrites {
            bytes: Vec<u8>,
            vectored_calls: usize,
        }

        impl Write for ShortWrites {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.bytes.write(&buf[..buf.len().min(1024)])
            }

            fn write_vectored(&mut self, parts: &[IoSlice<'_>]) -> io::Result<usize> {
                self.vectored_calls += 1;
                let mut left = match self.vectored_calls {
                    1 => return Err(io::ErrorKind::Interrupted.into()),
                    2 => 2,
                    _ => HEADER + 1,
                };
                let start = self.bytes.len();
                for part in parts {
                    let n = part.len().min(left);
                    self.bytes.extend_from_slice(&part[..n]);
                    left -= n;
                }
                Ok(self.bytes.len() - start)
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let mut pipe = ShortWrites::default();
        let payload = (0..6000).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        write_frame(&mut pipe, BINARY, 42, &payload).unwrap();
        assert_eq!(pipe.vectored_calls, 3);
        let mut bytes = pipe.bytes.as_slice();
        assert_eq!(read_frame(&mut bytes).unwrap(), (BINARY, 42, payload));
        assert!(bytes.is_empty());
    }

    /// Reading through `Opening` changes nothing, and keeps what came first.
    #[test]
    fn opening_passes_frames_through_and_keeps_text() {
        let mut pipe = Vec::new();
        write_frame(&mut pipe, TEXT, 3, b"{}").unwrap();
        write_frame(&mut pipe, BINARY, 4, &vec![1u8; 9000]).unwrap();
        let mut r = Opening { inner: BufReader::new(&pipe[..]), first: Vec::new(), served: None };
        assert_eq!(read_frame(&mut r).unwrap(), (TEXT, 3, b"{}".to_vec()));
        assert_eq!(read_frame(&mut r).unwrap(), (BINARY, 4, vec![1u8; 9000]));
        assert!(read_frame(&mut r).is_err());
        let mut r = Opening { inner: BufReader::new(&b"Listening on port 3000\n"[..]), first: Vec::new(), served: None };
        assert_eq!(read_frame(&mut r).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(r.first, b"Listening on port 3000\n");
    }

    /// What a provider was sent, readable while the link still writes to it.
    #[derive(Clone, Default)]
    struct Sent(Arc<Mutex<Vec<u8>>>);

    impl Write for Sent {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Sent {
        fn frames(&self) -> Vec<(u8, u64, String)> {
            let bytes = self.0.lock().unwrap().clone();
            let mut r = &bytes[..];
            let mut frames = Vec::new();
            while let Ok((kind, channel, payload)) = read_frame(&mut r) {
                frames.push((kind, channel, String::from_utf8(payload).unwrap()));
            }
            frames
        }
    }

    fn until(what: &str, done: impl Fn() -> bool) {
        let start = Instant::now();
        while !done() {
            assert!(start.elapsed() < Duration::from_secs(5), "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_channel_outlives_its_provider_and_opens_again_as_it_was() {
        let link = Link::new("screen");
        let query = HashMap::from([("q".to_string(), "med".to_string())]);
        let (tx, mut rx) = unbounded_channel();

        // Opened before any provider: it waits.
        link.open_to(9, &query, tx);
        link.text(9, "lost: nobody to hear it");

        // The first provider is told of it, answers, says how the channel
        // stands now, and goes.
        let first = Sent::default();
        let mut from_first = Vec::new();
        write_frame(&mut from_first, TEXT, 9, b"hello").unwrap();
        write_frame(&mut from_first, BINARY, 9, &[1, 2, 3]).unwrap();
        write_frame(&mut from_first, TEXT, 4, b"for a channel that is not open").unwrap();
        write_frame(&mut from_first, STATE, 9, br#"{"q":"high"}"#).unwrap();
        write_frame(&mut from_first, ABOUT, 0, br#"{"places":["card"]}"#).unwrap();
        link.attach(first.clone(), io::Cursor::new(from_first));
        until("the first provider to go", || link.to.lock().unwrap().1.is_none());
        assert_eq!(first.frames(), vec![(OPEN, 9, r#"{"q":"med"}"#.to_string())]);
        assert!(matches!(rx.try_recv(), Ok(Out::Text(t)) if t == "hello"));
        assert!(matches!(rx.try_recv(), Ok(Out::Binary(b)) if b == [1, 2, 3]));
        assert!(rx.try_recv().is_err(), "nothing from a channel that is not open");
        assert!(link.about().is_none(), "a dead process cannot advertise a view");

        // With no provider, what the client says goes nowhere, and the
        // socket's end of the channel stays open.
        link.text(9, "lost too");
        assert!(!rx.is_closed());

        // The next provider gets the channel as the first one left it.
        let second = Sent::default();
        let (keep_open, never) = std::sync::mpsc::channel::<u8>();
        link.attach(second.clone(), Blocked(never));
        link.text(9, r#"{"t":"ack","s":1}"#);
        link.close(9);
        assert_eq!(
            second.frames(),
            vec![
                (OPEN, 9, r#"{"q":"high"}"#.to_string()),
                (TEXT, 9, r#"{"t":"ack","s":1}"#.to_string()),
                (CLOSE, 9, String::new()),
            ]
        );
        drop(keep_open);
    }

    /// A pipe that stays open and says nothing, until its sender is dropped.
    struct Blocked(std::sync::mpsc::Receiver<u8>);

    impl Read for Blocked {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            let _ = self.0.recv();
            Ok(0)
        }
    }
}
