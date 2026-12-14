//! Read-only checks for a plugin source folder. No catalog, host or child process.

use std::fmt;
use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::{Map, Value};

use super::{MANIFEST, Manifest, find_program, has_dependencies, manifest_errors};
use crate::operations::RemoteSpec;
use crate::provider::MAX_ABOUT;

#[derive(Default, Serialize)]
pub struct Report {
    pub(super) name: Option<String>,
    pub(super) program: Option<String>,
    #[serde(skip)]
    pub(super) manifest: Option<Manifest>,
    pub errors: Vec<String>,
    pub(super) warnings: Vec<String>,
}

impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Keep paths readable on Windows while neutralizing terminal controls.
        let plain = |s: &str| s.replace(char::is_control, "�");
        for error in &self.errors {
            writeln!(f, "error: {}", plain(error))?;
        }
        for warning in &self.warnings {
            writeln!(f, "warning: {}", plain(warning))?;
        }
        if self.errors.is_empty() {
            write!(
                f,
                "{} passed static checks",
                self.name.as_deref().unwrap_or_default()
            )?;
            if let Some(program) = &self.program {
                write!(f, " (program: {})", plain(program))?;
            }
            Ok(())
        } else {
            write!(f, "Plugin check failed.")
        }
    }
}

pub(super) fn source(dir: &Path) -> Report {
    let mut report = Report::default();
    let manifest = dir.join(MANIFEST);
    if let Err(e) = read_bytes(&manifest, None).and_then(|bytes| report.source(dir, &bytes)) {
        report.errors.push(format!("{}: {e}", manifest.display()));
    }
    report
}

pub fn check(dir: &Path, about: Option<&Path>) -> Report {
    let mut report = source(dir);
    if let Some(file) = about {
        match read_bytes(file, Some(MAX_ABOUT))
            .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string()))
        {
            Ok(value) => report.about(dir, value),
            Err(e) => report.errors.push(format!("ABOUT {}: {e}", file.display())),
        }
    } else if dir.join("page").is_dir() && !has_index(&dir.join("page")) {
        report.warnings.push("page/index.html is missing or outside the page folder. If you use another folder, check it with --about.".into());
    }
    report
}

fn read_bytes(path: &Path, limit: Option<usize>) -> Result<Vec<u8>, String> {
    use std::io::Read;
    if !path.is_file() {
        return Err("expected a regular file".into());
    }
    let mut bytes = Vec::new();
    let take = limit.map_or(u64::MAX, |n| n as u64 + 1);
    fs::File::open(path)
        .and_then(|file| file.take(take).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    if let Some(limit) = limit
        && bytes.len() > limit
    {
        return Err(format!("exceeds {limit} bytes"));
    }
    Ok(bytes)
}

impl Report {
    fn source(&mut self, dir: &Path, bytes: &[u8]) -> Result<(), String> {
        // Decode directly to retain field paths and line numbers on type errors.
        // Look for misspelled keys separately, without changing what the host accepts.
        let m: Manifest =
            serde_path_to_error::deserialize(&mut serde_json::Deserializer::from_slice(bytes))
                .map_err(|e| e.to_string())?;
        let keys: std::collections::BTreeMap<String, serde::de::IgnoredAny> =
            serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
        let known = serde_json::to_value(&m).unwrap();
        self.errors.extend(manifest_errors(&m, false));
        for key in keys.keys().filter(|key| known.get(*key).is_none()) {
            self.warnings
                .push(format!("{MANIFEST}: unknown field {key:?} is ignored"));
        }
        for (i, need) in m.needs.iter().enumerate() {
            if need.trim().is_empty() {
                self.errors
                    .push(format!("needs[{i}]: expected a program name"));
            } else if !need.contains(['/', '\\']) && m.run.first() == Some(need) {
                // The same PATH lookup is reported below, including execute permissions.
                continue;
            } else if let Err(why) = program(need, None) {
                self.errors.push(format!("needs[{i}]: {why}"));
            }
        }
        if let Some(command) = m.run.first().filter(|word| !word.trim().is_empty()) {
            match program(command, Some(dir)) {
                Ok(path) => self.program = Some(path),
                Err(why) => self.errors.push(format!("run[0]: {why}")),
            }
            if let Some(script) = script_argument(&m.run)
                && !dir.join(script).is_file()
            {
                self.errors
                    .push(format!("run[1]: provider script not found: {script}"));
            }
        }
        if dir.join("package.json").is_file()
            && has_dependencies(dir)
            && !dir.join("node_modules").is_dir()
        {
            self.warnings.push("package.json declares dependencies but node_modules is missing. Linked plugins must supply their own dependencies.".into());
        }
        self.name = Some(m.name.clone());
        self.manifest = Some(m);
        Ok(())
    }

    pub(super) fn about(&mut self, dir: &Path, mut about: Map<String, Value>) {
        for (key, known) in [
            ("places", &["card", "page", "toolbar"][..]),
            ("events", &["screen"][..]),
        ] {
            let Some(value) = about.get(key) else {
                continue;
            };
            let Some(items) = value.as_array() else {
                self.errors
                    .push(format!("ABOUT.{key}: expected an array of strings"));
                continue;
            };
            for item in items {
                match item.as_str() {
                    Some(s) if known.contains(&s) => {}
                    Some(s) => self
                        .warnings
                        .push(format!("ABOUT.{key}: this host does not recognize {s:?}")),
                    None => self
                        .errors
                        .push(format!("ABOUT.{key}: expected a string, got {item}")),
                }
            }
        }
        if about.get("peers").is_some_and(|v| !v.is_boolean()) {
            self.errors
                .push("ABOUT.peers: expected true or false".into());
        }
        if let Some(value) = about.get("page") {
            match value.as_str().filter(|s| !s.is_empty()) {
                Some(p) if has_index(&dir.join(p)) => {}
                Some(p) => self
                    .errors
                    .push(format!("ABOUT.page: expected index.html inside {p:?}")),
                None => self
                    .errors
                    .push("ABOUT.page: expected a folder name".into()),
            }
        }
        if let Some(remote) = about.remove("remote")
            && let Err(why) = RemoteSpec::validate(remote)
        {
            self.errors.push(format!("ABOUT.remote: {why}"));
        }
    }
}

fn program(name: &str, dir: Option<&Path>) -> Result<String, String> {
    let path = find_program(name, dir).ok_or_else(|| format!("program not found: {name}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::metadata(&path).is_ok_and(|m| m.permissions().mode() & 0o111 == 0) {
            return Err(format!("{} is not executable", path.display()));
        }
    }
    Ok(path.display().to_string())
}

// Only recognize direct script arguments. Arbitrary provider commands, flags
// such as python -m, and Bun package scripts need their runtime to resolve them.
fn script_argument(run: &[String]) -> Option<&str> {
    let program = Path::new(run.first()?).file_stem()?.to_str()?;
    let script = run.get(1)?.as_str();
    if script.starts_with('-') {
        return None;
    }
    let ext = Path::new(script).extension()?.to_str()?;
    match (program, ext) {
        ("node" | "bun", "js" | "mjs" | "cjs" | "ts" | "mts" | "cts" | "jsx" | "tsx")
        | ("python" | "python3" | "py", "py" | "pyw") => Some(script),
        _ => None,
    }
}

fn has_index(page: &Path) -> bool {
    let Ok(root) = page.canonicalize() else {
        return false;
    };
    page.join("index.html")
        .canonicalize()
        .is_ok_and(|p| p.starts_with(root) && p.is_file())
}
