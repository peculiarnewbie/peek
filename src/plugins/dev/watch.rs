//! Poll only the source tree. Compare file metadata, never follow directory
//! links, and wait for a quiet poll after an editor's rename/write sequence.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub(super) enum Change {
    Page,
    Provider, // Wins if one save changes both.
}

#[derive(Eq, PartialEq)]
struct Stamp {
    bytes: u64,
    modified: Option<SystemTime>,
    permissions: fs::Permissions,
}

type Snapshot = BTreeMap<PathBuf, Stamp>;

pub(super) struct Watch {
    root: PathBuf,
    source: Snapshot,
    pending: Option<Change>,
}

impl Watch {
    pub(super) fn new(root: &Path) -> io::Result<Self> {
        let root = root.canonicalize()?;
        let mut source = Snapshot::new();
        walk(&root, &mut source)?;
        Ok(Self {
            root,
            source,
            pending: None,
        })
    }

    pub(super) fn poll(&mut self, page_dir: Option<&Path>) -> io::Result<Option<Change>> {
        let mut next = Snapshot::new();
        walk(&self.root, &mut next)?;
        if self.source == next {
            return Ok(self.pending.take());
        }
        // Only a page that the host accepted gets a frame-only reload. If its
        // folder was missing at startup the provider must announce it again.
        let page_only = page_dir.is_some_and(|path| {
            let page = path.canonicalize().unwrap_or_else(|_| path.to_owned());
            page != self.root
                && page.starts_with(&self.root)
                && next
                    .keys()
                    .chain(self.source.keys())
                    .all(|p| p.starts_with(&page) || self.source.get(p) == next.get(p))
        });
        let change = if page_only {
            Change::Page
        } else {
            Change::Provider
        };
        self.pending = self.pending.max(Some(change));
        self.source = next;
        Ok(None)
    }
}

fn walk(dir: &Path, out: &mut Snapshot) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if let Some(name) = name.to_str()
            && (matches!(
                name,
                ".git" | "node_modules" | "target" | "__pycache__" | ".DS_Store"
            ) || name.starts_with(".#")
                || ["~", ".swp", ".swo", ".tmp", ".temp", ".pyc"]
                    .iter()
                    .any(|s| name.ends_with(s)))
        {
            continue;
        }
        let path = entry.path();
        let result = fs::symlink_metadata(&path).and_then(|meta| {
            if meta.is_dir() && !meta.is_symlink() {
                // Directory timestamps also change for ignored editor files.
                return walk(&path, out);
            }
            out.insert(
                path,
                Stamp {
                    bytes: meta.len(),
                    modified: meta.modified().ok(),
                    permissions: meta.permissions(),
                },
            );
            Ok(())
        });
        // Atomic saves can remove an entry between read_dir and metadata.
        if let Err(error) = result
            && error.kind() != io::ErrorKind::NotFound
        {
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_poll_and_page_discovery_are_quiet() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("page")).unwrap();
        fs::write(temp.path().join("page/index.html"), "old").unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(None).unwrap(), None);
        assert_eq!(watch.poll(Some(&temp.path().join("page"))).unwrap(), None);
    }

    #[test]
    fn page_edits_debounce_and_provider_edits_take_precedence() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("page")).unwrap();
        fs::write(temp.path().join("page/index.html"), "old").unwrap();
        fs::write(temp.path().join("provider.mjs"), "old").unwrap();
        let page = temp.path().join("page");
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        fs::write(page.join("index.html"), "replacement").unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        assert_eq!(watch.poll(Some(&page)).unwrap(), Some(Change::Page));
        fs::write(page.join("app.js"), "replacement").unwrap();
        fs::write(temp.path().join("provider.mjs"), "replacement").unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        assert_eq!(watch.poll(Some(&page)).unwrap(), Some(Change::Provider));
    }

    #[test]
    fn ignores_build_and_editor_noise_and_tracks_renames() {
        let temp = tempfile::tempdir().unwrap();
        let page = temp.path().join("page");
        fs::create_dir(&page).unwrap();
        fs::create_dir(temp.path().join("node_modules")).unwrap();
        fs::create_dir(temp.path().join("target")).unwrap();
        fs::write(page.join("index.html"), "old").unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        fs::write(temp.path().join("node_modules/noise"), "x").unwrap();
        fs::write(temp.path().join("editor.swp"), "x").unwrap();
        fs::write(temp.path().join("cache.pyc"), "x").unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        fs::rename(page.join("index.html"), page.join("renamed.html")).unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        assert_eq!(watch.poll(Some(&page)).unwrap(), Some(Change::Page));
    }

    #[test]
    fn external_page_folder_does_not_make_the_watcher_leave_the_project() {
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let source_page = outside.path().join("outside");
        fs::create_dir(&source_page).unwrap();
        fs::write(source_page.join("index.html"), "old").unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(Some(&source_page)).unwrap(), None);
        fs::write(source_page.join("index.html"), "replacement").unwrap();
        assert_eq!(watch.poll(Some(&source_page)).unwrap(), None);
        assert_eq!(watch.poll(Some(&source_page)).unwrap(), None);
    }

    #[test]
    fn changing_the_page_path_resets_its_baseline() {
        let temp = tempfile::tempdir().unwrap();
        let old = temp.path().join("old-page");
        let new = temp.path().join("new-page");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&new).unwrap();
        fs::write(old.join("index.html"), "old").unwrap();
        fs::write(new.join("index.html"), "replacement").unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(Some(&old)).unwrap(), None);
        assert_eq!(watch.poll(Some(&new)).unwrap(), None);
        fs::write(new.join("index.html"), "changed").unwrap();
        assert_eq!(watch.poll(Some(&new)).unwrap(), None);
        assert_eq!(watch.poll(Some(&new)).unwrap(), Some(Change::Page));
    }

    #[test]
    fn deleted_page_directory_is_a_page_change() {
        let temp = tempfile::tempdir().unwrap();
        let page = temp.path().join("page");
        fs::create_dir(&page).unwrap();
        fs::write(page.join("index.html"), "old").unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        fs::remove_dir_all(&page).unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        assert_eq!(watch.poll(Some(&page)).unwrap(), Some(Change::Page));
        fs::create_dir(&page).unwrap();
        fs::write(page.join("index.html"), "replacement").unwrap();
        assert_eq!(watch.poll(Some(&page)).unwrap(), None);
        assert_eq!(watch.poll(Some(&page)).unwrap(), Some(Change::Page));
    }

    #[test]
    fn page_root_itself_keeps_provider_changes_as_provider_changes() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("provider.mjs"), "old").unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(Some(temp.path())).unwrap(), None);
        fs::write(temp.path().join("provider.mjs"), "replacement").unwrap();
        assert_eq!(watch.poll(Some(temp.path())).unwrap(), None);
        assert_eq!(
            watch.poll(Some(temp.path())).unwrap(),
            Some(Change::Provider)
        );
    }

    #[cfg(unix)]
    #[test]
    fn permission_only_changes_are_provider_changes() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let provider = temp.path().join("provider.mjs");
        fs::write(&provider, "source").unwrap();
        fs::set_permissions(&provider, fs::Permissions::from_mode(0o644)).unwrap();
        let mut watch = Watch::new(temp.path()).unwrap();
        assert_eq!(watch.poll(None).unwrap(), None);
        fs::set_permissions(&provider, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(watch.poll(None).unwrap(), None);
        assert_eq!(watch.poll(None).unwrap(), Some(Change::Provider));
    }
}
