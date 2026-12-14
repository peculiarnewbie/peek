//! Browser-mediated plugin operations. Each announcement gets a new identity.
//! No grants are persisted, sent to an app page or shared between pairings.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::pairing;

pub const MAX_ARGS: usize = 4096;
pub const MAX_RESPONSE: usize = 16384;
pub const MAX_FILE_SIZE: u64 = 64 << 20;
const GRANT_FOR: Duration = Duration::from_secs(60);
const MAX_GRANTS: usize = 256;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Effect {
    Read,
    Write,
}

#[derive(Deserialize, Serialize)]
pub struct Operation {
    label: String,
    pub effect: Effect,
    #[serde(default, skip_serializing_if = "is_false")]
    pub file: bool,
}

fn is_false(value: &bool) -> bool { !*value }

/// Metadata for a single upload. The name is carried to the provider while
/// the path is private to this host and its provider process.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FileMeta {
    pub name: String,
    pub size: u64,
}

impl FileMeta {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.name.is_empty() || self.name.len() > 255 {
            return Err("invalid file name");
        }
        if self.size > MAX_FILE_SIZE {
            return Err("file is too large");
        }
        if self.name == "." || self.name == ".."
            || self.name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
        {
            return Err("invalid file name");
        }
        Ok(())
    }
}

#[derive(Deserialize)]
pub struct RemoteSpec {
    #[serde(skip)]
    pub installation: String,
    pub contract: String,
    pub operations: BTreeMap<String, Operation>,
}

impl RemoteSpec {
    /// The host supplies the opaque identity, never the provider. An invalid
    /// declaration disables this capability while leaving ordinary views alone.
    pub fn parse(value: Value) -> Option<Arc<Self>> {
        let mut spec = Self::validate(value).ok()?;
        spec.installation = pairing::random_hex(16).ok()?;
        Some(Arc::new(spec))
    }

    /// Validate a declaration without granting it a live identity.
    pub(crate) fn validate(value: Value) -> Result<Self, String> {
        let spec: Self = serde_path_to_error::deserialize(value).map_err(|e| e.to_string())?;
        if !(1..=96).contains(&spec.contract.len())
            || !spec.contract.as_bytes()[0].is_ascii_alphanumeric()
            || !spec
                .contract
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("invalid contract (use 1–96 letters, digits, dots, dashes or underscores, starting with a letter or digit)".into());
        }
        if !(1..=32).contains(&spec.operations.len()) {
            return Err("declare 1–32 operations".into());
        }
        for (name, op) in &spec.operations {
            if !(1..=48).contains(&name.len())
                || !name.as_bytes()[0].is_ascii_alphabetic()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            {
                return Err(format!(
                    "invalid operation name {name:?} (use 1–48 letters, digits, dashes or underscores, starting with a letter)"
                ));
            }
            if op.label.trim().is_empty()
                || op.label.chars().count() > 80
                || op.label.chars().any(char::is_control)
            {
                return Err(format!(
                    "operations.{name}.label must be nonblank and contain at most 80 characters with no controls"
                ));
            }
            if op.file && op.effect != Effect::Write {
                return Err(format!("operations.{name}.file requires effect write"));
            }
        }
        Ok(spec)
    }
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    Describe {
        ticket: Option<String>,
    },
    Grant {
        source: String,
        installation: String,
        contract: String,
        operation: String,
        effect: Effect,
        args: Value,
        #[serde(default)]
        file: Option<FileMeta>,
    },
    Invoke {
        grant: String,
        source: String,
    },
}

pub struct Grant {
    pub spec: Arc<RemoteSpec>,
    pub client: String,
    pub source: String,
    pub operation: String,
    pub args: Value,
    pub file: Option<FileMeta>,
}

/// Bounded across all browsers. Get and remove under one lock, even when
/// concurrent requests race to spend the same grant.
#[derive(Default)]
pub struct Grants(BTreeMap<String, (Instant, Grant)>);

