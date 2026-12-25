//! Cancellation and connection lifecycle safeguards.
use crate::{ConnectorError, DatabaseError};
use sqlx::{pool::PoolConnection, Connection, Database};
use std::{
    future::Future,
    ops::{Deref, DerefMut},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

/// Per-write state shared by the driver and its caller's absolute deadline.
#[derive(Debug, Default)]
pub struct CommitState(AtomicBool);

impl CommitState {
    /// Dropping the operation while awaiting COMMIT loses its acknowledgement.
    pub fn interrupted(&self, error: ConnectorError) -> ConnectorError {
        if self.0.load(Ordering::Relaxed) {
            ConnectorError::OutcomeUnknown
        } else {
            error
        }
    }

    pub(crate) async fn send<T>(
        &self,
        command: impl Future<Output = Result<T, sqlx::Error>>,
    ) -> Result<(), ConnectorError> {
        self.0.store(true, Ordering::Relaxed);
        let result = command.await;
        self.0.store(false, Ordering::Relaxed);
        match result {
            Ok(_) => Ok(()),
            // Only classify explicit rejections as definite. A transport
            // error, interruption, or ambiguous server error proves nothing.
            Err(sqlx::Error::Database(db))
                if db.code().is_some_and(|code| {
                    code.starts_with("23") // integrity constraints
                    || matches!(code.as_ref(), "40000" | "40001" | "40002" | "40P01" | "P0001")
                }) =>
            {
                Err(error(sqlx::Error::Database(db)))
            }
            Err(_) => Err(ConnectorError::OutcomeUnknown),
        }
    }
}

pub(crate) fn classify<T>(
    result: Result<T, ConnectorError>,
    commit: Option<&CommitState>,
) -> Result<T, ConnectorError> {
    match commit {
        Some(state) => result.map_err(|e| state.interrupted(e)),
        None => result,
    }
}

/// An unfinished operation must never return a connection to the pool.
pub(crate) struct GuardedConnection<DB: Database> {
    connection: PoolConnection<DB>,
    clean: bool,
    discard_hook: Option<Box<dyn FnOnce() + Send>>,
}
impl<DB: Database> GuardedConnection<DB> {
    pub(crate) fn new(connection: PoolConnection<DB>) -> Self {
        Self {
            connection,
            clean: false,
            discard_hook: None,
        }
    }
    pub(crate) fn on_discard(&mut self, hook: impl FnOnce() + Send + 'static) {
        self.discard_hook = Some(Box::new(hook));
    }
    pub(crate) fn clear_discard_hook(&mut self) {
        self.discard_hook = None;
    }
    pub(crate) fn clean(&mut self) {
        self.clean = true;
    }
    /// The work finished, but the session may hold state no reset can verify:
    /// close the connection instead of pooling it, without server-side cancellation.
    pub(crate) fn retire(&mut self) {
        self.clean = false;
        self.discard_hook = None;
    }
    pub(crate) fn discard(&mut self) {
        self.clean = false;
    }
}
impl<DB: Database> Deref for GuardedConnection<DB> {
    type Target = DB::Connection;
    fn deref(&self) -> &Self::Target {
        &self.connection
    }
}
impl<DB: Database> DerefMut for GuardedConnection<DB> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.connection
    }
}
impl<DB: Database> Drop for GuardedConnection<DB> {
    fn drop(&mut self) {
        if !self.clean {
            self.connection.close_on_drop();
            if let Some(hook) = self.discard_hook.take() {
                hook();
            }
        }
    }
}

pub(crate) async fn race<T>(
    future: impl Future<Output = Result<T, ConnectorError>>,
    cancel: &CancellationToken,
    timeout: Duration,
) -> Result<T, ConnectorError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(ConnectorError::Cancelled),
        _ = tokio::time::sleep(timeout) => Err(ConnectorError::Timeout),
        result = future => result,
    }
}

/// Deadline for resetting a released connection. The pool slot stays reserved
/// while the reset runs; on expiry the connection is closed instead of reused.
const RESET_TIMEOUT: Duration = Duration::from_secs(3);

/// Bounds an `after_release` reset. An error makes SQLx close the connection.
pub(crate) async fn bounded_reset(
    reset: impl Future<Output = Result<bool, sqlx::Error>>,
) -> Result<bool, sqlx::Error> {
    deadline(reset, RESET_TIMEOUT).await
}
async fn deadline(
    reset: impl Future<Output = Result<bool, sqlx::Error>>,
    limit: Duration,
) -> Result<bool, sqlx::Error> {
    tokio::time::timeout(limit, reset)
        .await
        .unwrap_or_else(|_| {
            Err(sqlx::Error::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "session reset timed out",
            )))
        })
}

