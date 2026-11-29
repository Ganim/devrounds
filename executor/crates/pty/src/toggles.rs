/// The longest parameter string of a sequence [`Toggles`] removes
/// (`8;32767;32767`); anything longer is passed on at once.
const MAX_PARAMS: usize = 16;
const ESC: u8 = 0x1b;

/// Filters pseudo console output (ported from devlanes'
/// `runner-windows/src/terminal.rs`, without its repaint marking, which only
/// its screen model needs).
///
/// It removes the sequences the inbox console host sends for itself:
/// win32-input-mode (`ESC[?9001h`/`l`) and focus reporting (`ESC[?1004h`/`l`),
/// which it asks of the terminal it renders to and which a viewer would answer
/// with key encodings and focus events the program never asked for, and the
/// window size report `ESC[8;<rows>;<columns>t` it sends after some resizes,
/// which would resize a viewer's window. A sequence split across reads is
/// held until it ends; everything else passes unchanged.
#[derive(Debug, Default)]
pub struct Toggles {
    /// The start of a control sequence that may be one to remove.
    pending: Vec<u8>,
}

impl Toggles {
    /// `bytes` without the removed sequences. The start of a sequence at the
    /// end is kept for the next call.
    pub fn filter(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len() + self.pending.len());
        for &byte in bytes {
            self.feed(byte, &mut out);
        }
        out
    }

    /// What is held at the end of output; it never became a removed sequence.
    pub fn finish(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pending)
    }

    fn feed(&mut self, byte: u8, out: &mut Vec<u8>) {
        if self.pending.is_empty() {
            if byte == ESC {
                self.pending.push(byte);
            } else {
                out.push(byte);
            }
            return;
        }
        let at = self.pending.len();
        let accepted = match at {
            1 => byte == b'[',
            _ if (0x30..=0x3f).contains(&byte) => {
                if at - 2 >= MAX_PARAMS {
                    out.append(&mut self.pending);
                    out.push(byte);
                    return;
                }
                true
            }
            _ if (0x40..=0x7e).contains(&byte) => {
                self.pending.push(byte);
                let sequence = std::mem::take(&mut self.pending);
                let params = &sequence[2..sequence.len() - 1];
                if !removed(params, byte) {
                    out.extend_from_slice(&sequence);
                }
                return;
            }
            _ => false,
        };
        if accepted {
            self.pending.push(byte);
        } else {
            // Not a sequence that is removed; the byte may start one itself.
            out.append(&mut self.pending);
            self.feed(byte, out);
        }
    }
}

/// Whether `ESC [ <params> <last>` is one of the sequences [`Toggles`] removes.
fn removed(params: &[u8], last: u8) -> bool {
    match last {
        b'h' | b'l' => params == b"?9001" || params == b"?1004",
        b't' => {
            let mut fields = params.split(|&byte| byte == b';');
            fields.next() == Some(b"8")
                && fields
                    .by_ref()
                    .take(2)
                    .filter(|field| !field.is_empty() && field.iter().all(u8::is_ascii_digit))
                    .count()
                    == 2
                && fields.next().is_none()
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::Toggles;

    /// The console host's toggles and size reports go, wherever reads split
    /// them; other sequences, including look-alikes, stay byte for byte.
    #[test]
    fn toggles_are_removed_across_reads() {
        let input: &[u8] = b"\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[Hred\r\n\
            \x1b[8;20;80t\x1b[?1049h\x1b[?9001;1004h\x1b[8;1t\x1b[18t\x1b[38;5;1mx\x1b\x1b[?1004l\
            \x1b[?9001l\x1b]0;title\x07\x1b[?10040h\x1b[8;5;9tok\x1b[?9001";
        let kept: &[u8] = b"\x1b[?25l\x1b[2J\x1b[Hred\r\n\x1b[?1049h\x1b[?9001;1004h\
            \x1b[8;1t\x1b[18t\x1b[38;5;1mx\x1b\x1b]0;title\x07\x1b[?10040hok";
        for split in 0..=input.len() {
            let mut toggles = Toggles::default();
            let mut out = toggles.filter(&input[..split]);
            out.extend(toggles.filter(&input[split..]));
            assert_eq!(out, kept, "split at {split}");
            assert_eq!(toggles.finish(), b"\x1b[?9001", "split at {split}");
        }
    }

    /// A long parameter string passes as soon as it cannot be removed.
    #[test]
    fn long_sequences_pass_at_once() {
        let mut toggles = Toggles::default();
        let long = format!("\x1b[{}", "1;".repeat(20));
        assert_eq!(toggles.filter(long.as_bytes()), long.as_bytes());
        assert!(toggles.finish().is_empty());
    }
}
