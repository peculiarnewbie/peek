use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        let id = getrandom::u64().unwrap();
        let root = std::env::temp_dir().join(format!("peek-plugin-check-{id:x}"));
        fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_peek"))
            .args(["--port", "0", "plugin"])
            .args(args)
            .current_dir(&self.0)
            .env("PEEK_CONFIG_DIR", self.0.join("config"))
            .env("PATH", &self.0)
            .env("PATHEXT", ".CMD")
            .env("MARKER", self.0.join("executed"))
            .output()
            .unwrap()
    }

    // Supply every runtime on a private PATH, including one for npm. Even a
    // --version probe or an attempted package install would leave a marker.
    fn program(&self, name: &str) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = self.0.join(name);
            fs::write(&path, "#!/bin/sh\n: > \"$MARKER\"\n").unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        #[cfg(windows)]
        fs::write(
            self.0.join(format!("{name}.cmd")),
            "@echo ran > \"%MARKER%\"\r\n",
        )
        .unwrap();
    }

    fn json(&self, args: &[&str], success: bool) -> Value {
        let output = self.run(&[&["check", "--json"][..], args].concat());
        assert_eq!(
            output.status.code(),
            Some(if success { 0 } else { 1 }),
            "{output:?}"
        );
        assert!(output.stderr.is_empty(), "{output:?}");
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn checks_every_starter_without_executing_or_installing_anything() {
    let root = Folder::new();
    root.program("npm");
    let python = if cfg!(windows) { "python" } else { "python3" };
    for (lang, runtime) in [("js", "node"), ("ts", "bun"), ("py", python)] {
        root.program(runtime);
        let name = format!("starter-{lang}");
        let init = root.run(&["init", &name, "--lang", lang]);
        assert!(init.status.success(), "{init:?}");
        let dir = root.0.join(&name);
        fs::write(dir.join("package.json"), r#"{"dependencies":{"demo":"1"}}"#).unwrap();
        let output = root.run(&["check", &name]);
        assert!(output.status.success(), "{output:?}");
        let text = String::from_utf8(output.stdout).unwrap();
        assert!(
            text.contains(&name) && text.contains("node_modules"),
            "{text}"
        );
        assert!(!dir.join("node_modules").exists());
    }
    assert!(!root.0.join("executed").exists());
    assert!(!root.0.join("config").exists());
}

#[test]
fn defaults_to_current_folder_and_identifies_the_bad_file() {
    let root = Folder::new();
    let file = root.0.join("peek-plugin.json");
    for malformed in [
        None,
        Some("{"),
        Some(r#"{"name":"demo","run":"node app.js"}"#),
    ] {
        if let Some(text) = malformed {
            fs::write(&file, text).unwrap();
        }
        let output = root.run(&["check"]);
        assert_eq!(output.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&output.stderr).contains("peek-plugin.json"));
    }
}

#[test]
fn reports_several_errors_in_one_run() {
    let root = Folder::new();
    let manifest = json!({
        "name": "screen", "provider_protocol": 2, "run": ["node", "missing.mjs"],
        "needs": ["missing-tool"], "settings": {"test": {"kind": "switch", "default": "on"}}
    });
    fs::write(root.0.join("peek-plugin.json"), manifest.to_string()).unwrap();
    let report = root.json(&[], false);
    let errors = report["errors"].to_string();
    for clue in [
        "built into peek",
        "provider_protocol",
        "settings.test.default",
        "missing-tool",
        "node",
        "missing.mjs",
    ] {
        assert!(errors.contains(clue), "{errors}");
    }
}

#[test]
fn identifies_the_field_and_position_of_a_wrong_type() {
    let root = Folder::new();
    fs::write(
        root.0.join("peek-plugin.json"),
        "{\n \"name\":\"sample\",\n \"run\":[\"bun\",42]\n}",
    )
    .unwrap();
    let errors = root.json(&[], false)["errors"].to_string();
    assert!(
        errors.contains("run[1]") && errors.contains("line 3"),
        "{errors}"
    );
}

#[test]
fn checks_the_supplied_announcement_and_its_actual_page_folder() {
    let root = Folder::new();
    root.program("node");
    let init = root.run(&["init", "counter"]);
    assert!(init.status.success());
    let sample = root.0.join("about.json");
    let args = ["counter", "--about", "about.json"];
    fs::write(
        &sample,
        r#"{"places":["card"],"page":"custom","remote":{"contract":"jobs","operations":{}}}"#,
    )
    .unwrap();
    let report = root.json(&args, false);
    let errors = report["errors"].to_string();
    assert!(errors.contains("ABOUT.page") && errors.contains("ABOUT.remote"));
    fs::rename(root.0.join("counter/page"), root.0.join("counter/custom")).unwrap();
    fs::write(&sample, r#"{"places":["card"],"page":"custom","remote":{"contract":"jobs","operations":{"read":{"effect":"read","label":"Read"}}}}"#).unwrap();
    let report = root.json(&args, true);
    assert_eq!(report["name"], "counter");
    assert_eq!(report["errors"], json!([]));
    assert_eq!(report["warnings"], json!([]));
    fs::write(&sample, format!("{:4096}", "{}")).unwrap();
    root.json(&args, true);
    fs::write(&sample, format!("{:4097}", "{}")).unwrap();
    assert!(
        root.json(&args, false)["errors"]
            .to_string()
            .contains("4096")
    );
}

#[test]
fn keeps_custom_commands_and_unknown_fields_compatible() {
    let root = Folder::new();
    root.program("python");
    fs::write(
        root.0.join("peek-plugin.json"),
        r#"{"name":"custom","run":["python","-m","demo"],"future":true}"#,
    )
    .unwrap();
    fs::create_dir(root.0.join("page")).unwrap();
    let report = root.json(&[], true);
    let warnings = report["warnings"].to_string();
    assert!(warnings.contains("future") && warnings.contains("index.html"));
    fs::write(
        root.0.join("about.json"),
        r#"{"places":["card","future"],"events":["screen"]}"#,
    )
    .unwrap();
    let report = root.json(&["--about", "about.json"], true);
    assert!(report["warnings"].to_string().contains("ABOUT.places"));
    assert!(!report["warnings"].to_string().contains("index.html"));
}

#[test]
fn identifies_malformed_announcement_fields_and_empty_requirements() {
    let root = Folder::new();
    root.program("node");
    fs::write(
        root.0.join("peek-plugin.json"),
        r#"{"name":"demo","needs":[" "],"run":["node","-e",""]}"#,
    )
    .unwrap();
    fs::write(
        root.0.join("about.json"),
        r#"{"places":"card","events":[1],"peers":0,"page":true}"#,
    )
    .unwrap();
    let errors = root.json(&["--about", "about.json"], false)["errors"].to_string();
    for clue in [
        "needs[0]",
        "ABOUT.places",
        "ABOUT.events",
        "ABOUT.peers",
        "ABOUT.page",
    ] {
        assert!(errors.contains(clue), "{errors}");
    }
}

#[cfg(unix)]
#[test]
fn checks_relative_program_permissions_and_page_containment() {
    let root = Folder::new();
    fs::write(
        root.0.join("peek-plugin.json"),
        r#"{"name":"demo","run":["./program"]}"#,
    )
    .unwrap();
    fs::write(root.0.join("program"), b"").unwrap();
    fs::create_dir(root.0.join("web")).unwrap();
    std::os::unix::fs::symlink("../program", root.0.join("web/index.html")).unwrap();
    fs::write(root.0.join("about.json"), r#"{"page":"web"}"#).unwrap();
    let report = root.json(&["--about", "about.json"], false);
    let errors = report["errors"].to_string();
    assert!(errors.contains("executable") && errors.contains("index.html"));
    root.program("program");
    root.json(&[], true);
}
