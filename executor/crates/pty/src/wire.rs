//! Frames on a terminal host's pipe: `[kind u8][len u32 LE][payload]`.

use std::io;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// A frame larger than this ends the connection: nothing sends more than a
/// read of the console's output or a paste.
pub const MAX_FRAME: usize = 1 << 20;

const OUTPUT: u8 = 1;
const INPUT: u8 = 2;
const RESIZE: u8 = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    /// Host to client: terminal output starting at `offset`.
    Output { offset: u64, bytes: Vec<u8> },
    /// Client to host: bytes typed into the terminal.
    Input(Vec<u8>),
    /// Client to host: a new console size.
    Resize { cols: u16, rows: u16 },
}

/// The next frame, or `None` at a clean end of the stream.
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<Frame>> {
    let mut head = [0_u8; 5];
    match reader.read_exact(&mut head[..1]).await {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    reader.read_exact(&mut head[1..]).await?;
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > MAX_FRAME {
        return Err(invalid("frame too large"));
    }
    let mut payload = vec![0; len];
    reader.read_exact(&mut payload).await?;
    let frame = match head[0] {
        OUTPUT if len >= 8 => {
            let bytes = payload.split_off(8);
            let offset = u64::from_le_bytes(payload.try_into().map_err(|_| invalid("offset"))?);
            Frame::Output { offset, bytes }
        }
        INPUT => Frame::Input(payload),
        RESIZE if len == 4 => Frame::Resize {
            cols: u16::from_le_bytes([payload[0], payload[1]]),
            rows: u16::from_le_bytes([payload[2], payload[3]]),
        },
        _ => return Err(invalid("unknown frame")),
    };
    Ok(Some(frame))
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, frame: &Frame) -> io::Result<()> {
    let mut buf = Vec::new();
    let (kind, payload): (u8, &[u8]) = match frame {
        Frame::Output { offset, bytes } => {
            buf.extend_from_slice(&offset.to_le_bytes());
            buf.extend_from_slice(bytes);
            (OUTPUT, &buf)
        }
        Frame::Input(bytes) => (INPUT, bytes),
        Frame::Resize { cols, rows } => {
            buf.extend_from_slice(&cols.to_le_bytes());
            buf.extend_from_slice(&rows.to_le_bytes());
            (RESIZE, &buf)
        }
    };
    let len = u32::try_from(payload.len()).map_err(|_| invalid("frame too large"))?;
    let mut out = Vec::with_capacity(payload.len() + 5);
    out.push(kind);
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(payload);
    writer.write_all(&out).await?;
    writer.flush().await
}

fn invalid(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what.to_owned())
}

#[cfg(test)]
mod tests {
    use super::{Frame, read_frame, write_frame};

    #[tokio::test]
    async fn frames_round_trip() {
        let frames = [
            Frame::Output {
                offset: 1 << 40,
                bytes: b"\x1b[32mok".to_vec(),
            },
            Frame::Input(b"ls\r".to_vec()),
            Frame::Input(Vec::new()),
            Frame::Resize {
                cols: 160,
                rows: 48,
            },
        ];
        let mut buf = Vec::new();
        for frame in &frames {
            write_frame(&mut buf, frame).await.expect("write");
        }
        let mut reader = buf.as_slice();
        for frame in frames {
            assert_eq!(read_frame(&mut reader).await.expect("read"), Some(frame));
        }
        assert_eq!(read_frame(&mut reader).await.expect("end"), None);
    }
}
