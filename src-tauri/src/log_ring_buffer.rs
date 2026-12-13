use crate::models::LogEntry;
use std::collections::VecDeque;

pub const DEFAULT_MAX_LOG_LINES: usize = 10_000;
pub const DEFAULT_MAX_LOG_BYTES: usize = 32 * 1024 * 1024;
pub const DEFAULT_MAX_LOG_ENTRY_BYTES: usize = 256 * 1024;

fn entry_fixed_overhead_bytes(entry: &LogEntry) -> usize {
    entry.service_id.len() + entry.stream.len() + entry.level.len() + 128
}

fn estimate_entry_bytes(entry: &LogEntry) -> usize {
    entry.raw.len() + entry.plain.len() + entry_fixed_overhead_bytes(entry)
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn truncate_utf8_for_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    let approx_suffix = format!("... [truncated {} bytes]", text.len());
    if approx_suffix.len() >= max_bytes {
        let end = floor_char_boundary(text, max_bytes);
        return text[..end].to_string();
    }
    let keep = floor_char_boundary(text, max_bytes - approx_suffix.len());
    let omitted = text.len() - keep;
    format!("{}... [truncated {} bytes]", &text[..keep], omitted)
}

fn cap_entry_to_budget(mut entry: LogEntry, max_entry_bytes: usize) -> LogEntry {
    if estimate_entry_bytes(&entry) <= max_entry_bytes {
        return entry;
    }
    let overhead = entry_fixed_overhead_bytes(&entry);
    let payload_budget = max_entry_bytes.saturating_sub(overhead);
    let max_field_bytes = payload_budget / 2;
    entry.raw = truncate_utf8_for_bytes(&entry.raw, max_field_bytes);
    entry.plain = truncate_utf8_for_bytes(&entry.plain, max_field_bytes);
    entry
}

/// Fixed-capacity ring log buffer with dual line + byte bounds and
/// O(log N) binary-search cursor queries for strictly monotonic entry IDs.
pub struct LogRingBuffer {
    max_lines: usize,
    max_bytes: usize,
    max_entry_bytes: usize,
    entries: VecDeque<LogEntry>,
    total_bytes: usize,
    evicted: bool,
}

impl Default for LogRingBuffer {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_LOG_LINES, DEFAULT_MAX_LOG_BYTES)
    }
}

impl LogRingBuffer {
    pub fn new(max_lines: usize, max_bytes: usize) -> Self {
        Self::with_entry_limit(max_lines, max_bytes, DEFAULT_MAX_LOG_ENTRY_BYTES)
    }