pub(crate) async fn postgres(pool: &sqlx::PgPool, pid: i32) {
    let result = tokio::time::timeout(Duration::from_secs(1), async {
        // A fresh connection avoids deadlock when every pool slot is occupied.
        let mut connection = sqlx::PgConnection::connect_with(&pool.connect_options()).await?;
        let result = sqlx::query("SELECT pg_cancel_backend($1)")
            .bind(pid)
            .persistent(false)
            .execute(&mut connection)
            .await;
        let _ = connection.close_hard().await;
        result
    })
    .await;
    if !matches!(result, Ok(Ok(_))) {
        tracing::warn!("Postgres server-side cancellation failed; closing query connection");
    }
}
pub(crate) async fn mysql(pool: &sqlx::MySqlPool, id: u64) {
    let result = tokio::time::timeout(Duration::from_secs(1), async {
        let mut connection = sqlx::MySqlConnection::connect_with(&pool.connect_options()).await?;
        let result = sqlx::query(&format!("KILL QUERY {id}"))
            .persistent(false)
            .execute(&mut connection)
            .await;
        let _ = connection.close_hard().await;
        result
    })
    .await;
    if !matches!(result, Ok(Ok(_))) {
        tracing::warn!("MySQL server-side cancellation failed; closing query connection");
    }
}

