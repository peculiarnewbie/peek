//! Builds the browser client (client/, Solid + Vite, from client/machine/) into one HTML file,
//! client/dist/index.html. The host embeds the plain, gzip and Brotli copies from OUT_DIR.
//! Needs Bun, or Node's npm.

use std::io::{Read, Write};
use std::path::Path;
use std::process::Command;

const INPUTS: &[&str] = &[
    "src", "public", "machine", "plugin-dev", "package.json", "bun.lock", "tsconfig.json", "vite.config.ts",
    "build-boot.mjs", "boot-script.ts",
];

fn main() {
    // Which release channel this build belongs to, and its full version: a
    // nightly says which one it is (scripts/nightly.mjs sets both).
    println!("cargo:rerun-if-env-changed=PEEK_CHANNEL");
    println!("cargo:rerun-if-env-changed=PEEK_BUILD");
    let channel = std::env::var("PEEK_CHANNEL").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "stable".into());
    let version = std::env::var("CARGO_PKG_VERSION").unwrap();
    let version = match std::env::var("PEEK_BUILD") {
        Ok(build) if !build.is_empty() => format!("{version}-{build}"),
        _ => version,
    };
    println!("cargo:rustc-env=PEEK_CHANNEL={channel}");
    println!("cargo:rustc-env=PEEK_VERSION={version}");

    for input in INPUTS {
        println!("cargo:rerun-if-changed=client/{input}");
    }
    let client = Path::new("client");
    let tool = package_manager();
    // Every time, not only when node_modules is missing: a pull can add a
    // package. With nothing to do this takes a moment.
    let install = if tool == "bun" { vec!["install", "--frozen-lockfile"] } else { vec!["install"] };
    run(&tool, &install, client);
    run(&tool, &["run", "build"], client);
    // A separate entry point keeps all preview code off the desktop path.
    run(&tool, &["run", "build:plugin-dev"], client);
    let js = if tool == "bun" { "bun" } else { "node" };
    println!("cargo:rustc-env=PEEK_BUILD_JS={js}");
    run(js, &["build-boot.mjs"], client);
    compress_page();
}

/// Gzips the machine page once here, so the host never compresses at run
/// time. The same page always gives the same bytes: no file name, a zero
/// modification time, and the fixed level.
fn compress_page() {
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let page = std::fs::read(out.join("index.html")).expect("machine page after build-boot.mjs");
    let mut gz = flate2::GzBuilder::new()
        .mtime(0)
        .write(Vec::new(), flate2::Compression::best());
    gz.write_all(&page).unwrap();
    let gz = gz.finish().unwrap();
    // What the host sends must expand to exactly the page it would send otherwise.
    let mut back = Vec::with_capacity(page.len());
    flate2::read::GzDecoder::new(gz.as_slice()).read_to_end(&mut back).unwrap();
    assert!(back == page, "the gzipped machine page does not expand to the page");
    std::fs::write(out.join("index.html.gz"), gz).unwrap();
}

/// Bun if it is installed, otherwise npm.
fn package_manager() -> String {
    let works = |cmd: &str| Command::new(cmd).arg("--version").output().is_ok_and(|o| o.status.success());
    if works("bun") {
        "bun".into()
    } else if cfg!(windows) {
        "npm.cmd".into()
    } else {
        "npm".into()
    }
}

fn run(tool: &str, args: &[&str], dir: &Path) {
    let what = format!("{tool} {}", args.join(" "));
    let out = Command::new(tool)
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap_or_else(|e| panic!("cannot run `{what}` to build the client (install Bun or Node): {e}"));
    if !out.status.success() {
        panic!(
            "`{what}` failed while building the client:\n{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
