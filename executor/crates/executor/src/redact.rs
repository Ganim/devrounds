//! Redaction of the secret values injected into a run (`Offer.secret_env`)
//! from everything the run reports: log segment lines, step names, `tail`
//! and `summary`. The control plane applies the same redaction on ingest as a
//! second fence (`control-plane/src/secrets/redact.ts`); both compute the
//! same forms, checked against `fixtures/redaction-forms.json`.
//!
//! Each value is searched for as written and in the encodings a program
//! commonly prints it in: percent-encoded, JSON-escaped, hex, and base64
//! (standard and URL alphabets) at each of the three byte alignments it can
//! take inside a longer base64 string. A value split across lines, or in an
//! encoding not listed, is not caught.

use base64::Engine;
use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use devrounds_protocol::SecretEnv;

/// Shorter forms are dropped: a base64 run of a few characters matches
/// ordinary text. The control plane refuses values under 12 characters.
const MIN_FORM: usize = 8;

/// Replaces every form of every injected value with `[secret:<name>]`.
#[derive(Default)]
pub struct Redactor {
    /// Longest form first, so a form inside a longer one never cuts it.
    pairs: Vec<(String, String)>,
}

// The forms are as sensitive as the values: never printed.
impl std::fmt::Debug for Redactor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Redactor({} forms)", self.pairs.len())
    }
}

impl Redactor {
    pub fn new(secrets: &[SecretEnv]) -> Self {
        let mut pairs: Vec<(String, String)> = secrets
            .iter()
            .flat_map(|secret| {
                let marker = format!("[secret:{}]", secret.secret);
                forms(secret.value.expose())
                    .into_iter()
                    .map(move |form| (form, marker.clone()))
            })
            .collect();
        pairs.sort_by_key(|(form, _)| std::cmp::Reverse(form.len()));
        Self { pairs }
    }

    /// The `(form, marker)` pairs, for a run handed to a successor executor
    /// (`handover.rs`): they go over the private pipe only, never into the
    /// store, since the Offer's values are gone once the run spawned.
    pub fn to_handover(&self) -> Vec<(String, String)> {
        self.pairs.clone()
    }

    /// The redactor of a run handed over with [`Redactor::to_handover`].
    pub fn from_handover(mut pairs: Vec<(String, String)>) -> Self {
        pairs.sort_by_key(|(form, _)| std::cmp::Reverse(form.len()));
        Self { pairs }
    }

    /// Nothing to redact: callers skip the work.
    pub fn is_empty(&self) -> bool {
        self.pairs.is_empty()
    }

    /// The length of the longest form: a stream holds back one byte less, so
    /// no form is cut between two chunks.
    pub fn longest(&self) -> usize {
        self.pairs.first().map_or(0, |(form, _)| form.len())
    }

    pub fn redact(&self, text: &str) -> String {
        let mut out = text.to_owned();
        for (form, marker) in &self.pairs {
            if out.contains(form.as_str()) {
                out = out.replace(form.as_str(), marker);
            }
        }
        out
    }
}

fn percent_encoded(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 3);
    for &byte in bytes {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The characters of the base64 of `bytes` that do not depend on what comes
/// before or after them, when `bytes` starts `shift` bytes into a 3-byte group.
fn base64_core(bytes: &[u8], shift: usize, engine: &impl Engine) -> String {
    let mut padded = vec![0u8; shift];
    padded.extend_from_slice(bytes);
    let encoded = engine.encode(&padded);
    let start = (shift * 8).div_ceil(6);
    let end = ((shift + bytes.len()) * 8 / 6).min(encoded.len());
    encoded.get(start..end).unwrap_or_default().to_owned()
}

/// Every form of `value` searched for, longest first; the same set as the
/// control plane's `forms`.
pub fn forms(value: &str) -> Vec<String> {
    let bytes = value.as_bytes();
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    // serde_json escapes as JSON.stringify does: quote, backslash, the short
    // control escapes and \u00xx for the other control characters.
    let json = serde_json::to_string(value).unwrap_or_default();
    let json = json
        .get(1..json.len().saturating_sub(1))
        .unwrap_or_default()
        .to_owned();
    let mut all = vec![
        value.to_owned(),
        percent_encoded(bytes),
        json,
        hex.to_ascii_uppercase(),
        hex,
    ];
    for shift in 0..3 {
        all.push(base64_core(bytes, shift, &STANDARD_NO_PAD));
        all.push(base64_core(bytes, shift, &URL_SAFE_NO_PAD));
    }
    all.retain(|form| form.len() >= MIN_FORM);
    all.sort();
    all.dedup();
    all.sort_by_key(|form| std::cmp::Reverse(form.len()));
    all
}

#[cfg(test)]
mod tests {
    use devrounds_protocol::{SecretEnv, SecretValue};
    use serde::Deserialize;

    use super::{Redactor, forms};

    #[derive(Deserialize)]
    struct Case {
        value: String,
        forms: Vec<String>,
    }

    #[test]
    /// The control plane's forms of the same values, written to the fixture
    /// by its own test: both fences must look for the same strings.
    fn forms_match_the_control_plane() {
        let text = include_str!("../fixtures/redaction-forms.json");
        let cases: Vec<Case> = serde_json::from_str(text).expect("fixture");
        for case in cases {
            let mut ours = forms(&case.value);
            let mut theirs = case.forms;
            ours.sort();
            theirs.sort();
            assert_eq!(ours, theirs, "{:?}", case.value);
        }
    }

    #[test]
    fn every_form_becomes_the_marker() {
        let redactor = Redactor::new(&[SecretEnv {
            name: "GH_TOKEN".to_owned(),
            secret: "gh-token".to_owned(),
            value: SecretValue::new("ghp_AbCdEf0123456789".to_owned()),
        }]);
        assert!(!redactor.is_empty());
        for form in forms("ghp_AbCdEf0123456789") {
            let line = format!("x={form};");
            assert_eq!(redactor.redact(&line), "x=[secret:gh-token];", "{form}");
        }
        assert_eq!(redactor.redact("nothing here"), "nothing here");
        assert!(Redactor::new(&[]).is_empty());
    }
}