    pub fn with_entry_limit(max_lines: usize, max_bytes: usize, max_entry_bytes: usize) -> Self {
        let bounded_max_bytes = max_bytes.max(1024);
        Self {
            max_lines: max_lines.max(1),
            max_bytes: bounded_max_bytes,
            max_entry_bytes: max_entry_bytes.clamp(1024, bounded_max_bytes),
            entries: VecDeque::new(),
            total_bytes: 0,
            evicted: false,
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn byte_len(&self) -> usize {
        self.total_bytes
    }

    #[cfg(test)]
    pub fn has_evicted(&self) -> bool {
        self.evicted
    }

    pub fn iter(&self) -> std::collections::vec_deque::Iter<'_, LogEntry> {
        self.entries.iter()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
        self.evicted = false;
    }

    pub fn push(&mut self, entry: LogEntry) -> LogEntry {
        let bounded = cap_entry_to_budget(entry, self.max_entry_bytes);
        let entry_bytes = estimate_entry_bytes(&bounded);
        self.entries.push_back(bounded.clone());
        self.total_bytes = self.total_bytes.saturating_add(entry_bytes);

        while self.entries.len() > self.max_lines {
            if let Some(oldest) = self.entries.pop_front() {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(estimate_entry_bytes(&oldest));
                self.evicted = true;
            }
        }

        while self.entries.len() > 1 && self.total_bytes > self.max_bytes {
            if let Some(oldest) = self.entries.pop_front() {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(estimate_entry_bytes(&oldest));
                self.evicted = true;
            }
        }
        bounded
    }

    pub fn to_vec(&self, limit: Option<usize>) -> Vec<LogEntry> {
        let lim = limit.filter(|n| *n > 0);
        match lim {
            Some(l) if self.entries.len() > l => self
                .entries
                .iter()
                .skip(self.entries.len() - l)
                .cloned()
                .collect(),
            _ => self.entries.iter().cloned().collect(),
        }
    }

    pub fn get_since(&self, limit: Option<usize>, after_id: Option<u64>) -> (Vec<LogEntry>, bool) {
        let lim = limit.filter(|n| *n > 0);
        let Some(aid) = after_id.filter(|n| *n > 0) else {
            return (self.to_vec(lim), false);
        };
        if self.entries.is_empty() {
            return (Vec::new(), true);
        }

        let last_server_id = self.entries.back().map(|e| e.id).unwrap_or(0);
        let (mut lo, mut hi) = (0usize, self.entries.len());
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.entries[mid].id < aid {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }

        let anchor_present = self.entries.get(lo).is_some_and(|e| e.id == aid);
        if last_server_id < aid
            || (self.entries.len() < self.max_lines && !self.evicted && !anchor_present)
        {
            return (self.to_vec(lim), true);
        }

        let first_new = if anchor_present { lo + 1 } else { lo };
        let avail = self.entries.len().saturating_sub(first_new);
        if avail == 0 {
            return (Vec::new(), false);
        }
        let take = match lim {
            Some(l) if l < avail => l,
            _ => avail,
        };
        let start = self.entries.len() - take;
        let out = self.entries.iter().skip(start).cloned().collect();
        (out, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_entry(id: u64, text: &str) -> LogEntry {
        LogEntry {
            id,
            service_id: "svc-1".into(),
            ts: id * 10,
            stream: "stdout".into(),
            level: "INFO".into(),
            raw: text.to_string(),
            plain: text.to_string(),
        }
    }

    #[test]
    fn evicts_oldest_entries_when_byte_budget_exceeded_without_false_reset() {
        let mut buf = LogRingBuffer::new(100, 2048);
        let payload = "x".repeat(300); // ~750 bytes per entry (raw + plain + overhead)
        for id in 1..=8 {
            buf.push(mk_entry(id, &payload));
        }
        assert!(buf.has_evicted(), "byte eviction should mark buffer evicted");
        assert!(buf.len() < 8, "older entries must be evicted under byte cap");
        assert!(buf.len() >= 1, "at least one newest entry must be retained");
        assert!(
            buf.byte_len() <= 2048,
            "byte_len {} must stay within 2048 budget",
            buf.byte_len()
        );
        let all = buf.to_vec(None);
        assert_eq!(all.last().unwrap().id, 8);

        // Passing an evicted anchor ID should NOT falsely report a clear/reset
        let (delta, reset) = buf.get_since(None, Some(1));
        assert!(!reset, "evicted anchor must not trigger reset=true");
        assert_eq!(delta.len(), all.len());

        // Clear resets eviction state and triggers reset=true for stale cursor
        buf.clear();
        assert!(!buf.has_evicted());
        assert_eq!(buf.byte_len(), 0);
        buf.push(mk_entry(9, "fresh"));
        let (after_clear, reset_after_clear) = buf.get_since(None, Some(8));
        assert!(reset_after_clear);
        assert_eq!(after_clear.len(), 1);
        assert_eq!(after_clear[0].id, 9);
    }

    #[test]
    fn truncates_single_oversized_entry_within_strict_byte_budget() {
        let mut buf = LogRingBuffer::new(10, 1024);
        let stored = buf.push(mk_entry(1, &"中".repeat(1000)));
        assert_eq!(buf.len(), 1);
        assert_eq!(stored.id, 1);
        assert!(
            buf.byte_len() <= 1024,
            "single oversized entry must stay within 1024 byte budget, got {}",
            buf.byte_len()
        );
        assert!(
            stored.plain.contains("[truncated "),
            "truncated entry should include truncation marker: {}",
            stored.plain
        );
        assert_eq!(buf.to_vec(None)[0].plain, stored.plain);
    }
}
