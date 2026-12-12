//! Blocking provider protocol v1. Keep stdout for frames and stop on EOF.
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

pub fn settings() -> Value {
    std::env::var("PEEK_SETTINGS")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

pub fn view_only() -> bool {
    std::env::var("PEEK_VIEW_ONLY").is_ok_and(|v| v == "1")
}

#[derive(Debug, PartialEq)]
pub enum Event {
    Open(u64, Value),
    Close(u64),
    Text(u64, Value),
    Binary(u64, Vec<u8>),
}

/// Reads until Peek closes stdin. Skip malformed and oversized messages without
/// losing alignment. Choose a limit appropriate for the provider's requests.
pub fn events(max_bytes: usize) -> impl Iterator<Item = Event> {
    read_events(BufReader::new(io::stdin().lock()), max_bytes)
}

fn read_events(mut input: impl Read, max_bytes: usize) -> impl Iterator<Item = Event> {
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
                OPEN | TEXT => {
                    let Ok(value) = serde_json::from_slice(&bytes) else {
                        continue;
                    };
                    if header[4] == OPEN {
                        Event::Open(channel, value)
                    } else {
                        Event::Text(channel, value)
                    }
                }
                CLOSE => Event::Close(channel),
                BINARY => Event::Binary(channel, bytes),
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
    fn header_is_little_endian_and_log_is_raw() {
        let mut pipe = Pipe(Vec::new());
        pipe.log("ok").unwrap();
        assert_eq!(pipe.0, [2, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, b'o', b'k']);
    }
}
