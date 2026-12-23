//! Stable JSON errors; infrastructure details remain in structured logs.
use axum_core::response::{IntoResponse, Response};
use http::{header::CONTENT_TYPE, StatusCode};
use serde_json::{json, Value};

/// An error that is safe to send to an API caller.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{code}: {message}")]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub details: Value,
    pub kind: ErrorKind,
    /// For a database error, the SQLSTATE (PostgreSQL) or error number
    /// (MySQL) it came with, and whether it was raised while the statement
    /// was prepared. It decides whether the message may be shown (see
    /// `crate::diagnostics`) and is never sent to a caller.
    pub database_code: Option<DatabaseCode>,
}
/// A database error code: a PostgreSQL SQLSTATE or a MySQL error number,
/// one to five characters of `0-9` and `A-Z`, and whether the database
/// raised it while preparing the statement. It is packed into four bytes
/// so that every `Result<_, ApiError>` stays small.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DatabaseCode(std::num::NonZeroU32);
impl DatabaseCode {
    const DIGITS: &'static [u8; 36] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    /// The bit that marks an error raised while preparing. A packed code is
    /// below 37^5, far under it.
    const PREPARING: u32 = 1 << 31;
    /// `None` for any other text: such an error is treated as having no code.
    pub fn new(code: &str, while_preparing: bool) -> Option<Self> {
        if code.len() > 5 {
            return None;
        }
        // Base 37, each character as 1..=36, so no code packs to zero.
        let mut packed = 0u32;
        for byte in code.bytes() {
            let digit = Self::DIGITS.iter().position(|d| *d == byte)?;
            packed = packed * 37 + u32::try_from(digit).ok()? + 1;
        }
        if while_preparing {
            packed |= Self::PREPARING;
        }
        std::num::NonZeroU32::new(packed)
            .filter(|_| !code.is_empty())
            .map(Self)
    }
    /// Whether the database raised it while preparing the statement, which
    /// by itself reads no table row (see `crate::diagnostics`).
    pub fn while_preparing(self) -> bool {
        self.0.get() & Self::PREPARING != 0
    }
    /// The code as the database gave it.
    pub fn text(self) -> String {
        let mut packed = self.0.get() & !Self::PREPARING;
        let mut text = Vec::with_capacity(5);
        while packed > 0 {
            let digit = usize::try_from(packed % 37).unwrap_or_default();
            text.push(
                Self::DIGITS
                    .get(digit.wrapping_sub(1))
                    .copied()
                    .unwrap_or(b'?'),
            );
            packed /= 37;
        }
        text.reverse();
        String::from_utf8(text).unwrap_or_default()
    }
}
/// Typed origin used for cancellation and masked-diagnostic handling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    Other,
    Database,
    Cancelled,
}
impl ApiError {
    /// Construct a public error.
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: Value::Null,
            kind: ErrorKind::Other,
            database_code: None,
        }
    }
    /// Attach contract-specific structured details.
    pub fn details(mut self, details: impl serde::Serialize) -> Self {
        self.details = serde_json::to_value(details).unwrap_or(Value::Null);
        self
    }
    /// Invalid input.
    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "validation", message)
    }
    /// Missing session or credentials.
    pub fn unauthenticated() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Authentication required or invalid credentials",
        )
    }
    /// Insufficient access.
    pub fn forbidden() -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", "Access denied")
    }
    /// Resource does not exist.
    pub fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", "Resource not found")
    }
    /// State transition is not permitted.
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, "conflict", message)
    }
    /// Stored target credentials can't be decrypted with the current master key.
    pub fn credentials_unreadable(cluster: uuid::Uuid) -> Self {
        tracing::error!(
            cluster_id = %cluster,
            "stored credentials cannot be decrypted; VISP_GATE_MASTER_KEY differs from the key they were encrypted with"
        );
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "credentials_unreadable",
            "Stored credentials for this cluster can't be decrypted. Restore the previous \
             VISP_GATE_MASTER_KEY, or re-enter the cluster password in its settings.",
        )
    }
    /// Internal failure with a generic message.
    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "Internal server error",
        )
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body =
            json!({"error":{"code":self.code,"message":self.message,"details":self.details}});
        (
            self.status,
            [(CONTENT_TYPE, "application/json")],
            body.to_string(),
        )
            .into_response()
    }
}
impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        tracing::error!(error = %error, "metadata operation failed");
        if matches!(error, sqlx::Error::RowNotFound) {
            return Self::not_found();
        }
        if let sqlx::Error::Database(ref db) = error {
            if db.is_unique_violation() {
                return Self::conflict("Resource already exists");
            }
            if db.is_foreign_key_violation() {
                return Self::conflict("Resource is referenced or scope does not exist");
            }
        }
        Self::internal()
    }
}
impl From<vda_connectors::ConnectorError> for ApiError {
    fn from(error: vda_connectors::ConnectorError) -> Self {
        // Connection failures stay generic. Database statement diagnostics are
        // part of the v1 query error contract and are visible to the query owner.
        match &error {
            // A database's message can quote a stored value, masked or not,
            // and this conversion cannot know whether the query touched
            // masked data. Only its code and kind are logged, never the message.
            vda_connectors::ConnectorError::Database(database) => tracing::warn!(
                code = database.code.as_deref().unwrap_or("none"),
                kind = database.kind,
                "target statement failed; the database's message is not logged"
            ),
            other => tracing::warn!(error = %other, "target operation failed"),
        }
        if matches!(error, vda_connectors::ConnectorError::OutcomeUnknown) {
            return Self::new(StatusCode::BAD_GATEWAY, "outcome_unknown",
                "The database did not confirm COMMIT. The write may have taken effect. Check the target before retrying.");
        }
        // The gateway refused an approved write before it ran: the policy's
        // row limit is now below the approved count. Nothing reached the
        // database, so this is not an upstream failure.
        if let vda_connectors::ConnectorError::ApprovedAboveLimit { approved, limit } = &error {
            return Self::new(
                StatusCode::CONFLICT,
                "approved_above_limit",
                format!(
                    "The write was not run: it was approved for {approved} rows, and the affected row limit is now {limit}"
                ),
            );
        }
        if let vda_connectors::ConnectorError::EffectChanged(reason) = &error {
            return Self::new(
                StatusCode::CONFLICT,
                "effect_changed",
                format!("The data changed after the approval, so the write was not run: {reason}"),
            );
        }
        let kind = match &error {
            vda_connectors::ConnectorError::Cancelled => ErrorKind::Cancelled,
            vda_connectors::ConnectorError::Database(_) => ErrorKind::Database,
            _ => ErrorKind::Other,
        };
        let mut database_code = None;
        // `details.reason` says which of these it is, so that a client never
        // has to read the message (see `reason` in API.md).
        let (message, reason): (String, &str) = match error {
            vda_connectors::ConnectorError::Database(database) => {
                database_code = database
                    .code
                    .as_deref()
                    .and_then(|code| DatabaseCode::new(code, database.while_preparing));
                // A wait for a lock that ended at the policy's lock timeout:
                // PostgreSQL's lock_not_available, MySQL's lock wait timeout.
                let reason = match database.code.as_deref() {
                    Some("55P03" | "1205") => "lock_timeout",
                    _ => "database",
                };
                (database.message, reason)
            }
            vda_connectors::ConnectorError::Cancelled => ("Query cancelled".into(), "cancelled"),
            vda_connectors::ConnectorError::Timeout => ("Query timed out".into(), "timeout"),
            // The database refused the login: its message is about the
            // connection, never about a row, and is shown as it is.
            vda_connectors::ConnectorError::Refused(message) => (message, "unavailable"),
            vda_connectors::ConnectorError::TooManyAffectedRows { .. } => (
                "Affected row limit exceeded; transaction rolled back".into(),
                "affected_row_limit",
            ),
            _ => ("Target database unavailable".into(), "unavailable"),
        };
        let mut public = Self::new(StatusCode::BAD_GATEWAY, "upstream", message)
            .details(json!({ "reason": reason }));
        public.kind = kind;
        public.database_code = database_code;
        public
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use std::sync::{Arc, Mutex};

    /// What is logged while the test's own subscriber is in place.
    #[derive(Clone, Default)]
    struct Logs(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Logs {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logs {
        type Writer = Logs;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }
    fn logged(run: impl FnOnce()) -> String {
        let logs = Logs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(logs.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            tracing::callsite::rebuild_interest_cache();
            run();
        });
        let text = String::from_utf8_lossy(&logs.0.lock().unwrap()).into_owned();
        text
    }

    #[test]
    fn a_database_message_is_never_logged_only_its_code() {
        let message = r#"invalid input syntax for type integer: "alice@secret.example""#;
        let text = logged(|| {
            let error = ApiError::from(vda_connectors::ConnectorError::Database(
                vda_connectors::DatabaseError {
                    code: Some("22P02".into()),
                    message: message.into(),
                    while_preparing: false,
                    kind: "database",
                },
            ));
            // The answer still has it, for the masking check to decide.
            assert_eq!(error.message, message);
        });
        assert!(text.contains("22P02"), "{text}");
        assert!(!text.contains("alice"), "{text}");
        // An error without a code is logged by its kind, still without text.
        let text = logged(|| {
            let _ = ApiError::from(vda_connectors::ConnectorError::Database(
                vda_connectors::DatabaseError {
                    code: None,
                    message: "error occurred while decoding column 0: alice".into(),
                    while_preparing: false,
                    kind: "column_decode",
                },
            ));
        });
        assert!(text.contains("column_decode"), "{text}");
        assert!(!text.contains("alice"), "{text}");
        // A connection failure says nothing about rows and is still logged.
        let text = logged(|| {
            let _ = ApiError::from(vda_connectors::ConnectorError::Connect(
                "connection refused".into(),
            ));
        });
        assert!(text.contains("connection refused"), "{text}");
    }
}
