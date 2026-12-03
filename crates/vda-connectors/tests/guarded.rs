//! Opt-in tests against disposable database instances.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
use serde_json::{json, Value};
use sqlx::{mysql::MySqlPoolOptions, postgres::PgPoolOptions, Connection};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use vda_connectors::{ConnectorError, Engine, ExecLimits, TargetPool};

async fn pool(engine: Engine) -> Option<TargetPool> {
    let variable = match engine {
        Engine::Postgres => "VISP_GATE_TEST_PG_URL",
        Engine::Mysql => "VISP_GATE_TEST_MYSQL_URL",
    };
    let Ok(url) = std::env::var(variable) else {
        eprintln!("Skipping {engine:?}: {variable} is unset");
        return None;
    };
    // A single slot catches cancellation that mistakenly tries to use the busy pool.
    Some(match engine {
        Engine::Postgres => TargetPool::Postgres(
            PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(5))
                .after_connect(|connection, _| {
                    Box::pin(async move {
                        sqlx::query("SET default_transaction_read_only = on")
                            .execute(&mut *connection)
                            .await?;
                        sqlx::query("SET TIME ZONE 'UTC'")
                            .execute(connection)
                            .await?;
                        Ok(())
                    })
                })
                .connect(&url)
                .await
                .expect("connect to disposable Postgres"),
        ),
        Engine::Mysql => TargetPool::Mysql(
            MySqlPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(5))
                .connect(&url)
                .await
                .expect("connect to disposable MySQL"),
        ),
    })
}
fn limits() -> ExecLimits {
    ExecLimits {
        statement_timeout: Duration::from_secs(3),
        lock_timeout: Duration::from_millis(300),
        max_rows: 10,
        max_bytes: 1024 * 1024,
    }
}
async fn read(pool: &TargetPool, sql: &str) -> vda_connectors::QueryResult {
    pool.execute_read(sql, &limits(), CancellationToken::new())
        .await
        .unwrap()
}
async fn write(
    pool: &TargetPool,
    sql: &str,
    cap: u64,
) -> Result<vda_connectors::QueryResult, ConnectorError> {
    pool.execute_write(sql, &limits(), cap, CancellationToken::new())
        .await
}
fn table() -> String {
    format!("vda_test_{}", uuid::Uuid::new_v4().simple())
}
/// Limits for a test's own setup and teardown, not for the behaviour under
/// test: on a loaded machine creating or dropping a table, or opening the
/// new connection that a discarded one leaves room for, can take longer
/// than `limits()` allows, and MySQL can make a DROP wait until the server
/// has closed a discarded session that read the table.
fn setup_limits() -> ExecLimits {
    ExecLimits {
        statement_timeout: Duration::from_secs(60),
        lock_timeout: Duration::from_secs(30),
        ..limits()
    }
}
async fn setup(pool: &TargetPool, sql: &str, cap: u64) {
    pool.execute_write(sql, &setup_limits(), cap, CancellationToken::new())
        .await
        .unwrap();
}
async fn create(pool: &TargetPool, name: &str) {
    setup(
        pool,
        &format!("CREATE TABLE {name} (id BIGINT PRIMARY KEY, value VARCHAR(100) NULL)"),
        0,
    )
    .await;
}
async fn drop_table(pool: &TargetPool, name: &str) {
    setup(pool, &format!("DROP TABLE {name}"), 0).await;
}
/// The pool's health, once it has had the time to open a connection again:
/// after a cancellation the pool's one connection is closed and a new one is
/// opened, which a loaded machine can take more than one probe for. The
/// retries do not prove that the server stopped the query: SQLx gives the
/// slot back a few seconds after a close even when the query still runs.
/// Wherever the product stops the query on the server, a test proves that
/// with `Watcher::assert_stopped` before it calls this.
async fn healthy_again(pool: &TargetPool) -> vda_connectors::HealthReport {
    let mut report = pool.health().await;
    for _ in 0..2 {
        if report.ok {
            break;
        }
        report = pool.health().await;
    }
    report
}

