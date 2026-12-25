//! Metadata models and runtime-checked PostgreSQL repositories.
pub mod cursor;
use crate::error::ApiError;
use serde::Deserialize;
use uuid::Uuid;
pub use vda_core::records::{cluster, policy, ClusterRecord};

/// Open the metadata pool with UTC JSON timestamps and bounded acquisition.
pub async fn connect(url: &str, max_connections: u32) -> Result<sqlx::PgPool, sqlx::Error> {
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(std::time::Duration::from_secs(5))
        .after_connect(|connection, _| {
            Box::pin(async move {
                sqlx::query("SET TIME ZONE 'UTC'")
                    .execute(connection)
                    .await?;
                Ok(())
            })
        })
        .connect(url)
        .await
}
/// Apply embedded, versioned schema migrations.
pub async fn migrate(pool: &sqlx::PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    sqlx::migrate!("./migrations").run(pool).await
}
/// The migration that failed, if known, and what an operator should know
/// about it. A migration that gave up waiting for a lock (`lock_timeout`,
/// SQLSTATE 55P03) met a long transaction on a table that it locks: 0015
/// waits for any transaction that has used `query_history`, and, for its
/// foreign key, for one that writes to `users` (not for a reader); 0017 builds an
/// index, which waits only for transactions that write `query_history` (a
/// backup that only reads does not stop it). A failed migration is rolled
/// back whole, so nothing of it was changed, and the next start runs it
/// again.
pub fn migration_failure(error: &sqlx::migrate::MigrateError) -> (Option<i64>, String) {
    use sqlx::migrate::MigrateError;
    let lock_timeout = |source: &sqlx::Error| {
        source
            .as_database_error()
            .and_then(|database| database.code())
            .is_some_and(|code| code == "55P03")
    };
    match error {
        MigrateError::ExecuteMigration(source, version) if lock_timeout(source) => {
            let (holder, note) = match version {
                15 => (
                    "a long transaction that uses query_history, or writes to users, holds a lock it needs (a backup, a report, a long write)",
                    "\"Upgrading to history kinds\" in docs/DEPLOYMENT.md",
                ),
                17 => (
                    "a long transaction that writes to query_history holds it (a backup that only reads does not)",
                    "\"Upgrading to history kinds\" in docs/DEPLOYMENT.md",
                ),
                _ => (
                    "a long transaction holds a table that it changes",
                    "docs/DEPLOYMENT.md",
                ),
            };
            (
                Some(*version),
                format!(
                    "migration {version} gave up waiting for a lock: {holder}. Nothing of \
                     migration {version} was changed, and the next start runs it again. See \
                     {note}."
                ),
            )
        }
        MigrateError::ExecuteMigration(_, version) => (
            Some(*version),
            format!(
                "migration {version} failed. Nothing of it was changed, and the next start \
                 runs it again."
            ),
        ),
        _ => (None, "the metadata migrations could not run".into()),
    }
}
/// Retrieve a public user representation.
pub async fn user(pool: &sqlx::PgPool, id: Uuid) -> Result<crate::auth::User, ApiError> {
    Ok(sqlx::query_as(
        "SELECT id,email,name,org_role,disabled,created_at,last_login_at FROM users WHERE id=$1",
    )
    .bind(id)
    .fetch_one(pool)
    .await?)
}
/// Parse a UUID supplied by the caller.
pub fn id(value: &str) -> Result<Uuid, ApiError> {
    value
        .parse()
        .map_err(|_| ApiError::validation("Invalid UUID"))
}
/// Bounded keyset page parameters.
#[derive(Debug, Deserialize, Default)]
pub struct Page {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    pub cluster_id: Option<Uuid>,
    pub user_id: Option<Uuid>,
    pub status: Option<String>,
    pub action: Option<String>,
    pub actor_id: Option<Uuid>,
    /// History only: the kinds to list, separated by commas.
    pub kind: Option<String>,
    pub from: Option<chrono::NaiveDate>,
    pub to: Option<chrono::NaiveDate>,
    pub window: Option<String>,
}
impl Page {
    /// Validated page size.
    pub fn limit(&self) -> Result<i64, ApiError> {
        if self
            .from
            .zip(self.to)
            .is_some_and(|(start, end)| start > end)
        {
            return Err(ApiError::validation("Invalid date range"));
        }
        let limit = self.limit.unwrap_or(50);
        if !(1..=200).contains(&limit) {
            return Err(ApiError::validation("Limit must be 1..=200"));
        }
        Ok(limit)
    }
    /// Validated page size and optional cursor.
    pub fn bounds(&self) -> Result<(i64, Option<cursor::Cursor>), ApiError> {
        let limit = self.limit()?;
        Ok((
            limit,
            self.cursor
                .as_deref()
                .map(cursor::Cursor::decode)
                .transpose()?,
        ))
    }
}
/// Build a contract page after fetching limit + 1 rows.
pub fn page(mut rows: Vec<serde_json::Value>, limit: i64) -> Result<serde_json::Value, ApiError> {
    let more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let next = if more {
        rows.last()
            .map(|row| -> Result<String, ApiError> {
                let created_at = serde_json::from_value(row["created_at"].clone())
                    .map_err(|_| ApiError::internal())?;
                let id =
                    serde_json::from_value(row["id"].clone()).map_err(|_| ApiError::internal())?;
                Ok(cursor::Cursor { created_at, id }.encode())
            })
            .transpose()?
    } else {
        None
    };
    Ok(serde_json::json!({"items":rows,"next_cursor":next}))
}

