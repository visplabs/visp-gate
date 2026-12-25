//! A statement whose future is dropped (its task aborted, its client gone)
//! is stopped on the server, on every path that runs a statement. Opt-in:
//! each engine runs when its URL variable is set (see README.md).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
use sqlx::Connection;
use std::{
    future::Future,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;
use vda_connectors::{Engine, ExecLimits, Expected, TargetPool, WriteSql};

fn url(engine: Engine) -> Option<String> {
    let variable = match engine {
        Engine::Postgres => "VISP_GATE_TEST_PG_URL",
        Engine::Mysql => "VISP_GATE_TEST_MYSQL_URL",
    };
    let url = std::env::var(variable).ok();
    if url.is_none() {
        eprintln!("Skipping {engine:?}: {variable} is unset");
    }
    url
}
/// One slot: a cancellation that needed the busy pool would hang.
async fn pool(engine: Engine, url: &str) -> TargetPool {
    match engine {
        Engine::Postgres => TargetPool::Postgres(
            sqlx::postgres::PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(30))
                .connect(url)
                .await
                .unwrap(),
        ),
        Engine::Mysql => TargetPool::Mysql(
            sqlx::mysql::MySqlPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(30))
                .connect(url)
                .await
                .unwrap(),
        ),
    }
}
fn limits() -> ExecLimits {
    ExecLimits {
        statement_timeout: Duration::from_secs(60),
        lock_timeout: Duration::from_secs(30),
        max_rows: 10,
        max_bytes: 1024 * 1024,
    }
}

