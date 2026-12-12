//! One explicitly trusted provider, served from its source folder. The preview
//! has no installed catalog, desktop engine, machine token or paired clients.

mod http;
mod watch;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::{MANIFEST, check, check::Report, settings_of};
use crate::engine::Out;
use crate::pairing::random_hex;
use crate::provider::{Link, MAX_ABOUT, Program, Start};
use watch::{Change, Watch};

pub fn run(dir: &Path, port: u16, locked: bool) -> Result<(), String> {
    let root = dir
        .canonicalize()
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    if !root.join(MANIFEST).is_file() {
        return Err(format!(
            "Expected {MANIFEST} in {}. Run `peek plugin init` to create a plugin.",
            root.display()
        ));
    }
    // The temporary directory outlives the runtime and all its socket tasks.
    let mut temp = tempfile::Builder::new();
    temp.prefix("peek-dev-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.permissions(fs::Permissions::from_mode(0o700));
    }
    let temp = temp
        .tempdir()
        .map_err(|e| format!("cannot create preview directory: {e}"))?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let result = runtime.block_on(serve(root, temp.path(), port, locked));
    drop(runtime);
    temp.close()
        .map_err(|e| format!("cannot remove preview data: {e}"))?;
    result.map_err(|e| format!("plugin preview: {e}"))
}

async fn serve(root: PathBuf, temp: &Path, port: u16, locked: bool) -> io::Result<()> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let host = listener.local_addr()?.to_string();
    let mut watcher = Watch::new(&root)?;
    let locked = locked || std::env::var_os("PEEK_VIEW_ONLY").is_some_and(|v| v == "1");
    let session = Arc::new(Session {
        host,
        root,
        temp: temp.to_owned(),
        token: random_hex(24)?,
        locked,
        next_id: AtomicU64::new(2),
        current: Mutex::new(Run::default()),
    });
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let terminate = term.recv();
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    eprintln!(
        "Running trusted code from {} with your OS permissions.",
        session.root.display()
    );
    session.replace(&mut session.current.lock().unwrap(), locked)?;
    println!("Open http://{}/#token={}", session.host, session.token);
    eprintln!("Watching for edits. Ctrl+C stops the preview and removes its temporary data.");
    let app = http::router(session.clone());
    let result = tokio::select! {
        r = axum::serve(listener, app) => r,
        r = tokio::signal::ctrl_c() => r,
        _ = terminate => Ok(()),
        r = session.watch(&mut watcher) => r,
    };
    session.current.lock().unwrap().stop();
    result
}

struct Session {
    host: String,
    token: String,
    root: PathBuf,
    temp: PathBuf,
    locked: bool,
    next_id: AtomicU64,
    current: Mutex<Run>,
}

// Only one link may own the directory at a time. A browser command is valid
// only for the revision that rendered its control.
#[derive(Default)]
struct Run {
    revision: u64,
    page_revision: u64,
    view_only: bool,
    report: Report,
    link: Option<Arc<Link>>,
    observed: Arc<Mutex<Observed>>,
    watching_stats: bool,
}

#[derive(Default)]
struct Observed {
    started: Option<Instant>,
    about: Option<Result<Map<String, Value>, String>>,
    stats: Value,
}

impl Observed {
    fn receive(&mut self, payload: Option<&[u8]>) {
        let Some(bytes) = payload else {
            *self = Self {
                started: Some(Instant::now()),
                ..Self::default()
            };
            return;
        };
        self.about = Some(if bytes.len() > MAX_ABOUT {
            Err(format!(
                "ABOUT is {} bytes. The limit is {MAX_ABOUT} bytes.",
                bytes.len()
            ))
        } else {
            serde_json::from_slice(bytes).map_err(|e| format!("Invalid ABOUT: {e}"))
        });
    }
}

