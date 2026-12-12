//! A file explorer for peek, as a plugin: browse the folders shared on this
//! machine, and download their files (a spike: see docs/frames.md).
//!
//! Peek builds it in as its own `files` app, off by default, and serves
//! `PAGE` itself. It also builds as a standalone plugin (`src/main.rs`): peek starts that in the plugin's folder and
//! talks to it over its stdin and stdout; the page in `page/` talks to it
//! through peek.
//!
//! To build it alone, put the program where `peek-plugin.json` says it is:
//!
//!   cargo build --release
//!   (Windows)  copy target\release\peek-files.exe bin\
//!   (Linux)    cp target/release/peek-files bin/
//!
//! then `peek plugin add <this folder>`, and choose the folders to share in
//! its settings, on the Plugins page. Its manifest names it `my-files`, as
//! the built-in copy has the name `files`.
//!
//! Only those folders, and what is inside them, can be seen. A path is
//! checked after links and junctions are followed, so one that leads out of
//! a shared folder is refused. Hidden and system files are left out.
//! Read-only.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use peek_provider::{Event, Pipe, events};
use serde_json::{Value, json};

const MAX_ASK: usize = 64 << 10;
/// The most entries one folder lists.
const MAX_LIST: usize = 5000;
/// Never listed, nor given.
const SKIP: [&str; 7] = ["$recycle.bin", "system volume information", "desktop.ini", "thumbs.db", "pagefile.sys", "hiberfil.sys", "swapfile.sys"];

/// A shared folder, as the machine's owner named it.
struct Root {
    id: String,
    label: String,
    real: PathBuf,
}

pub const PAGE: &str = include_str!("../page/index.html");

pub fn run(page: Option<PathBuf>) {
    if let Err(error) = serve(page) { eprintln!("files: {error}"); }
}

fn serve(page: Option<PathBuf>) -> io::Result<()> {
    let mut pipe = Pipe::stdout();

    // From the plugin's settings (PEEK_SETTINGS), or the arguments.
    let settings = peek_provider::settings();
    let mut asked: Vec<String> = settings["folders"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
    if asked.is_empty() && page.is_some() {
        asked = std::env::args().skip(1).collect();
    }
    let mut roots = Vec::new();
    for folder in &asked {
        match real(Path::new(folder)) {
            Ok(path) if path.is_dir() => roots.push(Root {
                id: roots.len().to_string(),
                label: path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned()),
                real: path,
            }),
            Ok(_) => pipe.log(&format!("files: not sharing {folder}: not a folder"))?,
            Err(e) => pipe.log(&format!("files: not sharing {folder}: {e}"))?,
        }
    }

    let mut about = json!({ "places": [] });
    if let Some(page) = page { about["page"] = page.display().to_string().into(); }
    pipe.about(about)?;
    let shared: Vec<String> = roots.iter().map(|r| r.real.display().to_string()).collect();
    pipe.log(&format!("files: sharing {}", if shared.is_empty() { "nothing".into() } else { shared.join(", ") }))?;

    for event in events(MAX_ASK) {
        if let Event::Text(channel, ask) = event {
            answer(&mut pipe, &roots, channel, &ask)?;
        }
    }
    Ok(())
}

fn answer(pipe: &mut Pipe, roots: &[Root], channel: u64, ask: &Value) -> io::Result<()> {
    let root = ask["root"].as_str().unwrap_or("");
    let path = ask["path"].as_str().unwrap_or("");
    let done = match ask["t"].as_str() {
        Some("roots") => Ok(json!({ "t": "roots", "roots": roots.iter().map(|r| json!({ "id": r.id, "label": r.label })).collect::<Vec<_>>() })),
        Some("list") => list(roots, root, path).map(|entries| json!({ "t": "list", "root": root, "path": path, "entries": entries })),
        Some("get") => match resolve(roots, root, path) {
            Ok(file) if file.is_file() => {
                // Peek makes a link that downloads it once, and sends it on this channel.
                let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                return pipe.offer(channel, &file, &name, &ask["ref"]);
            }
            Ok(_) => Err("not a file".to_string()),
            Err(e) => Err(e),
        },
        _ => Err("files does not know that".to_string()),
    };
    let mut reply = done.unwrap_or_else(|why| json!({ "t": "error", "why": why }));
    if let Some(id) = ask.get("ref") { reply["ref"] = id.clone(); }
    pipe.text(channel, reply)
}

fn root_of<'a>(roots: &'a [Root], id: &str) -> Result<&'a Root, String> {
    roots.iter().find(|r| r.id == id).ok_or_else(|| "no such shared folder".to_string())
}

