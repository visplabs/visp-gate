//! The log at an unset `RUST_LOG`, installed as `main` installs it.
#![allow(clippy::expect_used)]
mod log_support;

#[tokio::test]
async fn every_line_is_written_at_the_default_level() {
    log_support::every_line_is_written(None).await;
}