#[cfg(test)]
mod migration_failure_tests {
    use super::migration_failure;
    use sqlx::migrate::MigrateError;

    /// A database error with only a SQLSTATE, as PostgreSQL gives it.
    #[derive(Debug)]
    struct Coded(&'static str);
    impl std::fmt::Display for Coded {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "error {}", self.0)
        }
    }
    impl std::error::Error for Coded {}
    impl sqlx::error::DatabaseError for Coded {
        fn message(&self) -> &str {
            "error"
        }
        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(self.0.into())
        }
        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }
        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }
    fn failed(code: &'static str, version: i64) -> MigrateError {
        MigrateError::ExecuteMigration(sqlx::Error::Database(Box::new(Coded(code))), version)
    }

    #[test]
    fn a_lock_timeout_names_the_tables_that_the_migration_waits_for() {
        let (migration, hint) = migration_failure(&failed("55P03", 15));
        assert_eq!(migration, Some(15));
        assert!(
            hint.contains("uses query_history, or writes to users"),
            "{hint}"
        );
        assert!(
            hint.contains("Nothing of migration 15 was changed"),
            "{hint}"
        );
        assert!(hint.contains("Upgrading to history kinds"), "{hint}");
        let (_, hint) = migration_failure(&failed("55P03", 17));
        assert!(hint.contains("writes to query_history"), "{hint}");
        assert!(!hint.contains("users"), "{hint}");
        let (_, hint) = migration_failure(&failed("55P03", 9));
        assert!(hint.contains("a table that it changes"), "{hint}");
    }

    #[test]
    fn any_other_failure_gets_no_lock_hint() {
        for error in [
            failed("42501", 14),
            MigrateError::ExecuteMigration(sqlx::Error::Protocol("closed".into()), 14),
        ] {
            let (migration, hint) = migration_failure(&error);
            assert_eq!(migration, Some(14), "{error}");
            assert!(!hint.contains("lock"), "{hint}");
            assert!(hint.contains("Nothing of it was changed"), "{hint}");
        }
        // A migration that was changed after it was applied: not a lock.
        let (migration, hint) = migration_failure(&MigrateError::VersionMismatch(14));
        assert_eq!(migration, None);
        assert!(!hint.contains("lock"), "{hint}");
    }
}
