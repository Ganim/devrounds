use std::collections::VecDeque;

/// The last bytes a terminal printed, each known by its offset in everything
/// it printed.
#[derive(Debug)]
pub struct Ring {
    bytes: VecDeque<u8>,
    /// The offset of the oldest byte kept.
    start: u64,
    capacity: usize,
}

impl Ring {
    pub fn new(capacity: usize) -> Self {
        Self {
            bytes: VecDeque::with_capacity(capacity),
            start: 0,
            capacity,
        }
    }

    /// Appends `bytes`, dropping the oldest past the capacity; the offset of
    /// the first byte appended.
    pub fn push(&mut self, bytes: &[u8]) -> u64 {
        let offset = self.end();
        self.bytes.extend(bytes);
        let over = self.bytes.len().saturating_sub(self.capacity);
        self.bytes.drain(..over);
        self.start += over as u64;
        offset
    }

    /// The offset after the newest byte.
    pub fn end(&self) -> u64 {
        self.start + self.bytes.len() as u64
    }

    /// The offset of the oldest byte kept and the bytes from there.
    pub fn snapshot(&self) -> (u64, Vec<u8>) {
        (self.start, self.bytes.iter().copied().collect())
    }

    /// Drops every byte kept; offsets go on from the end.
    pub fn clear(&mut self) {
        self.start = self.end();
        self.bytes.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::Ring;

    /// Offsets keep counting past what the ring dropped.
    #[test]
    fn offsets_survive_the_wrap() {
        let mut ring = Ring::new(4);
        assert_eq!(ring.push(b"abc"), 0);
        assert_eq!(ring.push(b"def"), 3);
        assert_eq!(ring.snapshot(), (2, b"cdef".to_vec()));
        assert_eq!(ring.push(b"0123456789"), 6);
        assert_eq!(ring.snapshot(), (12, b"6789".to_vec()));
        assert_eq!(ring.end(), 16);
        ring.clear();
        assert_eq!(ring.snapshot(), (16, Vec::new()));
        assert_eq!(ring.push(b"x"), 16);
    }
}
