//! Blocking provider protocol v1. Keep stdout for frames and stop on EOF.
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::Path;

const HEADER: usize = 13;
const OPEN: u8 = 1;
const CLOSE: u8 = 2;
const TEXT: u8 = 3;
const BINARY: u8 = 4;
const STATE: u8 = 5;
const LOG: u8 = 6;
const ABOUT: u8 = 7;
const OFFER: u8 = 8;
/// A host-originated remote operation. It is never decoded by `events`.
const OPERATION: u8 = 9;

pub fn settings() -> Value {
    std::env::var("PEEK_SETTINGS")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

pub fn view_only() -> bool {
    std::env::var("PEEK_VIEW_ONLY").is_ok_and(|v| v == "1")
}

/// Browser-reported status and the last record from the same provider on a peer.
/// A record may be stale and never authorizes an action.
#[derive(Debug, Deserialize, PartialEq)]
pub struct Peer<R = Value> {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub up: bool,
    pub record: Option<R>,
}

/// Decode the provisional `peers` list on a card view or action request.
/// A malformed entry does not hide other machines.
pub fn peers<R: DeserializeOwned>(request: &Value) -> Vec<Peer<R>> {
    let Some(entries) = request["peers"].as_array() else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| Peer::<R>::deserialize(entry).ok())
        .filter(|peer| !peer.id.is_empty())
        .collect()
}

#[derive(Debug, PartialEq)]
pub enum Event {
    Open(u64, Value),
    Close(u64),
    Text(u64, Value),
    Binary(u64, Vec<u8>),
}

/// Events returned by [`events_with_operations`]. The existing provider
/// events remain nested so callers can keep their current `Event` match arms.
#[derive(Debug, PartialEq)]
pub enum EventOrOperation {
    Event(Event),
    Operation(u64, Value),
}

/// Reads until Peek closes stdin. Skip malformed and oversized messages without
/// losing alignment. Choose a limit appropriate for the provider's requests.
pub fn events(max_bytes: usize) -> impl Iterator<Item = Event> {
    read_events(BufReader::new(io::stdin().lock()), max_bytes)
}

/// Reads the normal provider events and the host-only operation frame.
///
/// Kind 9 is available only through this opt-in API. A JSON text message that
/// happens to contain an operation-shaped object remains [`Event::Text`].
pub fn events_with_operations(max_bytes: usize) -> impl Iterator<Item = EventOrOperation> {
    read_events_with_operations(BufReader::new(io::stdin().lock()), max_bytes)
}

fn read_events(input: impl Read, max_bytes: usize) -> impl Iterator<Item = Event> {
    read_events_with_operations(input, max_bytes).filter_map(|event| match event {
        EventOrOperation::Event(event) => Some(event),
        EventOrOperation::Operation(..) => None,
    })
}

fn read_events_with_operations(
    mut input: impl Read,
    max_bytes: usize,
) -> impl Iterator<Item = EventOrOperation> {
    std::iter::from_fn(move || {
        loop {
            let mut header = [0; HEADER];
            input.read_exact(&mut header).ok()?;
            let size = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
            let channel = u64::from_le_bytes(header[5..].try_into().unwrap());
            if size > max_bytes {
                io::copy(&mut (&mut input).take(size as u64), &mut io::sink()).ok()?;
                continue;
            }
            let mut bytes = vec![0; size];
            input.read_exact(&mut bytes).ok()?;
            return Some(match header[4] {
                OPEN | TEXT | OPERATION => {
                    let Ok(value) = serde_json::from_slice(&bytes) else {
                        continue;
                    };
                    match header[4] {
                        OPEN => EventOrOperation::Event(Event::Open(channel, value)),
                        TEXT => EventOrOperation::Event(Event::Text(channel, value)),
                        OPERATION => EventOrOperation::Operation(channel, value),
                        _ => unreachable!(),
                    }
                }
                CLOSE => EventOrOperation::Event(Event::Close(channel)),
                BINARY => EventOrOperation::Event(Event::Binary(channel, bytes)),
                _ => continue,
            });
        }
    })
}

/// Flush each complete frame so that a waiting caller gets its answer.
pub struct Pipe<W = BufWriter<io::Stdout>>(W);

impl Pipe {
    pub fn stdout() -> Self {
        Self(BufWriter::new(io::stdout()))
    }
}