/// A connection of its own, outside the pool under test, that watches the
/// server's running statements. The databases are shared with other runs,
/// so a statement is found by a marker unique to this test.
enum Watcher {
    Postgres(sqlx::PgConnection),
    Mysql(sqlx::MySqlConnection),
}
impl Watcher {
    async fn connect(engine: Engine, url: &str) -> Self {
        match engine {
            Engine::Postgres => Self::Postgres(sqlx::PgConnection::connect(url).await.unwrap()),
            Engine::Mysql => Self::Mysql(sqlx::MySqlConnection::connect(url).await.unwrap()),
        }
    }
    /// The sessions running a sleep whose text holds `marker`.
    async fn running(&mut self, marker: &str) -> Vec<i64> {
        let like = format!("%{marker}%");
        match self {
            Self::Postgres(connection) => sqlx::query_scalar(
                "SELECT pid::int8 FROM pg_stat_activity WHERE pid <> pg_backend_pid()
                 AND state = 'active' AND query LIKE '%pg_sleep%' AND query LIKE $1",
            )
            .bind(like)
            .fetch_all(connection)
            .await
            .unwrap(),
            Self::Mysql(connection) => sqlx::query_scalar(
                "SELECT CAST(id AS SIGNED) FROM information_schema.processlist
                 WHERE id <> CONNECTION_ID() AND info LIKE '%SLEEP%' AND info LIKE ?",
            )
            .bind(like)
            .fetch_all(connection)
            .await
            .unwrap(),
        }
    }
    /// Wait up to 20 seconds for the statement to run on the server, so the
    /// drop hits a running statement and not one still being set up.
    async fn wait_running(&mut self, marker: &str) {
        let start = Instant::now();
        while self.running(marker).await.is_empty() {
            assert!(
                start.elapsed() < Duration::from_secs(20),
                "the statement marked {marker} never started"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    /// How long the server still ran the statement after the drop, up to
    /// `bound`; `None` when it still runs then. What still runs is stopped
    /// here, so that the test can clean up whatever it finds.
    async fn stopped_within(&mut self, marker: &str, bound: Duration) -> Option<Duration> {
        let start = Instant::now();
        loop {
            let running = self.running(marker).await;
            if running.is_empty() {
                return Some(start.elapsed());
            }
            if start.elapsed() > bound {
                for id in running {
                    match self {
                        Self::Postgres(connection) => {
                            sqlx::query("SELECT pg_cancel_backend($1::int4)")
                                .bind(id)
                                .execute(connection)
                                .await
                                .unwrap();
                        }
                        Self::Mysql(connection) => {
                            sqlx::query(&format!("KILL QUERY {id}"))
                                .execute(connection)
                                .await
                                .unwrap();
                        }
                    }
                }
                // The next path is found by the same marker: wait for these to end.
                while !self.running(marker).await.is_empty() {
                    assert!(start.elapsed() < bound * 5, "{marker} cannot be stopped");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                return None;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

/// Runs `statement` (which sleeps for 30 seconds and is marked by `marker`)
/// in a task, aborts the task once the server runs it, and returns how long
/// the server went on running it: `None` for longer than three seconds.
async fn dropped<F>(watcher: &mut Watcher, marker: &str, statement: F) -> Option<Duration>
where
    F: Future + Send + 'static,
    F::Output: Send,
{
    let task = tokio::spawn(statement);
    watcher.wait_running(marker).await;
    task.abort();
    let _ = task.await;
    watcher.stopped_within(marker, Duration::from_secs(3)).await
}

/// A table of one row, named by the marker, for the paths that write.
async fn create(pool: &TargetPool, table: &str) {
    pool.execute_write(
        &format!("CREATE TABLE {table} (id int PRIMARY KEY)"),
        &limits(),
        0,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    pool.execute_write(
        &format!("INSERT INTO {table} VALUES (1)"),
        &limits(),
        1,
        CancellationToken::new(),
    )
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn postgres_a_dropped_statement_is_stopped_on_the_server() {
    let Some(url) = url(Engine::Postgres) else {
        return;
    };
    let pool = pool(Engine::Postgres, &url).await;
    let mut watcher = Watcher::connect(Engine::Postgres, &url).await;
    let table = format!("vda_discard_{}", uuid::Uuid::new_v4().simple());
    create(&pool, &table).await;
    let sleep = format!("UPDATE {table} SET id = id WHERE (SELECT true FROM pg_sleep(30))");
    let mut outcomes = Vec::new();
    let read = format!("SELECT pg_sleep(30) AS {table}");
    let p = pool.clone();
    outcomes.push((
        "read",
        dropped(&mut watcher, &table, async move {
            p.execute_read(&read, &limits(), CancellationToken::new())
                .await
        })
        .await,
    ));
    let (p, sql) = (pool.clone(), sleep.clone());
    outcomes.push((
        "write",
        dropped(&mut watcher, &table, async move {
            p.execute_write(&sql, &limits(), 1, CancellationToken::new())
                .await
        })
        .await,
    ));
    let (p, sql) = (pool.clone(), format!("{sleep} RETURNING id"));
    outcomes.push((
        "dry run",
        dropped(&mut watcher, &table, async move {
            let write = WriteSql {
                write: &sql,
                target_rows: None,
                target_keys: None,
                bound_write: None,
                table: None,
            };
            p.dry_run_write(write, &limits(), 1, CancellationToken::new())
                .await
        })
        .await,
    ));
    let (p, sql) = (pool.clone(), sleep.clone());
    outcomes.push((
        "approved write",
        dropped(&mut watcher, &table, async move {
            let write = WriteSql {
                write: &sql,
                target_rows: None,
                target_keys: None,
                bound_write: None,
                table: None,
            };
            let expected = Expected {
                affected_rows: 1,
                rows_fingerprint: None,
            };
            p.execute_bound_write(write, &expected, &limits(), 1, CancellationToken::new())
                .await
        })
        .await,
    ));
    pool.execute_write(
        &format!("DROP TABLE {table}"),
        &limits(),
        0,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    pool.close().await;
    for (path, stopped) in &outcomes {
        eprintln!("postgres {path}: stopped after {stopped:?}");
    }
    let running: Vec<_> = outcomes
        .iter()
        .filter(|(_, stopped)| stopped.is_none())
        .map(|(path, _)| *path)
        .collect();
    assert!(
        running.is_empty(),
        "the server still ran these dropped statements three seconds later: {running:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mysql_a_dropped_statement_is_stopped_on_the_server() {
    let Some(url) = url(Engine::Mysql) else {
        return;
    };
    let pool = pool(Engine::Mysql, &url).await;
    let mut watcher = Watcher::connect(Engine::Mysql, &url).await;
    let table = format!("vda_discard_{}", uuid::Uuid::new_v4().simple());
    create(&pool, &table).await;
    let mut outcomes = Vec::new();
    let read = format!("SELECT SLEEP(30) AS {table}");
    let p = pool.clone();
    outcomes.push((
        "read",
        dropped(&mut watcher, &table, async move {
            p.execute_read(&read, &limits(), CancellationToken::new())
                .await
        })
        .await,
    ));
    let (p, sql) = (
        pool.clone(),
        format!("UPDATE {table} SET id = id WHERE SLEEP(30) = 0"),
    );
    outcomes.push((
        "write",
        dropped(&mut watcher, &table, async move {
            p.execute_write(&sql, &limits(), 1, CancellationToken::new())
                .await
        })
        .await,
    ));
    // MySQL waits for the killed statement's session to end before a DROP
    // of its table can take the lock; the limits above allow for that.
    pool.execute_write(
        &format!("DROP TABLE {table}"),
        &limits(),
        0,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    pool.close().await;
    for (path, stopped) in &outcomes {
        eprintln!("mysql {path}: stopped after {stopped:?}");
    }
    let running: Vec<_> = outcomes
        .iter()
        .filter(|(_, stopped)| stopped.is_none())
        .map(|(path, _)| *path)
        .collect();
    assert!(
        running.is_empty(),
        "the server still ran these dropped statements three seconds later: {running:?}"
    );
}

/// A TCP forwarder in front of the database that counts the connections it
/// is asked for and can make each new one wait, as a slow network does.
#[derive(Clone)]
struct Proxy {
    port: u16,
    accepted: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    delay_ms: std::sync::Arc<std::sync::atomic::AtomicU64>,
}
impl Proxy {
    async fn start(host: String, upstream: u16) -> Self {
        use std::sync::atomic::Ordering;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = Self {
            port: listener.local_addr().unwrap().port(),
            accepted: std::sync::Arc::default(),
            delay_ms: std::sync::Arc::default(),
        };
        let p = proxy.clone();
        tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                p.accepted.fetch_add(1, Ordering::SeqCst);
                let delay = p.delay_ms.load(Ordering::SeqCst);
                let host = host.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    if let Ok(mut server) =
                        tokio::net::TcpStream::connect((host.as_str(), upstream)).await
                    {
                        let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
                    }
                });
            }
        });
        proxy
    }
    fn accepted(&self) -> usize {
        self.accepted.load(std::sync::atomic::Ordering::SeqCst)
    }
    fn delay(&self, ms: u64) {
        self.delay_ms.store(ms, std::sync::atomic::Ordering::SeqCst);
    }
}
/// A pool of one slot whose connections, and the gateway's cancel
/// connection, go through a proxy.
async fn proxied(engine: Engine, url: &str) -> (Proxy, TargetPool) {
    match engine {
        Engine::Postgres => {
            let options: sqlx::postgres::PgConnectOptions = url.parse().unwrap();
            let proxy = Proxy::start(options.get_host().to_owned(), options.get_port()).await;
            let pool = sqlx::postgres::PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(30))
                .connect_with(options.host("127.0.0.1").port(proxy.port))
                .await
                .unwrap();
            (proxy, TargetPool::Postgres(pool))
        }
        Engine::Mysql => {
            let options: sqlx::mysql::MySqlConnectOptions = url.parse().unwrap();
            let proxy = Proxy::start(options.get_host().to_owned(), options.get_port()).await;
            let pool = sqlx::mysql::MySqlPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(30))
                .connect_with(options.host("127.0.0.1").port(proxy.port))
                .await
                .unwrap();
            (proxy, TargetPool::Mysql(pool))
        }
    }
}

/// A statement is cancelled, and its future is dropped while the gateway
/// still opens the connection that sends the cancel (here it takes 300 ms):
/// the statement must stop all the same. A cancel that is not dropped opens
/// exactly one cancel connection: it is sent once.
async fn cancelled_then_dropped(engine: Engine) {
    let Some(url) = url(engine) else {
        return;
    };
    let (proxy, pool) = proxied(engine, &url).await;
    let mut watcher = Watcher::connect(engine, &url).await;
    let sleep = |marker: &str| match engine {
        Engine::Postgres => format!("SELECT pg_sleep(30) AS {marker}"),
        Engine::Mysql => format!("SELECT SLEEP(30) AS {marker}"),
    };
    // Cancelled and left alone: one cancel connection, and the statement stops.
    let marker = format!("vda_cancelled_{}", uuid::Uuid::new_v4().simple());
    let token = CancellationToken::new();
    let (p, t, sql) = (pool.clone(), token.clone(), sleep(&marker));
    let task = tokio::spawn(async move { p.execute_read(&sql, &limits(), t).await });
    watcher.wait_running(&marker).await;
    let before = proxy.accepted();
    token.cancel();
    assert!(task.await.unwrap().is_err());
    let alone = watcher
        .stopped_within(&marker, Duration::from_secs(3))
        .await;
    // Give a second cancel, if one were sent, the time to connect.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancels = proxy.accepted() - before;
    // Wait for the pool to open its connection again, before it is slowed.
    pool.health().await;
    // Cancelled, then dropped while the cancel connection is still opening.
    let marker = format!("vda_dropped_{}", uuid::Uuid::new_v4().simple());
    let token = CancellationToken::new();
    let (p, t, sql) = (pool.clone(), token.clone(), sleep(&marker));
    let task = tokio::spawn(async move { p.execute_read(&sql, &limits(), t).await });
    watcher.wait_running(&marker).await;
    proxy.delay(300);
    token.cancel();
    tokio::time::sleep(Duration::from_millis(50)).await;
    task.abort();
    let _ = task.await;
    let dropped = watcher
        .stopped_within(&marker, Duration::from_secs(3))
        .await;
    proxy.delay(0);
    pool.close().await;
    eprintln!("{engine:?}: cancelled alone stopped after {alone:?} with {cancels} cancel connection(s); cancelled then dropped stopped after {dropped:?}");
    assert!(alone.is_some(), "a cancelled statement still ran");
    assert_eq!(cancels, 1, "a cancel must be sent once");
    assert!(
        dropped.is_some(),
        "a statement cancelled and then dropped still ran three seconds later"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn postgres_a_statement_cancelled_then_dropped_is_stopped() {
    cancelled_then_dropped(Engine::Postgres).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mysql_a_statement_cancelled_then_dropped_is_stopped() {
    cancelled_then_dropped(Engine::Mysql).await;
}
