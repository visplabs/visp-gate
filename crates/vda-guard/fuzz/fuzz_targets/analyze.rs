//! libFuzzer target: the guard must never panic, must be deterministic, and
//! must never return SQL to run for a statement it denied.
//!
//! `docs/DEVELOPMENT.md` says how to run it from the SQL in `fuzz/seeds`.
#![no_main]

use libfuzzer_sys::fuzz_target;

#[path = "../../tests/support/invariants.rs"]
mod invariants;

fuzz_target!(|sql: &str| invariants::check(sql));
