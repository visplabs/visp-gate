//! The server's log as `main` installs it: the global subscriber and the
//! `log` crate bridge. A process can install it once, so each test binary
//! that uses this has a single test.
use std::sync::{Arc, Mutex};
use tracing_subscriber::util::SubscriberInitExt;

/// Everything the log writes.
#[derive(Clone, Default)]
pub struct Capture(Arc<Mutex<Vec<u8>>>);
impl std::io::Write for Capture {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Capture {
    type Writer = Capture;
    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}
impl Capture {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(
            &self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
        .into_owned()
    }
}

/// With the log installed as `main` installs it, under `RUST_LOG=env`, every
/// line the server writes at INFO and above is there: after metadata
/// statements (whose driver checks `log` levels and tracing interest
/// without writing an event), after target failures, and after a
/// PostgreSQL notice, which itself is never written.
pub async fn every_line_is_written(env: Option<&str>) {
    let Ok(url) = std::env::var("VISP_GATE_TEST_DATABASE_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_DATABASE_URL is not set");
        return;
    };
    let capture = Capture::default();
    vda_server::config::logger(false, env, capture.clone()).init();
    let pool = sqlx::PgPool::connect(&url)
        .await
        .expect("metadata database");
    const N: usize = 10;
    for n in 0..N {
        sqlx::query("SELECT 1")
            .execute(&pool)
            .await
            .expect("a metadata statement");
        tracing::info!(target: "vda_server::app", n, "request completed");
        let _ = vda_server::error::ApiError::from(vda_connectors::ConnectorError::Database(
            vda_connectors::DatabaseError {
                code: Some("28P01".into()),
                message: "password authentication failed for user \"gate\"".into(),
                while_preparing: false,
                kind: "database",
            },
        ));
    }
    sqlx::query("DO $$ BEGIN RAISE NOTICE 'notice-zq7719'; RAISE WARNING 'warning-zq7720'; END $$")
        .execute(&pool)
        .await
        .expect("a notice");
    tracing::warn!(target: "vda_server::app", "after the notice");
    pool.close().await;
    let text = capture.text();
    assert_eq!(text.matches("request completed").count(), N, "{text}");
    assert_eq!(text.matches("target statement failed").count(), N, "{text}");
    assert!(text.contains("after the notice"), "{text}");
    assert!(
        !text.contains("zq7719") && !text.contains("zq7720"),
        "{text}"
    );
}