/// A plain connection of its own, outside the pool under test, that watches
/// the server's list of running statements. The databases are shared with
/// other test runs, so a statement is found by a marker unique to this test.
enum Watcher {
    Postgres(sqlx::PgConnection),
    Mysql(sqlx::MySqlConnection),
}
impl Watcher {
    async fn connect(engine: Engine) -> Self {
        match engine {
            Engine::Postgres => Self::Postgres(
                sqlx::PgConnection::connect(&std::env::var("VISP_GATE_TEST_PG_URL").unwrap())
                    .await
                    .unwrap(),
            ),
            Engine::Mysql => Self::Mysql(
                sqlx::MySqlConnection::connect(&std::env::var("VISP_GATE_TEST_MYSQL_URL").unwrap())
                    .await
                    .unwrap(),
            ),
        }
    }
    /// How many statements other sessions are running whose text holds `marker`.
    async fn running(&mut self, marker: &str) -> i64 {
        let like = format!("%{marker}%");
        match self {
            Self::Postgres(connection) => sqlx::query_scalar(
                "SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND query LIKE '%pg_sleep%' AND query LIKE $1",
            )
            .bind(like)
            .fetch_one(connection)
            .await
            .unwrap(),
            Self::Mysql(connection) => sqlx::query_scalar(
                "SELECT COUNT(*) FROM information_schema.processlist WHERE id <> CONNECTION_ID() AND info LIKE '%SLEEP%' AND info LIKE ?",
            )
            .bind(like)
            .fetch_one(connection)
            .await
            .unwrap(),
        }
    }
    /// The server runs the statement marked `marker`: waits up to five
    /// seconds for it to start, so that a cancel or a drop hits a running
    /// statement and not one still being set up.
    async fn assert_running(&mut self, marker: &str) {
        let start = Instant::now();
        while self.running(marker).await == 0 {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "the statement marked {marker} never started"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    /// The server itself stopped the statement marked `marker`, within a
    /// bound far shorter than its sleep: a client that only drops its
    /// connection leaves the sleep running on the server.
    async fn assert_stopped(&mut self, marker: &str, what: &str) {
        let start = Instant::now();
        loop {
            let running = self.running(marker).await;
            if running == 0 {
                return;
            }
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "{what}: the server still runs {running} statement(s) marked {marker} after {:?}",
                start.elapsed()
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

async fn truncation(engine: Engine) {
    let Some(pool) = pool(engine).await else {
        return;
    };
    let sql = "SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3";
    let mut budget = limits();
    budget.max_rows = 2;
    let result = pool
        .execute_read(sql, &budget, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(result.row_count, 2);
    assert!(result.truncated);
    assert_eq!(result.columns.first().unwrap().name, "n");
    budget.max_rows = 3;
    assert!(
        !pool
            .execute_read(sql, &budget, CancellationToken::new())
            .await
            .unwrap()
            .truncated
    );
    budget.max_rows = 0;
    assert_eq!(
        pool.execute_read(sql, &budget, CancellationToken::new())
            .await
            .unwrap()
            .row_count,
        0
    );
    budget.max_rows = 10;
    budget.max_bytes = 2;
    let result = pool
        .execute_read(
            "SELECT 'long text' AS value",
            &budget,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(result.truncated);
    assert!(result.rows.is_empty());
    assert_eq!(
        read(&pool, "SELECT 42")
            .await
            .rows
            .first()
            .unwrap()
            .first()
            .unwrap(),
        &json!(42)
    );
    let empty = read(&pool, "SELECT 1 AS empty_column WHERE 1=0").await;
    assert_eq!(empty.columns.first().unwrap().name, "empty_column");
    assert_eq!(empty.row_count, 0);
    pool.close().await;
}
async fn rollback_and_read_only(engine: Engine) {
    let Some(pool) = pool(engine).await else {
        return;
    };
    let name = table();
    create(&pool, &name).await;
    let insert =
        format!("INSERT INTO {name} (id, value) VALUES (1, 'first'), (2, NULL), (3, 'third')");
    assert!(matches!(
        pool.execute_read(&insert, &limits(), CancellationToken::new())
            .await,
        Err(ConnectorError::Database(_))
    ));
    assert!(matches!(
        write(&pool, &insert, 2).await,
        Err(ConnectorError::TooManyAffectedRows {
            actual: 3,
            limit: 2
        })
    ));
    assert_eq!(
        read(&pool, &format!("SELECT COUNT(*) FROM {name}"))
            .await
            .rows
            .first()
            .unwrap()
            .first()
            .unwrap(),
        &json!(0)
    );
    let result = write(&pool, &insert, 3).await.unwrap();
    assert_eq!(result.affected_rows, Some(3));
    let schema = pool.schema().await.unwrap();
    let catalog = schema
        .schemas
        .iter()
        .flat_map(|s| &s.tables)
        .find(|t| t.name == name)
        .unwrap_or_else(|| panic!("table {name} absent: {schema:?}"));
    assert_eq!(catalog.columns.len(), 2);
    assert!(catalog.columns.first().unwrap().is_primary_key);
    assert!(!catalog.columns.first().unwrap().nullable);
    assert!(catalog.columns.last().unwrap().nullable);
    drop_table(&pool, &name).await;
    pool.close().await;
}
async fn cancellation(engine: Engine) {
    let Some(pool) = pool(engine).await else {
        return;
    };
    // A 20 second sleep, marked by an alias unique to this run so the
    // watcher finds this test's statement and no other.
    let slow = |marker: &str| match engine {
        Engine::Postgres => format!("SELECT pg_sleep(20) AS {marker}"),
        Engine::Mysql => format!("SELECT SLEEP(20) AS {marker}"),
    };
    let mut watcher = Watcher::connect(engine).await;
    let cancelled = format!("vda_cancelled_{}", uuid::Uuid::new_v4().simple());
    let cancelled_sql = slow(&cancelled);
    let dropped = format!("vda_dropped_{}", uuid::Uuid::new_v4().simple());
    let dropped_sql = slow(&dropped);
    let token = CancellationToken::new();
    let trigger = token.clone();
    let mut budget = limits();
    budget.statement_timeout = Duration::from_secs(30);
    let query = pool.execute_read(&cancelled_sql, &budget, token);
    let cancel = async {
        watcher.assert_running(&cancelled).await;
        trigger.cancel();
        Instant::now()
    };
    let (result, cancelled_at) = tokio::join!(query, cancel);
    assert!(matches!(result, Err(ConnectorError::Cancelled)));
    assert!(cancelled_at.elapsed() < Duration::from_secs(3));
    watcher
        .assert_stopped(&cancelled, "a cancelled query")
        .await;
    let health = healthy_again(&pool).await;
    assert!(health.ok, "{health:?}");
    let query_pool = pool.clone();
    let task = tokio::spawn(async move {
        query_pool
            .execute_read(&dropped_sql, &budget, CancellationToken::new())
            .await
    });
    watcher.assert_running(&dropped).await;
    task.abort();
    let _ = task.await;
    // Not proved on PostgreSQL only: there a dropped query's sleep still runs
    // on the server after the drop (its read path has no discard hook).
    if engine == Engine::Mysql {
        watcher.assert_stopped(&dropped, "a dropped query").await;
    }
    let health = healthy_again(&pool).await;
    assert!(
        health.ok,
        "dropping a future must release its connection: {health:?}"
    );
    pool.close().await;
}
async fn health_and_explain(engine: Engine) {
    let Some(pool) = pool(engine).await else {
        return;
    };
    let health = pool.health().await;
    assert!(health.ok, "{health:?}");
    assert!(health.latency_ms.is_some());
    assert!(health.server_version.is_some());
    assert!(health.max_connections.is_some());
    assert!(health.active_connections.is_some(), "{health:?}");
    assert!(health.is_replica.is_some(), "{health:?}");
    let name = table();
    create(&pool, &name).await;
    let cost = pool
        .explain_cost(&format!("SELECT * FROM {name}"), &limits())
        .await
        .unwrap();
    assert!(cost.is_some_and(|cost| cost >= 0.0));
    drop_table(&pool, &name).await;
    pool.close().await;
}
/// The phase of a refused statement: `Some((while_preparing, code))`.
fn phase(
    result: Result<vda_connectors::QueryResult, ConnectorError>,
) -> Option<(bool, Option<String>)> {
    match result {
        Err(ConnectorError::Database(error)) => Some((error.while_preparing, error.code)),
        _ => None,
    }
}
/// A statement that names something wrong is refused while it is prepared;
/// one that fails on a value read from a row is refused while it runs.
async fn phases(engine: Engine) {
    let Some(pool) = pool(engine).await else {
        return;
    };
    let name = table();
    create(&pool, &name).await;
    write(
        &pool,
        &format!("INSERT INTO {name} (id, value) VALUES (1, 'alice@secret.example')"),
        1,
    )
    .await
    .unwrap();
    let read = |sql: String| {
        let pool = &pool;
        async move {
            pool.execute_read(&sql, &limits(), CancellationToken::new())
                .await
        }
    };
    let postgres = engine == Engine::Postgres;
    let code = |pg: &str, my: &str| Some(if postgres { pg } else { my }.to_owned());
    assert_eq!(
        phase(read(format!("SELECT nosuch FROM {name}")).await),
        Some((true, code("42703", "1054")))
    );
    assert_eq!(
        phase(
            write(
                &pool,
                &format!("UPDATE {name} SET nosuch = 1 WHERE id = 1"),
                1
            )
            .await
        ),
        Some((true, code("42703", "1054")))
    );
    assert_eq!(
        phase(read(format!("SELECT id FROM {name}_none")).await),
        Some((true, code("42P01", "1146")))
    );
    // A duplicate key quotes the value; it is raised while running.
    assert_eq!(
        phase(
            write(
                &pool,
                &format!("INSERT INTO {name} (id, value) VALUES (1, 'x')"),
                1
            )
            .await
        ),
        Some((false, code("23505", "1062")))
    );
    if postgres {
        // A value cast to a catalog type comes back as a name, while running.
        assert_eq!(
            phase(
                read(format!(
                    "SELECT id FROM {name} WHERE value::regclass IS NULL"
                ))
                .await
            ),
            Some((false, code("3F000", "")))
        );
        assert_eq!(
            phase(
                read(format!(
                    "SELECT id FROM {name} WHERE substr(value, 1, 1)::regclass IS NULL"
                ))
                .await
            ),
            Some((false, code("42P01", "")))
        );
    } else {
        // A statement the prepared protocol does not take is refused while
        // preparing, with 1295, and never runs.
        assert_eq!(
            phase(write(&pool, &format!("LOCK TABLES {name} READ"), 0).await),
            Some((true, code("", "1295")))
        );
        assert_eq!(
            phase(
                write(
                    &pool,
                    &format!("UPDATE {name} SET id = value WHERE id = 1"),
                    1
                )
                .await
            ),
            Some((false, code("", "1366")))
        );
    }
    drop_table(&pool, &name).await;
    pool.close().await;
}
/// A read that stops early (at its row or byte budget) leaves the rest of
/// its response unread, and a later row can fail on a value. That pending
/// error must never come back as the next statement's error while preparing.
#[tokio::test]
async fn postgres_an_error_left_by_a_stopped_read_is_never_a_preparing_error() {
    let Some(pool) = pool(Engine::Postgres).await else {
        return;
    };
    let name = table();
    create(&pool, &name).await;
    write(
        &pool,
        &format!(
            "INSERT INTO {name} (id, value) SELECT n, 'qqsecret' || n FROM generate_series(1, 12) AS n"
        ),
        12,
    )
    .await
    .unwrap();
    let condition = "CASE WHEN id >= 6 THEN value::regclass IS NULL ELSE true END";
    let target = format!("SELECT * FROM {name} WHERE {condition} FOR UPDATE");
    let written = format!("UPDATE {name} SET value = value WHERE {condition}");
    for (cap, max_bytes) in [(100, 64), (2, 1024 * 1024)] {
        let mut budget = limits();
        budget.max_bytes = max_bytes;
        let result = pool
            .dry_run_write(
                vda_connectors::WriteSql {
                    write: &written,
                    target_rows: Some(&target),
                    target_keys: None,
                    bound_write: None,
                    table: Some(&name),
                },
                &budget,
                cap,
                CancellationToken::new(),
            )
            .await;
        match result {
            Err(ConnectorError::Database(error)) => {
                assert!(
                    !error.while_preparing,
                    "cap {cap}, {max_bytes} bytes: {error:?}"
                );
                assert!(error.message.contains("qqsecret"), "{error:?}");
            }
            other => panic!("cap {cap}, {max_bytes} bytes: {other:?}"),
        }
    }
    drop_table(&pool, &name).await;
    pool.close().await;
}
/// A MySQL read that stops at its budget leaves the rest of its response
/// unread. Its connection is never used again, so no statement (and no
/// prepare) can meet that leftover: the next read runs on a new connection.
#[tokio::test]
async fn mysql_a_truncated_read_discards_its_connection() {
    let Some(pool) = pool(Engine::Mysql).await else {
        return;
    };
    let name = table();
    create(&pool, &name).await;
    setup(
        &pool,
        &format!(
            "INSERT INTO {name} (id, value) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30) SELECT i, 'x' FROM n"
        ),
        30,
    )
    .await;
    let session = "SELECT CONNECTION_ID() AS session";
    let before = read(&pool, session).await.rows[0][0].clone();
    let truncated = read(
        &pool,
        &format!("SELECT CONNECTION_ID() AS session FROM {name}"),
    )
    .await;
    assert!(truncated.truncated);
    assert_eq!(truncated.rows[0][0], before, "the pool has one connection");
    let after = read(&pool, session).await.rows[0][0].clone();
    assert_ne!(
        after, before,
        "a truncated read's connection was used again"
    );
    // A read that is not truncated keeps its connection.
    assert_eq!(read(&pool, session).await.rows[0][0], after);
    drop_table(&pool, &name).await;
    pool.close().await;
}
#[tokio::test]
async fn postgres_errors_say_whether_they_were_raised_while_preparing() {
    phases(Engine::Postgres).await;
}
#[tokio::test]
async fn mysql_errors_say_whether_they_were_raised_while_preparing() {
    phases(Engine::Mysql).await;
}

#[tokio::test]
async fn postgres_truncation() {
    truncation(Engine::Postgres).await;
}
#[tokio::test]
async fn mysql_truncation() {
    truncation(Engine::Mysql).await;
}
#[tokio::test]
async fn postgres_rollback_read_only_schema() {
    rollback_and_read_only(Engine::Postgres).await;
}
#[tokio::test]
async fn mysql_rollback_read_only_schema() {
    rollback_and_read_only(Engine::Mysql).await;
}
#[tokio::test]
async fn postgres_cancellation() {
    cancellation(Engine::Postgres).await;
}
#[tokio::test]
async fn mysql_cancellation() {
    cancellation(Engine::Mysql).await;
}
#[tokio::test]
async fn postgres_health_and_explain() {
    health_and_explain(Engine::Postgres).await;
}
#[tokio::test]
async fn mysql_health_and_explain() {
    health_and_explain(Engine::Mysql).await;
}

#[tokio::test]
async fn postgres_statement_timeout() {
    let Some(pool) = pool(Engine::Postgres).await else {
        return;
    };
    let mut budget = limits();
    budget.statement_timeout = Duration::from_millis(100);
    assert!(matches!(
        pool.execute_read("SELECT pg_sleep(5)", &budget, CancellationToken::new())
            .await,
        Err(ConnectorError::Timeout)
    ));
    assert!(pool.health().await.ok);
    pool.close().await;
}
#[tokio::test]
async fn mysql_statement_timeout() {
    let Some(pool) = pool(Engine::Mysql).await else {
        return;
    };
    let mut budget = limits();
    budget.statement_timeout = Duration::from_millis(100);
    assert!(matches!(
        pool.execute_read(
            "SELECT 1 WHERE SLEEP(5) = 0",
            &budget,
            CancellationToken::new()
        )
        .await,
        Err(ConnectorError::Timeout)
    ));
    assert!(pool.health().await.ok);
    pool.close().await;
}
#[tokio::test]
async fn postgres_returning_counts_all_affected_rows_with_bounded_storage() {
    let Some(pool) = pool(Engine::Postgres).await else {
        return;
    };
    let name = table();
    create(&pool, &name).await;
    let sql = format!("INSERT INTO {name} (id) SELECT generate_series(1, 20) RETURNING id");
    let mut budget = limits();
    budget.max_rows = 2;
    let result = pool
        .execute_write(&sql, &budget, 20, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(result.affected_rows, Some(20));
    assert_eq!(result.row_count, 2);
    assert!(result.truncated);
    let sql = format!("UPDATE {name} SET value='changed' RETURNING id");
    assert!(matches!(
        pool.execute_write(&sql, &budget, 19, CancellationToken::new())
            .await,
        Err(ConnectorError::TooManyAffectedRows {
            actual: 20,
            limit: 19
        })
    ));
    assert_eq!(
        read(
            &pool,
            &format!("SELECT count(*) FROM {name} WHERE value IS NOT NULL")
        )
        .await
        .rows
        .first()
        .unwrap()
        .first()
        .unwrap(),
        &json!(0)
    );
    drop_table(&pool, &name).await;
    pool.close().await;
}
#[tokio::test]
async fn postgres_type_round_trip() {
    let Some(pool) = pool(Engine::Postgres).await else {
        return;
    };
    let result = read(&pool, r#"SELECT NULL::text, true, 12::int2, 42::int4, 9007199254740993::int8, 'NaN'::float8, 1.5::float4, 1234567890123456789012345678901234567890.1234::numeric, 'hello'::text, '550e8400-e29b-41d4-a716-446655440000'::uuid, '2024-01-02'::date, '03:04:05'::time, '2024-01-02 03:04:05'::timestamp, '2024-01-02 03:04:05+00'::timestamptz, '1 month 2 days 3 seconds'::interval, '{"a":1}'::jsonb, decode('616263','hex'), ARRAY[1,NULL,9007199254740993]::bigint[], ARRAY['hello',NULL]::text[], '192.168.1.0/24'::cidr, '192.168.1.1'::inet, '08:00:2b:01:02:03'::macaddr, ARRAY[1.2300,NULL]::numeric[], ARRAY[[1,2],[3,NULL]]::bigint[]"#).await;
    let values = result.rows.first().unwrap();
    for (index, expected) in [
        (0, Value::Null),
        (1, json!(true)),
        (2, json!(12)),
        (3, json!(42)),
        (4, json!("9007199254740993")),
        (5, json!("NaN")),
        (6, json!(1.5)),
        (7, json!("1234567890123456789012345678901234567890.1234")),
        (8, json!("hello")),
        (9, json!("550e8400-e29b-41d4-a716-446655440000")),
        (10, json!("2024-01-02")),
        (11, json!("03:04:05")),
        (12, json!("2024-01-02T03:04:05")),
        (13, json!("2024-01-02T03:04:05+00:00")),
        (14, json!("P1M2DT3.000000S")),
        (15, json!({"a":1})),
        (16, json!("base64:YWJj")),
        (17, json!([1, null, "9007199254740993"])),
        (18, json!(["hello", null])),
        (19, json!("192.168.1.0/24")),
        (20, json!("192.168.1.1")),
        (21, json!("08:00:2b:01:02:03")),
        (22, json!(["1.2300", null])),
        (23, json!([[1, 2], [3, null]])),
    ] {
        assert_eq!(values.get(index), Some(&expected), "column {index}");
    }
    pool.close().await;
}
#[tokio::test]
async fn mysql_type_round_trip() {
    let Some(pool) = pool(Engine::Mysql).await else {
        return;
    };
    let mariadb = pool
        .health()
        .await
        .server_version
        .is_some_and(|v| v.contains("MariaDB"));
    let result = read(&pool, r#"SELECT NULL, CAST(-42 AS SIGNED), CAST(18446744073709551615 AS UNSIGNED), CAST(1234567890123456789012345678901234567890.1234 AS DECIMAL(44,4)), 'hello', CAST('2024-01-02' AS DATE), CAST('03:04:05' AS TIME), CAST('2024-01-02 03:04:05' AS DATETIME), JSON_OBJECT('a',1), CAST('abc' AS BINARY)"#).await;
    let values = result.rows.first().unwrap();
    for (index, expected) in [
        (0, Value::Null),
        (1, json!(-42)),
        (2, json!("18446744073709551615")),
        (3, json!("1234567890123456789012345678901234567890.1234")),
        (4, json!("hello")),
        (5, json!("2024-01-02")),
        (6, json!("03:04:05")),
        (7, json!("2024-01-02T03:04:05")),
        (
            8,
            if mariadb {
                json!("{\"a\": 1}")
            } else {
                json!({"a":1})
            },
        ),
        (9, json!("base64:YWJj")),
    ] {
        assert_eq!(values.get(index), Some(&expected), "column {index}");
    }
    pool.close().await;
}

#[tokio::test]
async fn mysql_stored_types_and_guarded_literals() {
    let Some(pool) = pool(Engine::Mysql).await else {
        return;
    };
    let mariadb = pool
        .health()
        .await
        .server_version
        .is_some_and(|v| v.contains("MariaDB"));
    let name = table();
    write(&pool, &format!("CREATE TABLE {name} (flag TINYINT(1), bits BIT(9), amount DECIMAL(44,4), dt DATETIME(6), ts TIMESTAMP(6), negative TIME(6), duration TIME(6), yr YEAR, doc JSON, choice ENUM('a','b'), choices SET('a','b'), bytes BLOB, uuid BINARY(16), shape GEOMETRY, huge BIGINT UNSIGNED, emoji VARCHAR(40)) CHARACTER SET utf8mb4"), 0).await.unwrap();
    write(&pool, &format!(r#"INSERT INTO {name} VALUES (1,b'100000001',1234567890123456789012345678901234567890.1234,'2024-01-02 03:04:05.123456','2024-01-02 03:04:05.123456','-30:04:05.123400','48:00:00',2024,JSON_OBJECT('a',1),'b','a,b',X'616263',UNHEX('550e8400e29b41d4a716446655440000'),ST_GeomFromText('POINT(1 2)'),18446744073709551615,'hello 😀')"#), 1).await.unwrap();
    let result = read(&pool, &format!("SELECT * FROM {name}")).await;
    let values = result.rows.first().unwrap();
    for (index, expected) in [
        (0, json!(true)),
        (1, json!("base64:AQE=")),
        (2, json!("1234567890123456789012345678901234567890.1234")),
        (3, json!("2024-01-02T03:04:05.123456")),
        (4, json!("2024-01-02T03:04:05.123456+00:00")),
        (5, json!("-PT30H4M5.1234S")),
        (6, json!("PT48H0M0S")),
        (7, json!(2024)),
        (
            8,
            if mariadb {
                json!("base64:eyJhIjogMX0=")
            } else {
                json!({"a":1})
            },
        ),
        (9, json!("b")),
        (10, json!("a,b")),
        (11, json!("base64:YWJj")),
        (12, json!("base64:VQ6EAOKbQdSnFkRmVUQAAA==")),
        (13, json!("<unsupported type: GEOMETRY>")),
        (14, json!("18446744073709551615")),
        (15, json!("hello 😀")),
    ] {
        assert_eq!(
            values.get(index),
            Some(&expected),
            "column {index} ({:?})",
            result.columns.get(index)
        );
    }
    drop_table(&pool, &name).await;
    let policy = vda_guard::GuardPolicy {
        max_rows: 10,
        allow_writes: true,
        allow_ddl: true,
        require_approval_for_writes: false,
        blocked_tables: vec![],
    };
    for (sql, expected) in [
        ("SELECT 7 # comment\n", json!(7)),
        ("SELECT 7 -- comment\n", json!(7)),
        (r"SELECT 'it\'s safe'", json!("it's safe")),
        (r#"SELECT "it's safe""#, json!("it's safe")),
        ("SELECT 7 AS `a``b`", json!(7)),
        (r"SELECT '\\' AS slash", json!("\\")),
        (r"SELECT '\a\f'", json!("af")),
        (r"SELECT '\%'", json!("\\%")),
        ("SELECT '/*!50000 literal */'", json!("/*!50000 literal */")),
        ("SELECT 'hello 😀'", json!("hello 😀")),
    ] {
        let analysis = vda_guard::analyze(
            sql,
            vda_guard::Dialect::MySql,
            vda_guard::AccessLevel::Read,
            &policy,
        );
        assert_eq!(analysis.verdict, vda_guard::Verdict::Allow, "{analysis:?}");
        let rewritten = analysis.rewritten_sql.unwrap();
        assert_eq!(
            read(&pool, &rewritten).await.rows[0][0],
            expected,
            "{sql} -> {rewritten}"
        );
    }
    // The server really executes versioned comments; the guard must see them first.
    assert_eq!(
        read(&pool, "SELECT /*!50000 7 */").await.rows[0][0],
        json!(7)
    );
    assert_eq!(
        vda_guard::analyze(
            "SELECT /*!50000 7 */",
            vda_guard::Dialect::MySql,
            vda_guard::AccessLevel::Admin,
            &policy
        )
        .verdict,
        vda_guard::Verdict::Deny
    );
    // Connection setup must remove syntax-changing defaults even for externally supplied pools.
    if let TargetPool::Mysql(inner) = &pool {
        sqlx::raw_sql("SET SESSION sql_mode='NO_BACKSLASH_ESCAPES,ANSI_QUOTES'")
            .execute(inner)
            .await
            .unwrap();
    }
    assert_eq!(read(&pool, r"SELECT '\\'").await.rows[0][0], json!("\\"));
    pool.close().await;
}

#[tokio::test]
async fn mysql_factory_health_replica_and_cancellation_discard() {
    let Ok(url) = std::env::var("VISP_GATE_TEST_MYSQL_URL") else {
        return;
    };
    let Ok(password) = std::env::var("VISP_GATE_TEST_MYSQL_PASSWORD") else {
        eprintln!("Skipping factory credential test: VISP_GATE_TEST_MYSQL_PASSWORD is unset");
        return;
    };
    let options: sqlx::mysql::MySqlConnectOptions = url.parse().unwrap();
    let spec = vda_connectors::ConnectionSpec {
        engine: Engine::Mysql,
        host: options.get_host().into(),
        port: options.get_port(),
        database: options.get_database().unwrap().into(),
        username: options.get_username().into(),
        // Live local fixture only; the normal integration URL remains configurable.
        password: secrecy::SecretString::from(password),
        tls: vda_connectors::TlsMode::Disable,
        ca_cert_pem: None,
        application_name: "vda-live".into(),
    };
    let pool = TargetPool::new_lazy(
        &spec,
        vda_connectors::PoolOptions {
            max_connections: 1,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(pool.health().await.ok);
    let before = read(
        &pool,
        "SELECT CONNECTION_ID(), @@session.transaction_read_only, @@global.read_only",
    )
    .await;
    assert_eq!(before.rows[0][1], json!(1));
    assert_eq!(
        pool.health().await.is_replica,
        Some(before.rows[0][2].as_i64().unwrap() != 0)
    );
    // Cancellation must discard the connection, never return it with a pending result/transaction.
    let token = CancellationToken::new();
    let trigger = token.clone();
    let mut budget = limits();
    budget.statement_timeout = Duration::from_secs(20);
    let mut watcher = Watcher::connect(Engine::Mysql).await;
    let marker = format!("vda_factory_{}", uuid::Uuid::new_v4().simple());
    let slow = format!("SELECT SLEEP(10) AS {marker}");
    let query = pool.execute_read(&slow, &budget, token);
    let cancel = async {
        watcher.assert_running(&marker).await;
        trigger.cancel();
    };
    let (result, ()) = tokio::join!(query, cancel);
    assert!(matches!(result, Err(ConnectorError::Cancelled)));
    watcher.assert_stopped(&marker, "a cancelled query").await;
    let after = read(&pool, "SELECT CONNECTION_ID()").await;
    assert_ne!(before.rows[0][0], after.rows[0][0]);
    // KILL QUERY used a fresh connection: the single execution slot stayed occupied.
    pool.close().await;
}

#[tokio::test]
async fn mysql_server_execution_timeout_really_interrupts_work() {
    let Some(pool) = pool(Engine::Mysql).await else {
        return;
    };
    let mut budget = limits();
    budget.statement_timeout = Duration::from_millis(100);
    let start = Instant::now();
    let sql="WITH RECURSIVE n AS (SELECT 1 AS id UNION ALL SELECT id+1 FROM n WHERE id<100) SELECT SUM(a.id+b.id+c.id+d.id) FROM n a CROSS JOIN n b CROSS JOIN n c CROSS JOIN n d";
    assert!(matches!(
        pool.execute_read(sql, &budget, CancellationToken::new())
            .await,
        Err(ConnectorError::Timeout)
    ));
    // The client hard deadline is statement timeout + 2s. This proves server-side
    // max_execution_time fired (3024), rather than only the fallback client timer.
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "elapsed {:?}",
        start.elapsed()
    );
    assert!(pool.health().await.ok);
    pool.close().await;
}

/// Production factory pool (with its session hooks) for the URL in the engine's variable.
/// PostgreSQL may omit `VISP_GATE_TEST_PG_PASSWORD` for trust-auth fixtures.
fn factory(engine: Engine) -> Option<(String, TargetPool)> {
    let (variable, secret) = match engine {
        Engine::Postgres => ("VISP_GATE_TEST_PG_URL", "VISP_GATE_TEST_PG_PASSWORD"),
        Engine::Mysql => ("VISP_GATE_TEST_MYSQL_URL", "VISP_GATE_TEST_MYSQL_PASSWORD"),
    };
    let url = std::env::var(variable).ok()?;
    let password = match (engine, std::env::var(secret)) {
        (_, Ok(password)) => password,
        (Engine::Postgres, Err(_)) => String::new(),
        (Engine::Mysql, Err(_)) => {
            eprintln!("Skipping session reset test: {secret} is unset");
            return None;
        }
    };
    let (host, port, database, username) = match engine {
        Engine::Postgres => {
            let options: sqlx::postgres::PgConnectOptions = url.parse().unwrap();
            (
                options.get_host().to_owned(),
                options.get_port(),
                options.get_database().unwrap_or("postgres").to_owned(),
                options.get_username().to_owned(),
            )
        }
        Engine::Mysql => {
            let options: sqlx::mysql::MySqlConnectOptions = url.parse().unwrap();
            (
                options.get_host().to_owned(),
                options.get_port(),
                options.get_database().unwrap().to_owned(),
                options.get_username().to_owned(),
            )
        }
    };
    let spec = vda_connectors::ConnectionSpec {
        engine,
        host,
        port,
        database,
        username,
        password: secrecy::SecretString::from(password),
        tls: vda_connectors::TlsMode::Disable,
        ca_cert_pem: None,
        application_name: "vda-reset-test".into(),
    };
    // One slot: each request can only start after the previous release finished.
    let options = vda_connectors::PoolOptions {
        max_connections: 1,
        ..Default::default()
    };
    Some((url, TargetPool::new_lazy(&spec, options).unwrap()))
}
fn first(result: &vda_connectors::QueryResult) -> &[Value] {
    result.rows.first().unwrap()
}

#[tokio::test]
async fn postgres_session_state_never_survives_release() {
    use sqlx::Connection;
    let Some((url, pool)) = factory(Engine::Postgres) else {
        return;
    };
    let mut observer = sqlx::PgConnection::connect(&url).await.unwrap();
    let mut leaks = Vec::new();
    let initial = read(&pool, "SELECT current_setting('search_path')").await;
    let lock = read(
        &pool,
        "SELECT pg_try_advisory_lock_shared(424242), pg_backend_pid()",
    )
    .await;
    assert_eq!(first(&lock)[0], json!(true));
    let settings = read(
        &pool,
        "SELECT pg_backend_pid(), current_setting('default_transaction_read_only'), \
         current_setting('TimeZone'), current_setting('application_name')",
    )
    .await;
    if first(&settings)[0] != first(&lock)[1] {
        leaks.push("clean connection was not reused".to_owned());
    }
    assert_eq!(
        first(&settings)[1..],
        [json!("on"), json!("UTC"), json!("vda-reset-test")]
    );
    let held: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 424242",
    )
    .fetch_one(&mut observer)
    .await
    .unwrap();
    if held != 0 {
        leaks.push(format!(
            "advisory lock still held after the request: {held}"
        ));
    }
    // Committed writes may change session state that ROLLBACK cannot undo.
    write(
        &pool,
        "SELECT set_config('search_path', 'pg_catalog', false)",
        10,
    )
    .await
    .unwrap();
    write(
        &pool,
        "CREATE TEMPORARY TABLE vda_reset_probe AS SELECT 1 AS a",
        10,
    )
    .await
    .unwrap();
    write(&pool, "LISTEN vda_reset_probe", 10).await.unwrap();
    let after = read(
        &pool,
        "SELECT current_setting('search_path'), to_regclass('pg_temp.vda_reset_probe') IS NULL, \
         (SELECT count(*) FROM pg_listening_channels()), \
         current_setting('default_transaction_read_only'), pg_backend_pid()",
    )
    .await;
    if first(&after)[0] != first(&initial)[0] {
        leaks.push(format!("search_path survived: {}", first(&after)[0]));
    }
    if first(&after)[1] != json!(true) {
        leaks.push("temporary table survived".to_owned());
    }
    if first(&after)[2] != json!(0) {
        leaks.push("LISTEN survived".to_owned());
    }
    assert_eq!(first(&after)[3], json!("on"));
    if first(&after)[4] != first(&lock)[1] {
        leaks.push("connection was not reused after a write".to_owned());
    }
    pool.close().await;
    observer.close().await.unwrap();
    assert!(leaks.is_empty(), "session state leaked: {leaks:#?}");
}

#[tokio::test]
async fn mysql_session_state_never_survives_release() {
    use sqlx::{Connection, Executor};
    let Some((url, pool)) = factory(Engine::Mysql) else {
        return;
    };
    let mut admin = sqlx::MySqlConnection::connect(&url).await.unwrap();
    // MySQL role names are limited to 32 characters.
    let mut suffix = uuid::Uuid::new_v4().simple().to_string();
    suffix.truncate(16);
    let (role, function, lock) = (
        format!("vda_role_{suffix}"),
        format!("vda_fn_{suffix}"),
        format!("vda_lock_{suffix}"),
    );
    admin
        .execute(format!("CREATE ROLE {role}").as_str())
        .await
        .unwrap();
    admin
        .execute(format!("GRANT {role} TO CURRENT_USER()").as_str())
        .await
        .unwrap();
    // An invoker-rights function can change role, session and user variables.
    admin
        .execute(
            format!(
                "CREATE FUNCTION {function}() RETURNS INT DETERMINISTIC NO SQL SQL SECURITY INVOKER \
                 BEGIN SET ROLE {role}; SET SESSION sql_select_limit = 1; SET @vda_inner = 7; RETURN 1; END"
            )
            .as_str(),
        )
        .await
        .unwrap();
    let mut leaks = Vec::new();
    let id = |result: &vda_connectors::QueryResult| first(result).last().unwrap().clone();

    let locked = read(
        &pool,
        &format!("SELECT GET_LOCK('{lock}', 0), CONNECTION_ID()"),
    )
    .await;
    assert_eq!(first(&locked)[0], json!(1));
    let reused = read(&pool, "SELECT CONNECTION_ID()").await;
    if id(&reused) != id(&locked) {
        leaks.push("clean connection was not reused".to_owned());
    }
    let holder: Option<i64> = sqlx::query_scalar("SELECT CAST(IS_USED_LOCK(?) AS SIGNED)")
        .bind(&lock)
        .fetch_one(&mut admin)
        .await
        .unwrap();
    if holder.is_some() {
        leaks.push(format!("GET_LOCK still held by connection {holder:?}"));
    }

    let dirty = read(&pool, &format!("SELECT {function}(), CONNECTION_ID()")).await;
    let limited = read(
        &pool,
        "SELECT n, CONNECTION_ID() FROM (SELECT 1 AS n UNION ALL SELECT 2) t",
    )
    .await;
    if limited.row_count != 2 {
        leaks.push("sql_select_limit survived".to_owned());
    }
    let role_now = read(&pool, "SELECT IFNULL(CURRENT_ROLE(), 'NONE')").await;
    if first(&role_now)[0] != json!("NONE") {
        leaks.push(format!("role survived: {}", first(&role_now)[0]));
    }
    let inner = read(&pool, "SELECT @vda_inner").await;
    if first(&inner)[0] != Value::Null {
        leaks.push("user variable set inside a function survived".to_owned());
    }
    if id(&limited) == id(&dirty) {
        leaks.push("dirty connection was reused".to_owned());
    }

    read(&pool, "SELECT @vda_direct := 5").await;
    let direct = read(&pool, "SELECT @vda_direct").await;
    if first(&direct)[0] != Value::Null {
        leaks.push("user variable survived".to_owned());
    }

    let temporary = format!("vda_tmp_{suffix}");
    write(
        &pool,
        &format!("CREATE TEMPORARY TABLE {temporary} (a INT)"),
        0,
    )
    .await
    .unwrap();
    if pool
        .execute_read(
            &format!("SELECT COUNT(*) FROM {temporary}"),
            &limits(),
            CancellationToken::new(),
        )
        .await
        .is_ok()
    {
        leaks.push("temporary table survived".to_owned());
    }
    let clean = read(&pool, "SELECT CONNECTION_ID()").await;
    let again = read(&pool, "SELECT CONNECTION_ID()").await;
    if id(&clean) != id(&again) {
        leaks.push("clean connection was not reused".to_owned());
    }

    pool.close().await;
    admin
        .execute(format!("DROP FUNCTION {function}").as_str())
        .await
        .unwrap();
    admin
        .execute(format!("DROP ROLE {role}").as_str())
        .await
        .unwrap();
    admin.close().await.unwrap();
    assert!(leaks.is_empty(), "session state leaked: {leaks:#?}");
}