/// The real path of `rel` in a shared folder: only plain names, nothing
/// hidden on the way, and still inside it once links are followed.
fn resolve(roots: &[Root], id: &str, rel: &str) -> Result<PathBuf, String> {
    let root = root_of(roots, id)?;
    let mut path = root.real.clone();
    for part in rel.split('/').filter(|p| !p.is_empty()) {
        if part == "." || part == ".." || hidden_name(part) || part.contains(['\\', ':', '\0']) {
            return Err("not a path in this folder".into());
        }
        path.push(part);
        if fs::metadata(&path).is_ok_and(|m| hidden_attrs(&m)) {
            return Err("not a path in this folder".into());
        }
    }
    let found = real(&path).map_err(|e| why(&e))?;
    if !inside(&found, &root.real) {
        return Err("that leads out of the shared folder".into());
    }
    Ok(found)
}

fn list(roots: &[Root], id: &str, rel: &str) -> Result<Vec<Value>, String> {
    let dir = resolve(roots, id, rel)?;
    let root = root_of(roots, id)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| why(&e))?.flatten().take(MAX_LIST) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if hidden_name(&name) {
            continue;
        }
        // Where it really is: a link or a junction counts only if that is still shared.
        let Ok(target) = real(&entry.path()) else { continue };
        if !inside(&target, &root.real) {
            continue;
        }
        let Ok(meta) = fs::metadata(&target) else { continue };
        if hidden_attrs(&meta) {
            continue;
        }
        let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_millis() as f64);
        entries.push(json!({ "name": name, "dir": meta.is_dir(), "size": if meta.is_dir() { Value::Null } else { json!(meta.len()) }, "mtime": mtime }));
    }
    Ok(entries)
}

fn why(e: &io::Error) -> String {
    match e.kind() {
        io::ErrorKind::NotFound => "it is not there".into(),
        io::ErrorKind::PermissionDenied => "not allowed to read it".into(),
        _ => e.to_string(),
    }
}

fn hidden_name(name: &str) -> bool {
    name.starts_with('.') || SKIP.contains(&name.to_lowercase().as_str())
}

/// Marked hidden or system, as Windows keeps its own files.
#[cfg(windows)]
fn hidden_attrs(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    meta.file_attributes() & (HIDDEN | SYSTEM) != 0
}

#[cfg(not(windows))]
fn hidden_attrs(_: &fs::Metadata) -> bool {
    false
}

/// The path with every link followed, written as people write it
/// (`D:\Shared`, not `\\?\D:\Shared`), so that paths compare as they should.
fn real(path: &Path) -> io::Result<PathBuf> {
    let found = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let text = found.to_string_lossy();
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(plain) = text.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(plain));
        }
    }
    Ok(found)
}

/// `path` is `root`, or somewhere under it.
fn inside(path: &Path, root: &Path) -> bool {
    if cfg!(windows) {
        let (p, r) = (path.to_string_lossy().to_lowercase(), root.to_string_lossy().to_lowercase());
        let r = r.trim_end_matches('\\');
        p == r || p.starts_with(&format!("{r}\\"))
    } else {
        path.starts_with(root)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> (PathBuf, Vec<Root>) {
        let base = std::env::temp_dir().join(format!("peek-files-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let shared = base.join("shared");
        fs::create_dir_all(shared.join("Docs")).unwrap();
        fs::create_dir_all(base.join("outside")).unwrap();
        fs::write(shared.join("Docs").join("a.txt"), "a").unwrap();
        fs::write(shared.join(".hidden"), "h").unwrap();
        fs::write(base.join("outside").join("secret.txt"), "s").unwrap();
        let real = real(&shared).unwrap();
        (base, vec![Root { id: "0".into(), label: "shared".into(), real }])
    }

    #[test]
    fn only_paths_inside_a_share() {
        let (base, roots) = tree();
        assert!(resolve(&roots, "0", "Docs/a.txt").is_ok());
        for bad in ["..", "Docs/../../outside/secret.txt", "..\\outside\\secret.txt", "C:/Windows/win.ini", ".hidden", "Docs/./a.txt"] {
            assert!(resolve(&roots, "0", bad).is_err(), "{bad}");
        }
        assert!(resolve(&roots, "7", "").is_err());
        let names: Vec<String> = list(&roots, "0", "").unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["Docs"]);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn inside_is_by_whole_names() {
        let root = if cfg!(windows) { Path::new(r"D:\Shared") } else { Path::new("/srv/shared") };
        let (same, under, beside) = if cfg!(windows) {
            (r"d:\shared", r"D:\Shared\a", r"D:\SharedX\a")
        } else {
            ("/srv/shared", "/srv/shared/a", "/srv/sharedx/a")
        };
        assert!(inside(Path::new(same), root));
        assert!(inside(Path::new(under), root));
        assert!(!inside(Path::new(beside), root));
    }
}