/// An error while a connection is taken from the pool, which may open one
/// and log in. Nothing ran yet: whatever failed, the database is
/// unavailable, not the statement wrong.
pub(crate) fn connect_error(error: sqlx::Error) -> ConnectorError {
    match error {
        sqlx::Error::PoolTimedOut => ConnectorError::PoolExhausted,
        sqlx::Error::Database(database) => ConnectorError::Refused(database.message().to_owned()),
        other => ConnectorError::Connect(other.to_string()),
    }
}
pub(crate) fn error(error: sqlx::Error) -> ConnectorError {
    match error {
        sqlx::Error::PoolTimedOut => ConnectorError::PoolExhausted,
        sqlx::Error::Database(ref db) => {
            if let Some(pg) = db.try_downcast_ref::<sqlx::postgres::PgDatabaseError>() {
                return database_code(pg.code(), pg.message());
            }
            if let Some(mysql) = db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>() {
                return database_code(&mysql.number().to_string(), mysql.message());
            }
            ConnectorError::Database(DatabaseError {
                code: db.code().map(|code| code.into_owned()),
                message: db.message().to_owned(),
                while_preparing: false,
                kind: "database",
            })
        }
        sqlx::Error::Io(_) | sqlx::Error::Tls(_) | sqlx::Error::PoolClosed => {
            ConnectorError::Connect(error.to_string())
        }
        _ => ConnectorError::Database(DatabaseError {
            kind: kind(&error),
            ..error.to_string().into()
        }),
    }
}
/// The driver's kind of error, without its text.
fn kind(error: &sqlx::Error) -> &'static str {
    match error {
        sqlx::Error::Configuration(_) => "configuration",
        sqlx::Error::Database(_) => "database",
        sqlx::Error::Io(_) => "io",
        sqlx::Error::Tls(_) => "tls",
        sqlx::Error::Protocol(_) => "protocol",
        sqlx::Error::RowNotFound => "row_not_found",
        sqlx::Error::TypeNotFound { .. } => "type_not_found",
        sqlx::Error::ColumnIndexOutOfBounds { .. } => "column_index_out_of_bounds",
        sqlx::Error::ColumnNotFound(_) => "column_not_found",
        sqlx::Error::ColumnDecode { .. } => "column_decode",
        sqlx::Error::Encode(_) => "encode",
        sqlx::Error::Decode(_) => "decode",
        sqlx::Error::AnyDriverError(_) => "driver",
        sqlx::Error::PoolTimedOut => "pool_timed_out",
        sqlx::Error::PoolClosed => "pool_closed",
        sqlx::Error::WorkerCrashed => "worker_crashed",
        sqlx::Error::InvalidSavePointStatement => "invalid_savepoint",
        sqlx::Error::BeginFailed => "begin_failed",
        _ => "other",
    }
}
/// An error from preparing a statement: parsing it and resolving its names,
/// which by itself reads no row and runs nothing (code that a database
/// administrator attached to a type can still run when a literal is
/// coerced). Only the explicit prepare before a statement runs maps its
/// errors with this.
pub(crate) fn prepare_error(error: sqlx::Error) -> ConnectorError {
    match self::error(error) {
        ConnectorError::Database(database) => ConnectorError::Database(DatabaseError {
            while_preparing: true,
            ..database
        }),
        other => other,
    }
}
fn database_code(code: &str, message: &str) -> ConnectorError {
    let coded = |message: String| {
        ConnectorError::Database(DatabaseError {
            code: Some(code.to_owned()),
            message,
            while_preparing: false,
            kind: "database",
        })
    };
    match code {
        "57014" | "3024" | "1969" => ConnectorError::Timeout,
        "1317" => ConnectorError::Cancelled,
        "1205" => coded(format!("lock wait timeout: {message}")),
        _ => coded(message.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn database_errors_have_stable_categories() {
        for code in ["57014", "3024", "1969"] {
            assert!(matches!(
                database_code(code, "timeout"),
                ConnectorError::Timeout
            ));
        }
        assert!(matches!(
            database_code("1317", "interrupted"),
            ConnectorError::Cancelled
        ));
        assert!(
            matches!(database_code("1205", "wait"), ConnectorError::Database(error) if error.message.contains("lock wait timeout"))
        );
        // The code travels with the message: what may be shown depends on it.
        assert!(matches!(
            database_code("42703", r#"column "x" does not exist"#),
            ConnectorError::Database(DatabaseError { code: Some(code), message, while_preparing: false, kind: "database" })
                if code == "42703" && message == r#"column "x" does not exist"#
        ));
        // Only the explicit prepare step marks an error as raised while preparing.
        assert!(matches!(
            prepare_error(sqlx::Error::ColumnNotFound("x".into())),
            ConnectorError::Database(DatabaseError {
                code: None,
                while_preparing: true,
                ..
            })
        ));
        assert!(matches!(
            prepare_error(sqlx::Error::PoolTimedOut),
            ConnectorError::PoolExhausted
        ));
        assert!(matches!(
            error(sqlx::Error::ColumnNotFound("x".into())),
            ConnectorError::Database(DatabaseError {
                code: None,
                kind: "column_not_found",
                ..
            })
        ));
        assert!(matches!(
            error(sqlx::Error::PoolTimedOut),
            ConnectorError::PoolExhausted
        ));
    }
    #[tokio::test]
    async fn pre_cancel_and_hard_timeout_win() {
        let token = CancellationToken::new();
        token.cancel();
        assert!(matches!(
            race(async { Ok(1) }, &token, Duration::from_secs(1)).await,
            Err(ConnectorError::Cancelled)
        ));
        assert!(matches!(
            race(
                std::future::pending::<Result<(), ConnectorError>>(),
                &CancellationToken::new(),
                Duration::from_millis(1)
            )
            .await,
            Err(ConnectorError::Timeout)
        ));
    }
    #[tokio::test]
    async fn interruption_only_becomes_unknown_during_commit() {
        for cancel in [false, true] {
            let token = CancellationToken::new();
            let commit = CommitState::default();
            let pending = commit.send(async {
                if cancel {
                    token.cancel();
                }
                std::future::pending::<Result<(), sqlx::Error>>().await
            });
            let result = race(pending, &token, Duration::from_millis(10)).await;
            assert!(matches!(
                classify(result, Some(&commit)),
                Err(ConnectorError::OutcomeUnknown)
            ));
        }
        let commit = CommitState::default();
        assert!(matches!(
            commit.interrupted(ConnectorError::Timeout),
            ConnectorError::Timeout
        ));
        let pending = commit.send(std::future::pending::<Result<(), sqlx::Error>>());
        assert!(tokio::time::timeout(Duration::from_millis(5), pending)
            .await
            .is_err());
        assert!(matches!(
            commit.interrupted(ConnectorError::Timeout),
            ConnectorError::OutcomeUnknown
        ));
    }

    #[tokio::test]
    async fn lost_commit_reply_is_unknown_but_acknowledgement_is_final() {
        for failure in [
            sqlx::Error::Io(std::io::ErrorKind::UnexpectedEof.into()),
            sqlx::Error::Protocol("truncated reply".into()),
        ] {
            let commit = CommitState::default();
            assert!(matches!(
                commit.send(async { Err::<(), _>(failure) }).await,
                Err(ConnectorError::OutcomeUnknown)
            ));
        }
        let token = CancellationToken::new();
        let commit = CommitState::default();
        let ack = commit.send(async {
            token.cancel();
            Ok(())
        });
        let result = race(ack, &token, Duration::from_secs(1)).await;
        assert!(classify(result, Some(&commit)).is_ok());
    }

    #[tokio::test]
    async fn stalled_or_failed_resets_never_return_connections() {
        let stalled = deadline(std::future::pending(), Duration::from_millis(1)).await;
        assert!(
            matches!(stalled, Err(sqlx::Error::Io(error)) if error.kind() == std::io::ErrorKind::TimedOut)
        );
        assert!(matches!(
            bounded_reset(async { Err(sqlx::Error::PoolClosed) }).await,
            Err(sqlx::Error::PoolClosed)
        ));
        assert!(matches!(
            bounded_reset(async { Ok(false) }).await,
            Ok(false)
        ));
        assert!(matches!(bounded_reset(async { Ok(true) }).await, Ok(true)));
    }
}