impl Session {
    fn replace(&self, run: &mut Run, view_only: bool) -> io::Result<()> {
        run.stop();
        *run = Run {
            revision: run.revision + 1,
            page_revision: run.page_revision + 1,
            view_only,
            // Use the live ABOUT to validate the actual page, even after edits.
            report: check::source(&self.root),
            link: None,
            observed: Arc::default(),
            watching_stats: false,
        };
        if !run.report.errors.is_empty() {
            eprintln!("{}", run.report);
            return Ok(());
        }
        let manifest = run
            .report
            .manifest
            .take()
            .expect("a successful check has a manifest");
        let data = self.temp.join("data").join(&manifest.name);
        fs::create_dir_all(&data)?;
        let settings = Value::Object(settings_of(&manifest, None));
        let mut words = manifest.run;
        words[0] = run.report.program.clone().expect("checked program");
        let program = Program {
            words,
            dir: Some(self.root.clone()),
            env: vec![
                ("PEEK_SETTINGS".into(), settings.to_string()),
                ("PEEK_DATA_DIR".into(), data.to_string_lossy().into_owned()),
                (
                    "PEEK_CONFIG_DIR".into(),
                    self.temp.to_string_lossy().into_owned(),
                ),
            ],
        };
        eprintln!(
            "Starting {}{} (revision {}).",
            manifest.name,
            if view_only { " view-only" } else { "" },
            run.revision
        );
        let observed = run.observed.clone();
        run.link = Some(Link::spawn(
            &manifest.name,
            Start::Program(program),
            view_only,
            &random_hex(24)?,
            false,
            Some(Box::new(move |bytes| {
                observed.lock().unwrap().receive(bytes)
            })),
        ));
        Ok(())
    }

    async fn watch(&self, watcher: &mut Watch) -> io::Result<()> {
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let page = self.current.lock().unwrap().page_dir();
            let Some(change) = watcher.poll(page.as_deref())? else {
                continue;
            };
            let mut run = self.current.lock().unwrap();
            match change {
                Change::Provider => {
                    let view_only = run.view_only;
                    self.replace(&mut run, view_only)?;
                }
                Change::Page => {
                    run.page_revision += 1;
                    eprintln!("Page changed. Reloading the preview.");
                }
            }
        }
    }
}

impl Run {
    fn stop(&mut self) {
        if let Some(link) = self.link.take() {
            link.stop();
        }
    }

    fn page_dir(&self) -> Option<PathBuf> {
        self.link
            .as_ref()?
            .about()?
            .get("page")?
            .as_str()
            .map(PathBuf::from)
    }

    fn named(&self, name: &str) -> Option<Arc<Link>> {
        self.link
            .clone()
            .filter(|_| self.report.name.as_deref() == Some(name))
    }

    fn snapshot(&mut self, session: &Session) -> Value {
        let mut status =
            json!({"running":false, "ready":false, "starts":0, "ended":null, "log":[]});
        let mut places = Vec::new();
        let mut ticket = None;
        let mut diagnostics = Report::default();
        if let Some(link) = &self.link {
            let snapshot = link.snapshot(true);
            status = snapshot.status;
            if let Some(about) = snapshot.about {
                if let Some(names) = about.get("places").and_then(Value::as_array) {
                    places.extend(names.iter().filter_map(Value::as_str).map(str::to_owned));
                }
                if about.get("page").is_some_and(Value::is_string) {
                    ticket = Some(&link.installation);
                }
                if !self.watching_stats && places.iter().any(|p| p == "page") {
                    self.watching_stats = true;
                    let observed = self.observed.clone();
                    // Channel 1 is reserved for one shared Stats watch. Keep only the latest reply.
                    link.watch_page(
                        1,
                        Arc::new(move |out| {
                            if let Out::Text(text) = out {
                                observed.lock().unwrap().stats = serde_json::from_str(&text)
                                    .unwrap_or_else(
                                        |_| json!({"t":"error","why":"Invalid Stats JSON"}),
                                    );
                            }
                        }),
                    );
                }
            }
        }
        let observed = self.observed.lock().unwrap();
        diagnostics.errors.clone_from(&self.report.errors);
        diagnostics.warnings.clone_from(&self.report.warnings);
        match &observed.about {
            Some(Err(error)) => diagnostics.errors.push(error.clone()),
            Some(Ok(about)) => diagnostics.about(&session.root, about.clone()),
            None if observed
                .started
                .is_some_and(|t| t.elapsed() >= Duration::from_secs(3)) =>
            {
                diagnostics.errors.push(
                    "No ABOUT after 3 seconds. Send a kind 7 JSON object on channel 0 at startup."
                        .into(),
                );
            }
            _ => {}
        }
        json!({
            "revision": self.revision, "pageRevision": self.page_revision,
            "name": self.report.name, "places":places, "ticket":ticket,
            "viewOnly": self.view_only, "locked":session.locked,
            "status":status, "stats":observed.stats, "errors":diagnostics.errors, "warnings":diagnostics.warnings
        })
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        self.stop();
    }
}