impl<W: Write> Pipe<W> {
    fn send(&mut self, kind: u8, channel: u64, bytes: &[u8]) -> io::Result<()> {
        let size = u32::try_from(bytes.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
        let mut header = [0; HEADER];
        header[..4].copy_from_slice(&size.to_le_bytes());
        header[4] = kind;
        header[5..].copy_from_slice(&channel.to_le_bytes());
        self.0.write_all(&header)?;
        self.0.write_all(bytes)?;
        self.0.flush()
    }

    pub fn about(&mut self, value: Value) -> io::Result<()> {
        self.send(ABOUT, 0, &serde_json::to_vec(&value)?)
    }

    pub fn text(&mut self, channel: u64, value: Value) -> io::Result<()> {
        self.send(TEXT, channel, &serde_json::to_vec(&value)?)
    }

    /// Serialize a shared update once. Each channel receives an ordinary text frame.
    pub fn broadcast_text(
        &mut self,
        channels: impl IntoIterator<Item = u64>,
        value: Value,
    ) -> io::Result<()> {
        let payload = serde_json::to_vec(&value)?;
        for channel in channels {
            self.send(TEXT, channel, &payload)?;
        }
        Ok(())
    }

    pub fn binary(&mut self, channel: u64, bytes: &[u8]) -> io::Result<()> {
        self.send(BINARY, channel, bytes)
    }

    /// Only save state that is safe to replay as an Open after a restart.
    pub fn state(&mut self, channel: u64, value: Value) -> io::Result<()> {
        self.send(STATE, channel, &serde_json::to_vec(&value)?)
    }

    pub fn log(&mut self, line: &str) -> io::Result<()> {
        self.send(LOG, 0, line.as_bytes())
    }

    pub fn offer(
        &mut self,
        channel: u64,
        path: &Path,
        name: &str,
        reference: &Value,
    ) -> io::Result<()> {
        let value = json!({"path": path.to_string_lossy(), "name": name, "ref": reference});
        self.send(OFFER, channel, &serde_json::to_vec(&value)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_bad_frames_and_preserves_channels() {
        let mut pipe = Pipe(Vec::new());
        pipe.send(OPEN, u64::MAX, br#"{"watch":true}"#).unwrap();
        pipe.send(TEXT, 1, b"{").unwrap();
        pipe.send(BINARY, 2, &[0; 17]).unwrap();
        pipe.send(99, 3, b"?").unwrap();
        pipe.text(4, json!({"t":"view"})).unwrap();
        pipe.binary(4, &[0, 255]).unwrap();
        pipe.send(CLOSE, u64::MAX, b"").unwrap();
        pipe.0.extend_from_slice(&[1, 0]);
        assert_eq!(
            read_events(&pipe.0[..], 16).collect::<Vec<_>>(),
            [
                Event::Open(u64::MAX, json!({"watch":true})),
                Event::Text(4, json!({"t":"view"})),
                Event::Binary(4, vec![0, 255]),
                Event::Close(u64::MAX)
            ]
        );
    }

    #[test]
    fn broadcast_keeps_full_channel_ids_and_skips_empty_audiences() {
        let mut pipe = Pipe(Vec::new());
        let view = json!({"t":"view","place":"page"});
        pipe.broadcast_text([], view.clone()).unwrap();
        pipe.broadcast_text([7, u64::MAX], view.clone()).unwrap();
        assert_eq!(
            read_events(&pipe.0[..], 256).collect::<Vec<_>>(),
            [Event::Text(7, view.clone()), Event::Text(u64::MAX, view)]
        );
    }

    #[test]
    fn peers_decode_independently_and_allow_missing_records() {
        #[derive(Deserialize)]
        struct Record {
            count: u32,
        }
        let request = json!({"peers": [
            {"id":"a","name":"Desk","up":false,"record":{"count":7}},
            {"id":"b","up":true,"record":{"count":"bad"}},
            {"id":"","up":true},
            {"id":"c","up":true},
            {"id":"d","up":false,"record":null}
        ]});
        let entries = peers::<Record>(&request);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name, "Desk");
        assert!(!entries[0].up);
        assert_eq!(entries[0].record.as_ref().unwrap().count, 7);
        assert_eq!(entries[1].id, "c");
        assert!(entries[1].record.is_none() && entries[2].record.is_none());
        assert!(peers::<Value>(&json!({})).is_empty());
    }

    #[test]
    fn operations_are_opt_in_and_text_stays_text() {
        let mut pipe = Pipe(Vec::new());
        pipe.send(OPERATION, 7, br#"{"t":"operation","name":"runNext"}"#)
            .unwrap();
        pipe.text(8, json!({"t":"operation", "name":"runNext"}))
            .unwrap();
        pipe.send(OPERATION, 9, &[b'{'; 17]).unwrap();
        pipe.text(10, json!({"t":"after"})).unwrap();

        assert_eq!(
            read_events(&pipe.0[..], 64).collect::<Vec<_>>(),
            [
                Event::Text(8, json!({"t":"operation", "name":"runNext"})),
                Event::Text(10, json!({"t":"after"}))
            ]
        );
        assert_eq!(
            read_events_with_operations(&pipe.0[..], 64).collect::<Vec<_>>(),
            [
                EventOrOperation::Operation(7, json!({"t":"operation", "name":"runNext"})),
                EventOrOperation::Event(Event::Text(8, json!({"t":"operation", "name":"runNext"}))),
                EventOrOperation::Event(Event::Text(10, json!({"t":"after"}))),
            ]
        );
    }

    #[test]
    fn opted_in_operations_obey_the_same_size_limit_and_alignment() {
        let mut pipe = Pipe(Vec::new());
        pipe.send(OPERATION, 1, &[b'0'; 65]).unwrap();
        pipe.send(OPERATION, 2, br#"{"ok":true}"#).unwrap();
        pipe.text(3, json!({"t":"after"})).unwrap();
        assert_eq!(
            read_events_with_operations(&pipe.0[..], 64).collect::<Vec<_>>(),
            [
                EventOrOperation::Operation(2, json!({"ok":true})),
                EventOrOperation::Event(Event::Text(3, json!({"t":"after"}))),
            ]
        );
    }

    #[test]
    fn header_is_little_endian_and_log_is_raw() {
        let mut pipe = Pipe(Vec::new());
        pipe.log("ok").unwrap();
        assert_eq!(pipe.0, [2, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, b'o', b'k']);
    }
}
