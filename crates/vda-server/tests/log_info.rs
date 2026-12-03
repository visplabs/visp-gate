//! The log at `RUST_LOG=info`, installed as `main` installs it.
#![allow(clippy::expect_used)]
mod log_support;

#[tokio::test]
async fn every_line_is_written_at_info() {
    log_support::every_line_is_written(Some("info")).await;
}