impl Grants {
    pub fn issue(&mut self, grant: Grant) -> Option<String> {
        let now = Instant::now();
        self.0.retain(|_, (until, _)| *until > now);
        if self.0.len() >= MAX_GRANTS {
            return None;
        }
        let token = pairing::random_hex(24).ok()?;
        self.0.insert(token.clone(), (now + GRANT_FOR, grant));
        Some(token)
    }

    pub fn take(
        &mut self,
        token: &str,
        client: &str,
        source: &str,
        spec: &Arc<RemoteSpec>,
        file: bool,
    ) -> Option<Grant> {
        let (until, grant) = self.0.get(token)?;
        if *until <= Instant::now()
            || grant.client != client
            || grant.source != source
            || !Arc::ptr_eq(&grant.spec, spec)
            || grant.file.is_some() != file
        {
            return None;
        }
        self.0.remove(token).map(|(_, grant)| grant)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn declaration() -> Value {
        json!({"contract":"peek.jobs.v1","operations":{"runNext":{"label":"Run next","effect":"write"}}})
    }

    #[test]
    fn declarations_must_be_bounded_and_explicit() {
        assert!(RemoteSpec::parse(declaration()).is_some());
        for bad in ["", "_bad", "a/b", &"a".repeat(49)] {
            let spec = json!({"contract":"v1","operations":{bad:{"label":"x","effect":"read"}}});
            assert!(RemoteSpec::parse(spec).is_none(), "accepted {bad:?}");
        }
        for (key, value) in [
            ("effect", "other"),
            ("label", " "),
            ("label", "first\nsecond"),
        ] {
            let mut spec = declaration();
            spec["operations"]["runNext"][key] = value.into();
            assert!(RemoteSpec::parse(spec).is_none());
        }
        assert!(
            serde_json::from_value::<Request>(
                json!({"t":"invoke","grant":"g","source":"a","args":1})
            )
            .is_err()
        );
        let mut file = declaration();
        file["operations"]["runNext"]["file"] = true.into();
        assert!(RemoteSpec::parse(file).is_some());
        let mut read_file = declaration();
        read_file["operations"]["runNext"]["effect"] = "read".into();
        read_file["operations"]["runNext"]["file"] = true.into();
        assert!(RemoteSpec::parse(read_file).is_none());
        assert!(FileMeta { name: "folder/file".into(), size: 0 }.validate().is_err());
        assert!(FileMeta { name: "upload.bin".into(), size: MAX_FILE_SIZE }.validate().is_ok());
        assert!(FileMeta { name: "upload.bin".into(), size: MAX_FILE_SIZE + 1 }.validate().is_err());
    }

    #[test]
    fn grants_bind_the_pairing_source_and_live_declaration_and_expire() {
        let mut grants = Grants::default();
        let spec = RemoteSpec::parse(declaration()).unwrap();
        let other = RemoteSpec::parse(declaration()).unwrap();
        let grant = || Grant {
            spec: spec.clone(),
            client: "browser".into(),
            source: "desk".into(),
            operation: "runNext".into(),
            args: Value::Null,
            file: None,
        };
        let token = grants.issue(grant()).unwrap();
        assert!(grants.take(&token, "browser", "desk", &other, false).is_none());
        assert!(grants.take(&token, "browser", "other", &spec, false).is_none());
        assert!(grants.take(&token, "other", "desk", &spec, false).is_none());
        assert!(grants.take(&token, "browser", "desk", &spec, false).is_some());
        assert!(grants.take(&token, "browser", "desk", &spec, false).is_none());
        grants.0.insert(token.clone(), (Instant::now(), grant()));
        assert!(grants.take(&token, "browser", "desk", &spec, false).is_none());
        for _ in 0..MAX_GRANTS {
            assert!(grants.issue(grant()).is_some());
        }
        assert!(grants.issue(grant()).is_none());
    }
}
