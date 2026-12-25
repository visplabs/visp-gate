#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
//! Security regressions against isolated metadata schemas and an optional live target.
use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use clap::Parser;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower::ServiceExt;
use uuid::Uuid;
use vda_server::{
    app::{router, AppState},
    config::Cli,
    crypto::Crypto,
    policy::Policy,
};

/// Statements that undo what a test made on a PostgreSQL or MySQL server
/// (by the scheme of `url`): run when the guard is dropped while still
/// armed, so that a test that fails before its own cleanup leaves no schema,
/// database, role or table behind. Best effort and bounded: it runs on its
/// own thread and connection, waits at most a few seconds for a lock (the
/// failing test can leave a connection idle in a transaction), and never
/// panics; when it does not finish, one line says what was left.
struct Cleanup {
    url: String,
    statements: Vec<String>,
}
impl Cleanup {
    /// How long the whole cleanup may take before the test moves on.
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(20);
    fn new(url: &str, statements: Vec<String>) -> Self {
        Self {
            url: url.to_owned(),
            statements,
        }
    }
    /// The test cleaned up itself.
    fn disarm(&mut self) {
        self.statements.clear();
    }
    /// Run `statements` on one connection with short lock waits; the ones
    /// that did not run.
    async fn run(url: &str, statements: Vec<String>) -> Vec<String> {
        use sqlx::{Connection, Executor};
        let mut left = Vec::new();
        if url.starts_with("mysql:") {
            let Ok(mut connection) = sqlx::MySqlConnection::connect(url).await else {
                return statements;
            };
            let _ = connection
                .execute("SET SESSION lock_wait_timeout = 3, innodb_lock_wait_timeout = 3")
                .await;
            for sql in statements {
                if connection.execute(sql.as_str()).await.is_err() {
                    left.push(sql);
                }
            }
            let _ = connection.close().await;
        } else {
            let Ok(mut connection) = sqlx::PgConnection::connect(url).await else {
                return statements;
            };
            let _ = connection
                .execute("SET lock_timeout = '3s'; SET statement_timeout = '10s'")
                .await;
            for sql in statements {
                if connection.execute(sql.as_str()).await.is_err() {
                    left.push(sql);
                }
            }
            let _ = connection.close().await;
        }
        left
    }
}
impl Drop for Cleanup {
    fn drop(&mut self) {
        if self.statements.is_empty() {
            return;
        }
        let (url, statements) = (self.url.clone(), std::mem::take(&mut self.statements));
        let all = statements.clone();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let left = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime.block_on(Self::run(&url, statements)),
                Err(_) => statements,
            };
            let _ = sender.send(left);
        });
        match receiver.recv_timeout(Self::LIMIT) {
            Ok(left) if left.is_empty() => {}
            Ok(left) => eprintln!("cleanup after a failed test left: {}", left.join("; ")),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => eprintln!(
                "cleanup after a failed test did not finish in {:?}; it may have left: {}",
                Self::LIMIT,
                all.join("; ")
            ),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => eprintln!(
                "cleanup after a failed test: its thread ended early; it may have left: {}",
                all.join("; ")
            ),
        }
    }
}

/// A PostgreSQL notice that a function raises while a query runs through
/// the gateway is not in the log, even when `RUST_LOG` turns on every event
/// of a request (`[http]=trace`). The same run without the gateway's log
/// filter shows that the notice reaches the logger, so the check means
/// something.
#[tokio::test]
async fn a_database_notice_never_reaches_the_log_even_under_a_span_directive() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let function = format!("vda_notice_{}", Uuid::new_v4().simple());
    let mut leftovers = Cleanup::new(
        &target_url,
        vec![format!("DROP FUNCTION IF EXISTS {function}()")],
    );
    sqlx::query(&format!(
        "CREATE FUNCTION {function}() RETURNS integer LANGUAGE plpgsql AS $$
         BEGIN RAISE NOTICE 'notice-%', 'zq' || 4242; RAISE WARNING 'warning-%', 'zq' || 4343; RETURN 1; END $$"
    ))
    .execute(&target)
    .await
    .unwrap();
    #[derive(Clone, Default)]
    struct Capture(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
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
    let directives = "info,[http]=trace";
    let path = format!("/clusters/{}/query", f.cluster);
    let sql = format!("SELECT {function}()");
    // Whether a callsite logs is cached for the whole process. With a single
    // registered subscriber, tracing caches what the default of the thread
    // that first reaches a callsite says, and other tests' threads have none:
    // one that meets its first notice while this test runs would cache
    // "never" for the notice and silence it here too. A second registered
    // subscriber, alive for the whole test, makes tracing cache "sometimes"
    // and ask each thread's own subscriber at every event.
    let _ask_each_thread = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    let mut texts = Vec::new();
    for gateway in [false, true] {
        let capture = Capture::default();
        let subscriber: Box<dyn tracing::Subscriber + Send + Sync> = if gateway {
            vda_server::config::logger(false, Some(directives), capture.clone())
        } else {
            Box::new(
                tracing_subscriber::fmt()
                    .with_env_filter(directives)
                    .with_writer(capture.clone())
                    .finish(),
            )
        };
        // This test's thread runs the request and the query's task.
        let guard = tracing::subscriber::set_default(subscriber);
        tracing::callsite::rebuild_interest_cache();
        let (s, v) = f
            .request("POST", &path, &f.admin_cookie, Some(json!({ "sql": sql })))
            .await;
        drop(guard);
        assert_eq!(s, StatusCode::OK, "{v}");
        texts.push(String::from_utf8_lossy(&capture.0.lock().unwrap()).into_owned());
    }
    assert!(
        texts[0].contains("notice-zq4242") && texts[0].contains("warning-zq4343"),
        "without the filter the notices reach the log: {}",
        texts[0]
    );
    // The gateway's log has the events of the request (its own coloured
    // text), so the filter let the request through and dropped the notices.
    assert!(texts[1].contains("request completed"), "{}", texts[1]);
    assert!(
        !texts[1].contains("zq4242") && !texts[1].contains("zq4343"),
        "{}",
        texts[1]
    );
    sqlx::query(&format!("DROP FUNCTION {function}()"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// A cleanup that meets a lock held by a connection left idle in a
/// transaction gives up after a few seconds and says what it left, instead
/// of keeping a failing test from ending.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cleanup_that_meets_a_lock_gives_up_and_says_what_it_left() {
    let Ok(url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let table = format!("vda_locked_{}", Uuid::new_v4().simple());
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE TABLE {table}(id integer)"))
        .execute(&pool)
        .await
        .unwrap();
    let mut holder = pool.begin().await.unwrap();
    sqlx::query(&format!("SELECT * FROM {table}"))
        .execute(&mut *holder)
        .await
        .unwrap();
    let start = std::time::Instant::now();
    drop(Cleanup::new(&url, vec![format!("DROP TABLE {table}")]));
    assert!(
        start.elapsed() < std::time::Duration::from_secs(10),
        "{:?}",
        start.elapsed()
    );
    holder.rollback().await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_class WHERE relname = $1")
        .bind(&table)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, 1, "the locked table was not dropped");
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
}

struct Fixture {
    db: sqlx::PgPool,
    root: sqlx::PgPool,
    schema: String,
    state: AppState,
    writer: tokio::task::JoinHandle<()>,
    app: Router,
    admin: Uuid,
    grantor: Uuid,
    recipient: Uuid,
    cluster: Uuid,
    project: Uuid,
    admin_cookie: String,
    grantor_cookie: String,
    cleanup: Cleanup,
}
impl Fixture {
    async fn new() -> Option<Self> {
        Self::with(|_| {}).await
    }
    /// A fixture whose configuration is changed before the state is built.
    async fn with(configure: impl FnOnce(&mut vda_server::config::Config)) -> Option<Self> {
        let Ok(url) = std::env::var("VISP_GATE_TEST_DATABASE_URL") else {
            eprintln!("skipped: VISP_GATE_TEST_DATABASE_URL is not set");
            return None;
        };
        let root = sqlx::PgPool::connect(&url).await.unwrap();
        let schema = format!("vda_harden_{}", Uuid::new_v4().simple());
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&root)
            .await
            .unwrap();
        let cleanup = Cleanup::new(&url, vec![format!("DROP SCHEMA {schema} CASCADE")]);
        let path = format!("SET search_path TO {schema},public");
        let db = sqlx::postgres::PgPoolOptions::new()
            .max_connections(10)
            .after_connect(move |c, _| {
                let path = path.clone();
                Box::pin(async move {
                    sqlx::query(&path).execute(&mut *c).await?;
                    sqlx::query("SET TIME ZONE 'UTC'").execute(c).await?;
                    Ok(())
                })
            })
            .connect(&url)
            .await
            .unwrap();
        vda_server::db::migrate(&db).await.unwrap();
        let mut config = Cli::parse_from(["test"]).config;
        config.allow_private_targets = true;
        config.metrics_token = Some("metrics-secret".into());
        configure(&mut config);
        let crypto = Crypto::new(&[4; 32]);
        let (state, writer) = AppState::new(db.clone(), config, crypto.clone(), None)
            .await
            .unwrap();
        let (admin, grantor, recipient, project, cluster) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        for (id, email, role) in [
            (admin, "admin@harden.example", "admin"),
            (grantor, "grantor@harden.example", "member"),
            (recipient, "recipient@harden.example", "member"),
        ] {
            sqlx::query(
                "INSERT INTO users(id,email,name,password_hash,org_role) VALUES ($1,$2,$2,$3,$4)",
            )
            .bind(id)
            .bind(email)
            .bind(&state.dummy_password_hash)
            .bind(role)
            .execute(&db)
            .await
            .unwrap();
        }
        // The administrator acts in these tests, so they have signed in.
        sqlx::query("UPDATE users SET last_login_at=now() WHERE id=$1")
            .bind(admin)
            .execute(&db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO projects(id,name) VALUES ($1,'Project')")
            .bind(project)
            .execute(&db)
            .await
            .unwrap();
        let target_url = std::env::var("VISP_GATE_TEST_POSTGRES_URL")
            .unwrap_or_else(|_| "postgres://vda@127.0.0.1:9/postgres".into());
        let target = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy(&target_url)
            .unwrap();
        let opts = target.connect_options();
        let password = target_url
            .split_once("://")
            .and_then(|(_, s)| s.split_once('@'))
            .and_then(|(s, _)| s.split_once(':'))
            .map(|(_, p)| p)
            .unwrap_or("");
        sqlx::query("INSERT INTO clusters(id,project_id,name,engine,provider,region,environment,host,port,database,username,password_enc,tls_mode)
            VALUES ($1,$2,'Cluster','postgres','onprem','local','development',$3,$4,$5,$6,$7,'disable')")
            .bind(cluster).bind(project).bind(opts.get_host()).bind(i32::from(opts.get_port()))
            .bind(opts.get_database().unwrap_or("postgres")).bind(opts.get_username())
            .bind(crypto.encrypt(cluster,password).unwrap()).execute(&db).await.unwrap();
        target.close().await;
        let mut policy = Policy::for_environment("development");
        policy.require_approval_for_writes = false;
        sqlx::query("INSERT INTO cluster_policies(cluster_id,policy) VALUES ($1,$2)")
            .bind(cluster)
            .bind(json!(policy))
            .execute(&db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO grants(id,user_id,scope,scope_id,level,expires_at) VALUES ($1,$2,'cluster',$3,'admin',now()+interval '1 hour')")
            .bind(Uuid::new_v4()).bind(grantor).bind(cluster).execute(&db).await.unwrap();
        let admin_cookie = Self::session(&db, admin).await;
        let grantor_cookie = Self::session(&db, grantor).await;
        let app = router(state.clone());
        Some(Self {
            db,
            root,
            schema,
            state,
            writer,
            app,
            admin,
            grantor,
            recipient,
            cluster,
            project,
            admin_cookie,
            grantor_cookie,
            cleanup,
        })
    }
    async fn session(db: &sqlx::PgPool, user: Uuid) -> String {
        use base64::Engine;
        let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            Uuid::new_v4()
                .as_bytes()
                .iter()
                .copied()
                .chain(Uuid::new_v4().as_bytes().iter().copied())
                .collect::<Vec<_>>(),
        );
        sqlx::query("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '1 hour')")
            .bind(vda_server::auth::token_hash(&token)).bind(user).execute(db).await.unwrap();
        format!("vda_session={token}")
    }
    async fn request(
        &self,
        method: &str,
        path: &str,
        cookie: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        call(
            &self.app,
            method,
            &format!("/api/v1{path}"),
            cookie,
            body,
            None,
            "127.0.0.1:1234",
        )
        .await
    }
    async fn policy(&self, policy: &Policy) {
        let (s, v) = self
            .request(
                "PUT",
                &format!("/clusters/{}/policy", self.cluster),
                &self.admin_cookie,
                Some(json!(policy)),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
    }
    async fn approval(&self, sql: &str, status: &str) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO approvals(id,cluster_id,requester_id,sql,reason,analysis,status,reviewer_id,reviewed_at)
            VALUES ($1,$2,$3,$4,'Test','{}',$5,$6,now())")
            .bind(id).bind(self.cluster).bind(self.grantor).bind(sql).bind(status)
            .bind(if status=="pending" {None} else {Some(self.admin)}).execute(&self.db).await.unwrap();
        id
    }
    async fn close(mut self) {
        self.state.core.tasks.close();
        self.state.core.tasks.wait().await;
        self.state.stop.cancel();
        self.state.steps.finish().await;
        self.writer.await.unwrap();
        self.state.core.pools.close().await;
        self.db.close().await;
        sqlx::query(&format!("DROP SCHEMA {} CASCADE", self.schema))
            .execute(&self.root)
            .await
            .unwrap();
        self.cleanup.disarm();
        self.root.close().await;
    }
}
async fn call(
    app: &Router,
    method: &str,
    path: &str,
    cookie: &str,
    body: Option<Value>,
    bearer: Option<&str>,
    peer: &str,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("cookie", cookie)
        .header("x-requested-with", "vda");
    if let Some(bearer) = bearer {
        req = req.header("authorization", bearer);
    }
    let body = match body {
        Some(v) => {
            req = req.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let mut req = req.body(body).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
    let response = app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 40 * 1024 * 1024)
        .await
        .unwrap();
    let value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, value)
}

#[tokio::test]
async fn endpoint_changes_and_delegation_cannot_reuse_or_extend_authority() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let path = format!("/clusters/{}", f.cluster);
    let stored = vda_server::db::cluster(&f.db, f.cluster).await.unwrap();
    for patch in [
        // Must differ from the fixture host, which is "localhost" in CI.
        json!({"host":"changed.example.invalid"}),
        json!({"port":1234}),
        json!({"database":"other"}),
        json!({"username":"other"}),
        json!({"engine":"mysql"}),
        json!({"tls_mode":"prefer"}),
        json!({"replica_host":"localhost"}),
        json!({"replica_port":1234}),
    ] {
        for cookie in [&f.grantor_cookie, &f.admin_cookie] {
            let (s, v) = f.request("PATCH", &path, cookie, Some(patch.clone())).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{patch}: {v}");
            assert_eq!(
                v["error"]["message"],
                "Changing the connection endpoint requires re-entering the password"
            );
        }
    }
    let (s, v) = f
        .request(
            "PATCH",
            &path,
            &f.grantor_cookie,
            Some(json!({"host":stored.host,"name":"Renamed"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = f
        .request(
            "PATCH",
            &path,
            &f.grantor_cookie,
            Some(json!({"host":"localhost","password":"fresh-password"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let fresh = vda_server::db::cluster(&f.db, f.cluster).await.unwrap();
    assert_eq!(
        f.state
            .core
            .crypto
            .decrypt(f.cluster, &fresh.password_enc)
            .unwrap(),
        "fresh-password"
    );
    let (s,v)=f.request("POST","/clusters/test-connection",&f.admin_cookie,Some(json!({"cluster_id":f.cluster,"engine":"postgres","host":"127.0.0.1","port":fresh.port,"database":fresh.database,"username":fresh.username,"tls_mode":"disable"}))).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    let grant =
        json!({"user_id":f.recipient,"scope":"cluster","scope_id":f.cluster,"level":"read"});
    for expiry in [
        Value::Null,
        json!(chrono::Utc::now() + chrono::Duration::hours(2)),
    ] {
        let mut body = grant.clone();
        body["expires_at"] = expiry;
        assert_eq!(
            f.request("POST", "/grants", &f.grantor_cookie, Some(body))
                .await
                .0,
            StatusCode::FORBIDDEN
        );
    }
    let mut self_grant = grant.clone();
    self_grant["user_id"] = json!(f.grantor);
    self_grant["expires_at"] = json!(chrono::Utc::now() + chrono::Duration::minutes(30));
    assert_eq!(
        f.request("POST", "/grants", &f.grantor_cookie, Some(self_grant))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let mut valid = grant.clone();
    valid["expires_at"] = json!(chrono::Utc::now() + chrono::Duration::minutes(30));
    valid["level"] = json!("admin");
    assert_eq!(
        f.request("POST", "/grants", &f.grantor_cookie, Some(valid.clone()))
            .await
            .0,
        StatusCode::OK
    );
    valid["scope"] = json!("project");
    valid["scope_id"] = json!(f.project);
    assert_eq!(
        f.request("POST", "/grants", &f.grantor_cookie, Some(valid.clone()))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        f.request("POST", "/grants", &f.admin_cookie, Some(grant))
            .await
            .0,
        StatusCode::OK
    );
    sqlx::query("INSERT INTO grants(id,user_id,scope,scope_id,level,expires_at) VALUES ($1,$2,'project',$3,'admin',now()+interval '20 minutes')")
        .bind(Uuid::new_v4()).bind(f.grantor).bind(f.project).execute(&f.db).await.unwrap();
    assert_eq!(
        f.request("POST", "/grants", &f.grantor_cookie, Some(valid.clone()))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    valid["expires_at"] = json!(chrono::Utc::now() + chrono::Duration::minutes(10));
    assert_eq!(
        f.request("POST", "/grants", &f.grantor_cookie, Some(valid))
            .await
            .0,
        StatusCode::OK
    );
    // Failure to insert the transactional audit must roll back the security change.
    sqlx::query("CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$")
        .execute(&f.db).await.unwrap();
    sqlx::query("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_audit()")
        .execute(&f.db).await.unwrap();
    assert_eq!(
        f.request(
            "PATCH",
            &path,
            &f.admin_cookie,
            Some(json!({"name":"Must roll back"}))
        )
        .await
        .0,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        vda_server::db::cluster(&f.db, f.cluster)
            .await
            .unwrap()
            .name,
        "Renamed"
    );
    sqlx::query("DROP TRIGGER fail_audit ON audit_log")
        .execute(&f.db)
        .await
        .unwrap();
    f.close().await;
}

#[tokio::test]
async fn approval_lists_recovery_cidrs_and_metrics_are_enforced() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let long = "λ".repeat(2100);
    let id = f.approval(&long, "executed").await;
    sqlx::query("UPDATE approvals SET result=$2,error='failure diagnostic' WHERE id=$1")
        .bind(id)
        .bind(json!({"large":"result"}))
        .execute(&f.db)
        .await
        .unwrap();
    f.approval("SELECT 1", "failed").await;
    let current = f.approval("SELECT 2", "executing").await;
    let stale = f.approval("SELECT 3", "executing").await;
    sqlx::query("UPDATE approvals SET expires_at=now()-interval '1 second',execution_started_at=now() WHERE status='executing'").execute(&f.db).await.unwrap();
    sqlx::query(
        "UPDATE approvals SET execution_started_at=now()-interval '20 minutes' WHERE id=$1",
    )
    .bind(stale)
    .execute(&f.db)
    .await
    .unwrap();
    // The claim used a ten-minute budget; the current one-minute policy must
    // not shorten that claim's recovery window.
    sqlx::query("UPDATE approvals SET execution_started_at=now()-interval '7 minutes' WHERE id=$1")
        .bind(current)
        .execute(&f.db)
        .await
        .unwrap();
    let mut cursor = None;
    let mut seen = Vec::new();
    loop {
        let path = match cursor {
            Some(ref c) => format!("/approvals?limit=1&cursor={c}"),
            None => "/approvals?limit=1".into(),
        };
        let (s, v) = f.request("GET", &path, &f.admin_cookie, None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        for item in v["items"].as_array().unwrap() {
            assert!(item["result"].is_null());
            seen.push(item["id"].as_str().unwrap().to_owned());
            if item["id"] == json!(id) {
                assert_eq!(item["sql"].as_str().unwrap().chars().count(), 2000);
                assert_eq!(item["sql_truncated"], true);
            }
        }
        cursor = v["next_cursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    let unique = seen.iter().collect::<std::collections::HashSet<_>>();
    assert_eq!(seen.len(), 4);
    assert_eq!(unique.len(), 4);
    let (s, v) = f
        .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["sql"], long);
    assert_eq!(v["sql_truncated"], false);
    assert_eq!(v["result"]["large"], "result");
    assert_eq!(
        f.request("GET", "/approvals?limit=101", &f.admin_cookie, None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        f.request("GET", "/approvals?cursor=invalid", &f.admin_cookie, None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let (_, v) = f
        .request("GET", "/approvals?status=executing", &f.admin_cookie, None)
        .await;
    assert_eq!(v["items"].as_array().unwrap().len(), 2);
    vda_server::health::recover_executions(&f.state)
        .await
        .unwrap();
    let statuses: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
        "SELECT id,status,error FROM approvals WHERE status IN ('executing','failed')",
    )
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert!(statuses
        .iter()
        .any(|(id, s, _)| *id == current && s == "executing"));
    assert!(statuses.iter().any(|(id, s, e)| *id == stale
        && s == "failed"
        && e.as_deref() == Some("execution outcome unknown (node crashed or lost)")));
    let pending = f.approval("SELECT 4", "pending").await;
    let approved = f.approval("SELECT 5", "approved").await;
    let mut p = Policy::for_environment("development");
    p.allowed_cidrs = vec!["203.0.113.0/24".into()];
    f.policy(&p).await;
    for (path, body) in [
        (format!("/approvals/{pending}/approve"), Some(json!({}))),
        (
            format!("/approvals/{pending}/reject"),
            Some(json!({"note":"Rejected"})),
        ),
        (format!("/approvals/{approved}/execute"), None),
        (format!("/clusters/{}/health/check", f.cluster), None),
    ] {
        let (s, v) = f.request("POST", &path, &f.admin_cookie, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{path}: {v}");
    }
    assert_eq!(
        f.request(
            "GET",
            &format!("/clusters/{}/schema", f.cluster),
            &f.admin_cookie,
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let status: String = sqlx::query_scalar("SELECT status FROM approvals WHERE id=$1")
        .bind(approved)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(status, "approved");
    assert_eq!(
        call(&f.app, "GET", "/metrics", "", None, None, "127.0.0.1:1234")
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &f.app,
            "GET",
            "/metrics",
            "",
            None,
            Some("Bearer wrong"),
            "127.0.0.1:1234"
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &f.app,
            "GET",
            "/metrics",
            "",
            None,
            Some("Bearer metrics-secret"),
            "127.0.0.1:1234"
        )
        .await
        .0,
        StatusCode::OK
    );
    sqlx::query("UPDATE settings SET value=$1 WHERE key='network'")
        .bind(json!({"allowed_cidrs":["203.0.113.0/24"],"trust_proxy_headers":false}))
        .execute(&f.db)
        .await
        .unwrap();
    f.state.invalidate_network().await;
    assert_eq!(
        call(
            &f.app,
            "GET",
            "/metrics",
            "",
            None,
            Some("Bearer metrics-secret"),
            "127.0.0.1:1234"
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    f.close().await;
}

#[tokio::test]
async fn query_intent_is_durable_unique_fail_closed_and_masks_diagnostics() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = format!("vda_harden_data_{}", Uuid::new_v4().simple());
    sqlx::query(&format!(
        "CREATE TABLE {table}(id integer PRIMARY KEY,email text)"
    ))
    .execute(&target)
    .await
    .unwrap();
    sqlx::query(&format!("INSERT INTO {table} VALUES (1,'secret-address')"))
        .execute(&target)
        .await
        .unwrap();
    let query_path = format!("/clusters/{}/query", f.cluster);
    let handle = Uuid::new_v4();
    for _ in 0..2 {
        let (s, v) = f
            .request(
                "POST",
                &query_path,
                &f.admin_cookie,
                Some(json!({"sql":format!("SELECT * FROM {table}"),"query_id":handle})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(v["query_id"], json!(handle));
    }
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM query_history")
        .fetch_all(&f.db)
        .await
        .unwrap();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert!(!ids.contains(&handle));
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("SELECT * FROM {table}"),"query_id":ids[0]})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM query_history")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(count, 3);
    for body in [
        json!({"sql":"SELECT 1\u{0}"}),
        json!({"sql":"SELECT\u{1}1"}),
    ] {
        assert_eq!(
            f.request("POST", &query_path, &f.admin_cookie, Some(body))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("DROP TABLE {table}")})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    let blocked: (String, String, String) = sqlx::query_as(
        "SELECT status,sql,host(ip) FROM query_history ORDER BY created_at DESC,id DESC LIMIT 1",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(blocked.0, "blocked");
    assert_eq!(blocked.1, format!("DROP TABLE {table}"));
    assert_eq!(blocked.2, "127.0.0.1");
    // Inject a metadata INSERT failure; the authorized target write must never run.
    sqlx::query("CREATE FUNCTION fail_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'history unavailable'; END $$").execute(&f.db).await.unwrap();
    sqlx::query("CREATE TRIGGER fail_history BEFORE INSERT ON query_history FOR EACH ROW EXECUTE FUNCTION fail_history()").execute(&f.db).await.unwrap();
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("UPDATE {table} SET email='changed' WHERE id=1")})),
        )
        .await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(v["error"]["code"], "internal");
    let email: String = sqlx::query_scalar(&format!("SELECT email FROM {table} WHERE id=1"))
        .fetch_one(&target)
        .await
        .unwrap();
    assert_eq!(email, "secret-address");
    assert!(f.state.core.active.is_empty());
    sqlx::query("DROP TRIGGER fail_history ON query_history")
        .execute(&f.db)
        .await
        .unwrap();
    // Intent survives while the actual target statement is blocked on a lock.
    let mut p = Policy::for_environment("development");
    p.require_approval_for_writes = false;
    p.lock_timeout_ms = 10000;
    f.policy(&p).await;
    let mut lock = target.begin().await.unwrap();
    sqlx::query(&format!("LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE"))
        .execute(&mut *lock)
        .await
        .unwrap();
    let sql = format!("SELECT id,email FROM {table}");
    let active = Uuid::new_v4();
    let app = f.app.clone();
    let cookie = f.admin_cookie.clone();
    let path = format!("/api/v1{query_path}");
    let sql2 = sql.clone();
    let running = tokio::spawn(async move {
        call(
            &app,
            "POST",
            &path,
            &cookie,
            Some(json!({"sql":sql2,"query_id":active})),
            None,
            "127.0.0.1:1234",
        )
        .await
    });
    let mut intent = None;
    for _ in 0..200 {
        intent = sqlx::query_as::<_, (Uuid, String)>(
            "SELECT id,status FROM query_history WHERE sql=$1 ORDER BY created_at DESC LIMIT 1",
        )
        .bind(&sql)
        .fetch_optional(&f.db)
        .await
        .unwrap();
        if intent
            .as_ref()
            .is_some_and(|(_, status)| status == "running")
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (history_id, status) = intent.unwrap();
    assert_eq!(status, "running");
    assert_ne!(history_id, active);
    assert_eq!(
        f.request(
            "POST",
            &format!("/queries/{active}/cancel"),
            &f.admin_cookie,
            None
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(running.await.unwrap().0, StatusCode::BAD_GATEWAY);
    lock.rollback().await.unwrap();
    let status: String = sqlx::query_scalar("SELECT status FROM query_history WHERE id=$1")
        .bind(history_id)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(status, "cancelled");
    // Recovery preserves recent running records and retires only abandoned ones.
    sqlx::query("UPDATE query_history SET status='running',created_at=now()-interval '16 minutes' WHERE id=$1").bind(history_id).execute(&f.db).await.unwrap();
    sqlx::query("UPDATE query_history SET status='running' WHERE id=$1")
        .bind(ids[0])
        .execute(&f.db)
        .await
        .unwrap();
    vda_server::health::recover_executions(&f.state)
        .await
        .unwrap();
    let status: String = sqlx::query_scalar("SELECT status FROM query_history WHERE id=$1")
        .bind(history_id)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(status, "unknown");
    let status: String = sqlx::query_scalar("SELECT status FROM query_history WHERE id=$1")
        .bind(ids[0])
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(status, "running");
    let (_, v) = f
        .request("GET", "/history?status=unknown", &f.admin_cookie, None)
        .await;
    assert_eq!(v["items"].as_array().unwrap().len(), 1);
    p.masked_columns = vec![format!("{table}.email")];
    f.policy(&p).await;
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("SELECT email::integer FROM {table}")})),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    let hidden = v["error"]["message"].as_str().unwrap().to_owned();
    assert!(hidden.starts_with(HIDDEN_START), "{v}");
    assert!(!hidden.contains("integer"), "{v}");
    let error: String =
        sqlx::query_scalar("SELECT error FROM query_history ORDER BY created_at DESC LIMIT 1")
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(error, hidden);
    for sql in [
        format!("SELECT row_to_json(u) FROM {table} u"),
        format!("SELECT u FROM {table} u"),
    ] {
        let (s, v) = f
            .request(
                "POST",
                &query_path,
                &f.admin_cookie,
                Some(json!({"sql":sql})),
            )
            .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
        assert_eq!(v["error"]["code"], "query_denied");
        assert!(v["error"]["details"]["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["code"] == "masked_data_serialization"));
    }
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("SELECT * FROM {table}")})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["rows"][0][1], "••••••");
    p.max_cost = Some(0.000001);
    f.policy(&p).await;
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("SELECT * FROM {table}")})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["error"]["code"], "cost_exceeded");
    let status: String =
        sqlx::query_scalar("SELECT status FROM query_history ORDER BY created_at DESC LIMIT 1")
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(status, "blocked");
    p.max_cost = None;
    p.require_approval_for_writes = true;
    f.policy(&p).await;
    let (s, v) = f
        .request(
            "POST",
            &query_path,
            &f.admin_cookie,
            Some(json!({"sql":format!("UPDATE {table} SET email='new' WHERE id=1")})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "approval_required");
    let id = f
        .approval(
            &format!("UPDATE {table} SET email='changed' WHERE id=999 AND email::integer=1"),
            "approved",
        )
        .await;
    // Use a guaranteed failing approved read to exercise the real failed wire state.
    sqlx::query("UPDATE approvals SET sql=$2 WHERE id=$1")
        .bind(id)
        .bind(format!("SELECT email::integer FROM {table}"))
        .execute(&f.db)
        .await
        .unwrap();
    assert_eq!(
        f.request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None
        )
        .await
        .0,
        StatusCode::BAD_GATEWAY
    );
    let (s, v) = f
        .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["status"], "failed");
    assert_eq!(v["error"], hidden);
    assert_eq!(
        f.request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    target.close().await;
    f.close().await;
}

#[tokio::test]
async fn audit_writer_skips_permanent_errors_and_classifies_serialization_failures() {
    use vda_server::audit::{persist, transient, Event};
    let Some(f) = Fixture::new().await else {
        return;
    };
    let mut event = Event {
        id: Uuid::new_v4(),
        actor_id: Some(f.admin),
        action: "bad\u{0}".into(),
        target_type: None,
        target_id: None,
        ip: None,
        details: json!({"payload":"complete dead letter"}),
        created_at: chrono::Utc::now(),
    };
    let error = persist(&f.db, &event).await.unwrap_err();
    assert!(!transient(&error));
    f.state.audit_sender.send(event.clone()).await.unwrap();
    event.id = Uuid::new_v4();
    event.action = "after.permanent.failure".into();
    f.state.audit_sender.send(event.clone()).await.unwrap();
    let mut written = false;
    for _ in 0..100 {
        written = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM audit_log WHERE id=$1)")
            .bind(event.id)
            .fetch_one(&f.db)
            .await
            .unwrap();
        if written {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        written,
        "a permanent data error must not poison subsequent audit delivery"
    );
    sqlx::query("CREATE FUNCTION serialization_error() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'retry me' USING ERRCODE='40001'; END $$").execute(&f.db).await.unwrap();
    let error = sqlx::query("SELECT serialization_error()")
        .execute(&f.db)
        .await
        .unwrap_err();
    assert!(transient(&error));
    assert!(transient(&sqlx::Error::PoolTimedOut));
    assert!(!transient(&sqlx::Error::RowNotFound));
    f.close().await;
}

#[tokio::test]
async fn account_lock_applies_across_source_ips_and_dns_is_checked_on_cached_health_pools() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    for i in 1..=10 {
        let (s, v) = call(
            &f.app,
            "POST",
            "/api/v1/auth/login",
            "",
            Some(json!({"email":"ADMIN@HARDEN.EXAMPLE","password":"wrong-password"})),
            None,
            &format!("203.0.113.{i}:1234"),
        )
        .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{v}");
    }
    let (s, v) = call(
        &f.app,
        "POST",
        "/api/v1/auth/login",
        "",
        Some(json!({"email":"admin@harden.example","password":"dummy-password-never-used"})),
        None,
        "203.0.113.20:1234",
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "{v}");
    assert_eq!(
        v["error"]["message"],
        "Authentication required or invalid credentials"
    );
    f.state.login_succeeded("admin@harden.example").await;
    assert_eq!(
        call(
            &f.app,
            "POST",
            "/api/v1/auth/login",
            "",
            Some(json!({"email":"admin@harden.example","password":"dummy-password-never-used"})),
            None,
            "203.0.113.21:1234"
        )
        .await
        .0,
        StatusCode::OK
    );
    if std::env::var_os("VISP_GATE_TEST_POSTGRES_URL").is_some() {
        let c = vda_server::db::cluster(&f.db, f.cluster).await.unwrap();
        let p = vda_server::db::policy(&f.db, f.cluster).await.unwrap();
        f.state.core.pools.get(&f.state.core, &c, &p).await.unwrap();
        // Keep the pool's version key to simulate an endpoint whose DNS changed
        // after a pool was cached. Health must validate even on a cache hit.
        sqlx::query("UPDATE clusters SET host='169.254.169.254' WHERE id=$1")
            .bind(f.cluster)
            .execute(&f.db)
            .await
            .unwrap();
        let c = vda_server::db::cluster(&f.db, f.cluster).await.unwrap();
        let health = vda_server::health::probe(&f.state, &c).await.unwrap();
        assert_eq!(health.status, "down");
    }
    f.close().await;
}

#[tokio::test]
async fn replica_health_is_reused_for_five_seconds_then_refreshed() {
    if std::env::var_os("VISP_GATE_TEST_POSTGRES_URL").is_none() {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    }
    let Some(f) = Fixture::new().await else {
        return;
    };
    sqlx::query("UPDATE clusters SET replica_host=host,replica_port=port WHERE id=$1")
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO health_checks(cluster_id,endpoint,status) VALUES ($1,'replica','healthy')",
    )
    .bind(f.cluster)
    .execute(&f.db)
    .await
    .unwrap();
    let path = format!("/clusters/{}/query", f.cluster);
    let (s, v) = f
        .request(
            "POST",
            &path,
            &f.admin_cookie,
            Some(json!({"sql":"SELECT 1"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["routed_to"], "replica");
    // Remove the metadata source temporarily: a cache hit still executes. Once
    // TTL elapses the missing source must fail closed instead of using stale health.
    sqlx::query("ALTER TABLE health_checks RENAME TO hidden_health_checks")
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &path,
            &f.admin_cookie,
            Some(json!({"sql":"SELECT 2"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["routed_to"], "replica");
    tokio::time::sleep(std::time::Duration::from_millis(5100)).await;
    assert_eq!(
        f.request(
            "POST",
            &path,
            &f.admin_cookie,
            Some(json!({"sql":"SELECT 3"}))
        )
        .await
        .0,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    sqlx::query("ALTER TABLE hidden_health_checks RENAME TO health_checks")
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("UPDATE health_checks SET status='down'")
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &path,
            &f.admin_cookie,
            Some(json!({"sql":"SELECT 4"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["routed_to"], "primary");
    f.close().await;
}

#[tokio::test]
async fn grant_directory_is_paginated_filtered_and_scoped_to_administered_scopes() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let empty_project = Uuid::new_v4();
    sqlx::query("INSERT INTO projects(id,name) VALUES ($1,'Empty project')")
        .bind(empty_project)
        .execute(&f.db)
        .await
        .unwrap();
    for (scope, scope_id, user_id, level) in [
        ("project", empty_project, f.recipient, "read"),
        ("project", f.project, f.recipient, "read"),
        ("cluster", f.cluster, f.recipient, "write"),
    ] {
        sqlx::query("INSERT INTO grants(id,user_id,scope,scope_id,level) VALUES ($1,$2,$3,$4,$5)")
            .bind(Uuid::new_v4())
            .bind(user_id)
            .bind(scope)
            .bind(scope_id)
            .bind(level)
            .execute(&f.db)
            .await
            .unwrap();
    }
    sqlx::query("UPDATE grants SET created_at='2026-01-01T00:00:00Z'")
        .execute(&f.db)
        .await
        .unwrap();
    let (s, first) = f
        .request("GET", "/grants?limit=2", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{first}");
    assert_eq!(first["items"].as_array().unwrap().len(), 2);
    let cursor = first["next_cursor"].as_str().unwrap();
    let (s, second) = f
        .request(
            "GET",
            &format!("/grants?limit=2&cursor={cursor}"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{second}");
    assert_eq!(second["items"].as_array().unwrap().len(), 2);
    assert!(second["next_cursor"].is_null());
    for a in first["items"].as_array().unwrap() {
        assert!(!second["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| a["id"] == b["id"]));
    }
    let (s, scoped) = f.request("GET", "/grants", &f.grantor_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{scoped}");
    assert_eq!(scoped["items"].as_array().unwrap().len(), 2);
    assert!(scoped["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|g| g["scope"] == "cluster"));
    let (s, filtered) = f
        .request(
            "GET",
            &format!(
                "/grants?scope=project&scope_id={empty_project}&user_id={}",
                f.recipient
            ),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{filtered}");
    assert_eq!(filtered["items"][0]["scope_name"], "Empty project");
    assert_eq!(filtered["items"].as_array().unwrap().len(), 1);
    // Project administration includes child clusters, even with no direct cluster grant.
    sqlx::query("UPDATE grants SET scope='project',scope_id=$1 WHERE user_id=$2")
        .bind(f.project)
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, scoped) = f.request("GET", "/grants", &f.grantor_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{scoped}");
    assert_eq!(scoped["items"].as_array().unwrap().len(), 3);
    let recipient_cookie = Fixture::session(&f.db, f.recipient).await;
    assert_eq!(
        f.request("GET", "/grants", &recipient_cookie, None).await.0,
        StatusCode::FORBIDDEN
    );
    for query in [
        "limit=0",
        "limit=201",
        "cursor=garbage",
        "scope=org",
        "scope_id=garbage",
        "user_id=garbage",
    ] {
        let (s, error) = f
            .request("GET", &format!("/grants?{query}"), &f.admin_cookie, None)
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{query}: {error}");
        assert_eq!(error["error"]["code"], "validation");
    }
    sqlx::query("UPDATE grants SET expires_at=now()-interval '1 second' WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    assert_eq!(
        f.request("GET", "/grants", &f.grantor_cookie, None).await.0,
        StatusCode::FORBIDDEN
    );
    f.close().await;
}

#[tokio::test]
async fn user_lookup_is_minimal_bounded_and_requires_unexpired_scope_admin() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    for n in 0..25 {
        sqlx::query("INSERT INTO users(id,email,name,password_hash,org_role,disabled) VALUES ($1,$2,$3,'unused','member',$4)")
            .bind(Uuid::new_v4()).bind(format!("picker{n}@example.com")).bind(format!("Picker {n:02}"))
            .bind(n == 0).execute(&f.db).await.unwrap();
    }
    let (s, found) = f
        .request("GET", "/users/lookup?q=PiCkEr", &f.grantor_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{found}");
    let items = found["items"].as_array().unwrap();
    assert_eq!(items.len(), 20);
    assert!(items
        .iter()
        .all(|u| u.as_object().unwrap().len() == 3 && u["name"] != "Picker 00"));
    assert_eq!(items[0]["name"], "Picker 01");
    // Wildcards are literal search characters, not a way to enumerate the directory.
    assert!(f
        .request("GET", "/users/lookup?q=%25%25", &f.admin_cookie, None)
        .await
        .1["items"]
        .as_array()
        .unwrap()
        .is_empty());
    for query in ["", "?q=x", "?q=%00aa"] {
        let (s, error) = f
            .request(
                "GET",
                &format!("/users/lookup{query}"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{error}");
        assert_eq!(error["error"]["code"], "validation");
    }
    let recipient_cookie = Fixture::session(&f.db, f.recipient).await;
    assert_eq!(
        f.request("GET", "/users/lookup?q=Picker", &recipient_cookie, None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        f.request("GET", "/users", &f.grantor_cookie, None).await.0,
        StatusCode::FORBIDDEN
    );
    sqlx::query("UPDATE grants SET expires_at=now()-interval '1 second' WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    assert_eq!(
        f.request("GET", "/users/lookup?q=Picker", &f.grantor_cookie, None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    f.close().await;
}

#[tokio::test]
async fn only_an_account_that_never_signed_in_and_left_no_trace_can_be_deleted() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let user_count = |id: Uuid| {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM users WHERE id=$1")
            .bind(id)
            .fetch_one(&f.db)
    };
    let invite = |email: &'static str, role: &'static str| {
        let id = Uuid::new_v4();
        let db = f.db.clone();
        async move {
            sqlx::query("INSERT INTO users(id,email,name,password_hash,org_role) VALUES ($1,$2,'Invited',$3,$4)")
                .bind(id).bind(email).bind("unused").bind(role).execute(&db).await.unwrap();
            id
        }
    };
    // Never signed in, a grant and nothing else: removed, with its grant, and audited.
    let invited = invite("invited@harden.example", "member").await;
    sqlx::query("INSERT INTO grants(id,user_id,scope,scope_id,level,expires_at) VALUES ($1,$2,'cluster',$3,'read',now()+interval '1 hour')")
        .bind(Uuid::new_v4()).bind(invited).bind(f.cluster).execute(&f.db).await.unwrap();
    let path = format!("/users/{invited}?permanent=true");
    // Only an organization administrator may delete.
    let (s, _) = f.request("DELETE", &path, &f.grantor_cookie, None).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(user_count(invited).await.unwrap(), 1);
    let (s, v) = f.request("DELETE", &path, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    assert_eq!(user_count(invited).await.unwrap(), 0);
    let grants: i64 = sqlx::query_scalar("SELECT count(*) FROM grants WHERE user_id=$1")
        .bind(invited)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(grants, 0);
    let (actor, details): (Option<Uuid>, Value) = sqlx::query_as(
        "SELECT actor_id,details FROM audit_log WHERE action='user.delete' AND target_id=$1",
    )
    .bind(invited)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(actor, Some(f.admin));
    assert_eq!(details["email"], "invited@harden.example");
    assert_eq!(details["grants_removed"], 1);
    let (s, _) = f.request("DELETE", &path, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Signed in once: refused, the account stays as it was; DELETE without
    // `permanent` still disables it, as before.
    let signed_in = invite("signed-in@harden.example", "member").await;
    sqlx::query("UPDATE users SET last_login_at=now() WHERE id=$1")
        .bind(signed_in)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "DELETE",
            &format!("/users/{signed_in}?permanent=true"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "conflict");
    assert_eq!(user_count(signed_in).await.unwrap(), 1);
    let (s, _) = f
        .request(
            "DELETE",
            &format!("/users/{signed_in}"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let disabled: bool = sqlx::query_scalar("SELECT disabled FROM users WHERE id=$1")
        .bind(signed_in)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert!(disabled);

    // Never signed in but recorded (a request someone made for them, an agent
    // they own): refused, so no history loses its person.
    let requester = invite("requester@harden.example", "member").await;
    sqlx::query("INSERT INTO approvals(id,cluster_id,requester_id,sql,reason,analysis,status) VALUES ($1,$2,$3,'DELETE FROM t','Test','{}','pending')")
        .bind(Uuid::new_v4()).bind(f.cluster).bind(requester).execute(&f.db).await.unwrap();
    let owner = invite("owner@harden.example", "member").await;
    sqlx::query("INSERT INTO agents(id,owner_id,name) VALUES ($1,$2,'Bot')")
        .bind(Uuid::new_v4())
        .bind(owner)
        .execute(&f.db)
        .await
        .unwrap();
    // Ran someone else's approved write: the history and the request name them
    // as the one who ran it.
    let ran_history = invite("ran-history@harden.example", "member").await;
    sqlx::query(
        "INSERT INTO query_history(id,cluster_id,cluster_ref,cluster_name,user_id,user_email,sql,
         verdict,status,row_count,kind,executed_by,executed_by_email)
         VALUES ($1,$2,$2,'Cluster',$3,'admin@harden.example','DELETE FROM t','allow','ok',1,
         'approved_write',$4,'ran-history@harden.example')",
    )
    .bind(Uuid::new_v4())
    .bind(f.cluster)
    .bind(f.admin)
    .bind(ran_history)
    .execute(&f.db)
    .await
    .unwrap();
    let ran_request = invite("ran-request@harden.example", "member").await;
    sqlx::query("INSERT INTO approvals(id,cluster_id,requester_id,sql,reason,analysis,status,executed_by) VALUES ($1,$2,$3,'DELETE FROM t','Test','{}','executed',$4)")
        .bind(Uuid::new_v4()).bind(f.cluster).bind(f.admin).bind(ran_request).execute(&f.db).await.unwrap();
    // Did something the audit log records (an invited administrator whose
    // session was made without signing in).
    let actor = invite("actor@harden.example", "admin").await;
    let actor_cookie = Fixture::session(&f.db, actor).await;
    let (s, v) = f
        .request(
            "POST",
            "/projects",
            &actor_cookie,
            Some(json!({"name":"By the actor","description":""})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for id in [requester, owner, ran_history, ran_request, actor] {
        let (s, v) = f
            .request(
                "DELETE",
                &format!("/users/{id}?permanent=true"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT, "{v}");
        // Refused by the check, with its reason; not by a foreign key.
        assert_eq!(
            v["error"]["message"],
            "This account has history, so it can only be disabled."
        );
        assert_eq!(user_count(id).await.unwrap(), 1);
    }
    // Who ran those writes is still recorded.
    let ran: Option<Uuid> =
        sqlx::query_scalar("SELECT executed_by FROM query_history WHERE executed_by=$1")
            .bind(ran_history)
            .fetch_optional(&f.db)
            .await
            .unwrap();
    assert_eq!(ran, Some(ran_history));
    let ran: Option<Uuid> =
        sqlx::query_scalar("SELECT executed_by FROM approvals WHERE executed_by=$1")
            .bind(ran_request)
            .fetch_optional(&f.db)
            .await
            .unwrap();
    assert_eq!(ran, Some(ran_request));
    // The actor is disabled, so one active administrator is left below.
    let (s, _) = f
        .request("DELETE", &format!("/users/{actor}"), &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);

    // An administrator never deletes their own account; another invited
    // administrator can go, as the caller stays.
    let (s, _) = f
        .request(
            "DELETE",
            &format!("/users/{}?permanent=true", f.admin),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    assert_eq!(user_count(f.admin).await.unwrap(), 1);
    let second = invite("second-admin@harden.example", "admin").await;
    let (s, _) = f
        .request(
            "DELETE",
            &format!("/users/{second}?permanent=true"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let admins: i64 =
        sqlx::query_scalar("SELECT count(*) FROM users WHERE org_role='admin' AND NOT disabled")
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(admins, 1);
    // A malformed flag is refused, not read as "disable". So is any other
    // query: a misspelt flag (`Permanent`) must not disable the account.
    for query in ["permanent=maybe", "Permanent=true", "x=1"] {
        let (s, v) = f
            .request(
                "DELETE",
                &format!("/users/{}?{query}", f.recipient),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{query}: {v}");
    }
    let recipient_disabled: bool = sqlx::query_scalar("SELECT disabled FROM users WHERE id=$1")
        .bind(f.recipient)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert!(!recipient_disabled);
    f.close().await;
}

/// Every event about a person records their email, so the audit log can name
/// them after the account is deleted.
#[tokio::test]
async fn user_events_record_the_email() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let (s, v) = f
        .request(
            "POST",
            "/users",
            &f.admin_cookie,
            Some(json!({"email":" Named@Harden.Example ","name":"Named","password":"a-long-enough-password","org_role":"member"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let id: Uuid = v["id"].as_str().unwrap().parse().unwrap();
    // A rename, then a role change (which also ends the person's agent tokens).
    for body in [json!({"name":"Renamed"}), json!({"org_role":"admin"})] {
        let (s, v) = f
            .request(
                "PATCH",
                &format!("/users/{id}"),
                &f.admin_cookie,
                Some(body),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
    }
    let (s, _) = f
        .request("DELETE", &format!("/users/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let events: Vec<(String, Value)> = sqlx::query_as(
        "SELECT action,details FROM audit_log WHERE target_id=$1 ORDER BY created_at,id",
    )
    .bind(id)
    .fetch_all(&f.db)
    .await
    .unwrap();
    let actions: Vec<&str> = events.iter().map(|(a, _)| a.as_str()).collect();
    assert_eq!(
        actions,
        ["user.create", "user.update", "user.update", "user.disable"]
    );
    for (action, details) in &events {
        assert_eq!(details["email"], "named@harden.example", "{action}");
    }
    // What the events recorded before is still there: a rename revokes
    // nothing and says nothing; a role change and a disable say how many.
    assert!(events[1].1.get("agent_tokens_revoked").is_none());
    assert!(events[2].1["agent_tokens_revoked"].is_number());
    assert!(events[3].1["agent_tokens_revoked"].is_number());
    f.close().await;
}

/// The organization never loses its last active administrator: not through
/// two administrators who disable, demote or delete each other at the same
/// moment, nor through any order of those requests. The one that would leave
/// none gets 409; nothing answers 5xx.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_last_active_administrator_is_never_removed_by_racing_requests() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    // Those who have signed in: an invited administrator does not count.
    let active_admins = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM users WHERE org_role='admin' AND NOT disabled AND last_login_at IS NOT NULL",
        )
        .fetch_one(&f.db)
    };
    // Two administrators, the only active ones; each with a session. `signed`
    // says whether each signed in: only an account that never did can be
    // deleted, and one of the two always has, as in every organization
    // somebody can use.
    let pair = |round: usize, signed: [bool; 2]| {
        let db = f.db.clone();
        async move {
            sqlx::query("UPDATE users SET disabled=true WHERE org_role='admin' AND NOT disabled")
                .execute(&db)
                .await
                .unwrap();
            let mut ids = Vec::new();
            for (side, signed) in ["x", "y"].into_iter().zip(signed) {
                let id = Uuid::new_v4();
                sqlx::query("INSERT INTO users(id,email,name,password_hash,org_role,last_login_at) VALUES ($1,$2,'Admin',$3,'admin',CASE WHEN $4 THEN now() END)")
                    .bind(id).bind(format!("{side}{round}@race.example")).bind("unused").bind(signed)
                    .execute(&db).await.unwrap();
                ids.push(id);
            }
            let x = Fixture::session(&db, ids[0]).await;
            let y = Fixture::session(&db, ids[1]).await;
            (ids[0], x, ids[1], y)
        }
    };
    let disable = |id: Uuid| ("DELETE", format!("/users/{id}"), None);
    let disable_patch = |id: Uuid| {
        (
            "PATCH",
            format!("/users/{id}"),
            Some(json!({"disabled":true})),
        )
    };
    let demote = |id: Uuid| {
        (
            "PATCH",
            format!("/users/{id}"),
            Some(json!({"org_role":"member"})),
        )
    };
    let delete = |id: Uuid| ("DELETE", format!("/users/{id}?permanent=true"), None);
    type Make = fn(Uuid) -> (&'static str, String, Option<Value>);
    // The one who is deleted never signed in; the other one has.
    let kinds: [(&str, Make, Make, [bool; 2]); 7] = [
        ("disable vs disable", disable, disable, [true, true]),
        (
            "disable (PATCH) vs disable",
            disable_patch,
            disable,
            [true, true],
        ),
        ("demote vs demote", demote, demote, [true, true]),
        ("disable vs demote", disable, demote, [true, true]),
        ("disable vs delete", disable, delete, [false, true]),
        ("demote vs delete", demote, delete, [false, true]),
        ("delete vs delete", delete, delete, [true, false]),
    ];
    let mut outcomes = std::collections::BTreeMap::<String, usize>::new();
    for round in 0..70 {
        let (name, first, second, signed) = kinds[round % kinds.len()];
        let (x, x_cookie, y, y_cookie) = pair(round, signed).await;
        // x acts on y while y acts on x.
        let (m1, p1, b1) = first(y);
        let (m2, p2, b2) = second(x);
        let ((s1, v1), (s2, v2)) = tokio::join!(
            f.request(m1, &p1, &x_cookie, b1),
            f.request(m2, &p2, &y_cookie, b2),
        );
        for (s, v) in [(s1, &v1), (s2, &v2)] {
            assert!(!s.is_server_error(), "{name}: {s} {v}");
        }
        assert!(
            active_admins().await.unwrap() >= 1,
            "{name}, round {round}: no active administrator left ({s1} {v1}; {s2} {v2})"
        );
        // One of the two wins; the other is refused with the reason, or
        // finds its session already ended by the winner (401). One case has no
        // winner: the invited one is refused first, that refusal is recorded
        // as theirs, and the delete then finds an account with history.
        let has_history = [&v1, &v2].iter().any(|v| {
            v["error"]["message"] == "This account has history, so it can only be disabled."
        });
        let wins = [s1, s2].iter().filter(|s| s.is_success()).count();
        assert_eq!(
            wins,
            usize::from(!has_history),
            "{name}, round {round}: {s1} {v1}; {s2} {v2}"
        );
        for (s, v) in [(s1, &v1), (s2, &v2)] {
            // A delete can also be refused because the other request just
            // gave the account history.
            if s == StatusCode::CONFLICT {
                let reason = v["error"]["message"].as_str().unwrap_or("");
                assert!(
                    reason == "The last administrator cannot be removed."
                        || reason == "This account has history, so it can only be disabled.",
                    "{name}: {v}"
                );
            }
        }
        *outcomes.entry(format!("{name}: {s1} / {s2}")).or_default() += 1;
    }
    eprintln!("outcomes: {outcomes:#?}");
    f.close().await;
}

/// One request at a time, an administrator still disables, demotes or
/// deletes another one as before, and the organization keeps one.
#[tokio::test]
async fn one_administrator_still_removes_another_one_at_a_time() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let admin = |email: &'static str, signed: bool| {
        let db = f.db.clone();
        async move {
            let id = Uuid::new_v4();
            sqlx::query("INSERT INTO users(id,email,name,password_hash,org_role,last_login_at) VALUES ($1,$2,'Admin',$3,'admin',CASE WHEN $4 THEN now() END)")
                .bind(id).bind(email).bind("unused").bind(signed).execute(&db).await.unwrap();
            id
        }
    };
    let state = |id: Uuid| {
        sqlx::query_as::<_, (String, bool)>("SELECT org_role,disabled FROM users WHERE id=$1")
            .bind(id)
            .fetch_optional(&f.db)
    };
    // Each other administrator goes one way; the caller stays.
    let a = admin("a@seq.example", true).await;
    let b = admin("b@seq.example", true).await;
    let c = admin("c@seq.example", false).await;
    let d = admin("d@seq.example", true).await;
    let (s, v) = f
        .request("DELETE", &format!("/users/{a}"), &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/users/{b}"),
            &f.admin_cookie,
            Some(json!({"org_role":"member"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = f
        .request(
            "DELETE",
            &format!("/users/{c}?permanent=true"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/users/{d}"),
            &f.admin_cookie,
            Some(json!({"disabled":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(state(a).await.unwrap(), Some(("admin".into(), true)));
    assert_eq!(state(b).await.unwrap(), Some(("member".into(), false)));
    assert_eq!(state(c).await.unwrap(), None);
    assert_eq!(state(d).await.unwrap(), Some(("admin".into(), true)));
    // A disabled administrator can be demoted, enabled and disabled again,
    // and a member promoted and demoted: none of that is the last one.
    for body in [
        json!({"org_role":"member"}),
        json!({"org_role":"admin","disabled":false}),
        json!({"disabled":true}),
    ] {
        let (s, v) = f
            .request("PATCH", &format!("/users/{d}"), &f.admin_cookie, Some(body))
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
    }
    // Your own account: still 400, never 409.
    for (method, path, body) in [
        ("DELETE", format!("/users/{}", f.admin), None),
        (
            "PATCH",
            format!("/users/{}", f.admin),
            Some(json!({"disabled":true})),
        ),
        (
            "PATCH",
            format!("/users/{}", f.admin),
            Some(json!({"org_role":"member"})),
        ),
        ("DELETE", format!("/users/{}?permanent=true", f.admin), None),
    ] {
        let (s, v) = f.request(method, &path, &f.admin_cookie, body).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{method} {path}: {v}");
    }
    let admins: i64 =
        sqlx::query_scalar("SELECT count(*) FROM users WHERE org_role='admin' AND NOT disabled")
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(admins, 1);
    f.close().await;
}

/// A person for the administrator race tests: `signed` says whether they
/// ever signed in (only an account that never did can be deleted). Their
/// password is the fixture's ("dummy-password-never-used").
async fn person(f: &Fixture, id: Uuid, role: &str, disabled: bool, signed: bool) -> String {
    let email = format!("{}@race.example", id.simple());
    sqlx::query("INSERT INTO users(id,email,name,password_hash,org_role,disabled,last_login_at) VALUES ($1,$2,'Person',$3,$4,$5,CASE WHEN $6 THEN now() END)")
        .bind(id).bind(&email).bind(&f.state.dummy_password_hash).bind(role).bind(disabled).bind(signed)
        .execute(&f.db).await.unwrap();
    email
}
/// Ids in the order the database sorts them (both compare the 16 bytes).
fn sorted_ids<const N: usize>() -> [Uuid; N] {
    let mut ids = [Uuid::nil(); N];
    for id in &mut ids {
        *id = Uuid::new_v4();
    }
    ids.sort();
    ids
}
async fn retire_administrators(f: &Fixture) {
    sqlx::query("UPDATE users SET disabled=true WHERE org_role='admin' AND NOT disabled")
        .execute(&f.db)
        .await
        .unwrap();
}
type Held = sqlx::Transaction<'static, sqlx::Postgres>;
/// Another transaction locks rows of `id` with `sql` (as a request that
/// changes them would). The lock is taken before the timed requests start,
/// so they meet it in a known order; `release` lets it go after `ms`.
async fn hold(db: &sqlx::PgPool, sql: &str, id: Uuid) -> Held {
    let mut tx = db.begin().await.unwrap();
    sqlx::query(sql).bind(id).execute(&mut *tx).await.unwrap();
    tx
}
async fn hold_row(db: &sqlx::PgPool, id: Uuid) -> Held {
    hold(db, "SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE", id).await
}
async fn release(tx: Held, ms: u64) {
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    tx.commit().await.unwrap();
}
async fn after(
    ms: u64,
    app: &Router,
    method: &str,
    path: &str,
    cookie: &str,
    body: Option<Value>,
    peer: &str,
) -> (StatusCode, Value) {
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    call(
        app,
        method,
        &format!("/api/v1{path}"),
        cookie,
        body,
        None,
        peer,
    )
    .await
}

/// Review r1 of 9b9c81e, reproduction 1. T is a disabled administrator whose
/// id sorts first. B demotes T, A enables T and A disables a member, in
/// that order, while two other transactions hold A's row and one of T's
/// sessions. Each request changes who may be an active administrator, so
/// they run one after the other: none answers 5xx.
/// The two holds make the requests meet on both designs. On head the
/// demotion waits for T's session (it ends T's sessions) while it holds the
/// administrators' lock, so the enable and the disable queue behind it.
/// With 9b9c81e's ordered row locks the demotion waited for A's row, the
/// enable (which took no lock) made T active meanwhile, and the disable
/// then locked T before A: a deadlock, 500. Holding T's own row instead
/// cannot show that: the enable would wait for it too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_enable_beside_a_demotion_and_a_disable_never_deadlocks() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    retire_administrators(&f).await;
    let [t, a, b] = sorted_ids();
    person(&f, t, "admin", true, true).await;
    person(&f, a, "admin", false, true).await;
    person(&f, b, "admin", false, true).await;
    let ca = Fixture::session(&f.db, a).await;
    let cb = Fixture::session(&f.db, b).await;
    let peer = "127.0.0.1:1234";
    let (on_t, on_member) = (format!("/users/{t}"), format!("/users/{}", f.recipient));
    let _t = Fixture::session(&f.db, t).await;
    let held_a = hold_row(&f.db, a).await;
    let held_t = hold(
        &f.db,
        "SELECT 1 FROM sessions WHERE user_id=$1 FOR UPDATE",
        t,
    )
    .await;
    let (_, _, y, x, z) = tokio::join!(
        release(held_a, 1500),
        release(held_t, 1500),
        after(
            200,
            &f.app,
            "PATCH",
            &on_t,
            &cb,
            Some(json!({"org_role":"member"})),
            peer
        ),
        after(
            500,
            &f.app,
            "PATCH",
            &on_t,
            &ca,
            Some(json!({"disabled":false})),
            peer
        ),
        after(
            800,
            &f.app,
            "PATCH",
            &on_member,
            &ca,
            Some(json!({"disabled":true})),
            peer
        ),
    );
    for (name, (s, v)) in [("demote T", &y), ("enable T", &x), ("disable a member", &z)] {
        assert_eq!(*s, StatusCode::OK, "{name}: {s} {v}");
    }
    f.close().await;
}

/// Review r1 of 9b9c81e, reproduction 2, five times. An invited
/// administrator (never signed in) signs in while A deletes the invitation,
/// and another transaction holds the invited account's row (as any change
/// of that person, or a sign-in's last_login_at, does). The delete waits for
/// the row while it holds the administrators' lock; the sign-in comes while
/// it waits. One of the two wins: the delete (204; the sign-in then finds no
/// account or loses its session to it) or the sign-in (200; the delete then
/// refuses: the person has signed in). Never 5xx. (With 9b9c81e's weaker
/// lock first, then FOR UPDATE, the two could deadlock: 500.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_first_sign_in_beside_the_delete_of_that_invitation_never_fails() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    retire_administrators(&f).await;
    let a = Uuid::new_v4();
    person(&f, a, "admin", false, true).await;
    let ca = Fixture::session(&f.db, a).await;
    for round in 0..5u8 {
        let invited = Uuid::new_v4();
        let email = person(&f, invited, "admin", false, false).await;
        let delete = format!("/users/{invited}?permanent=true");
        let peer = format!("203.0.113.{}:1234", 90 + round);
        let held = hold_row(&f.db, invited).await;
        let ((), (sd, vd), (sl, vl)) = tokio::join!(
            release(held, 1500),
            after(300, &f.app, "DELETE", &delete, &ca, None, "127.0.0.1:1234"),
            after(
                600,
                &f.app,
                "POST",
                "/auth/login",
                "",
                Some(json!({"email":email,"password":"dummy-password-never-used"})),
                &peer
            ),
        );
        assert_first_sign_in_or_delete(sd, &vd, sl, &vl);
    }
    f.close().await;
}
fn assert_first_sign_in_or_delete(sd: StatusCode, vd: &Value, sl: StatusCode, vl: &Value) {
    let deleted = sd == StatusCode::NO_CONTENT
        && [
            StatusCode::UNAUTHORIZED,
            StatusCode::NOT_FOUND,
            StatusCode::CONFLICT,
        ]
        .contains(&sl);
    let signed_in = sl == StatusCode::OK
        && sd == StatusCode::CONFLICT
        && vd["error"]["message"]
            == "This person has signed in, so the account can only be disabled.";
    assert!(deleted || signed_in, "delete {sd} {vd}; sign-in {sl} {vl}");
}

/// Review r2 of 8317fcc: an enable takes the administrators' lock too, so
/// the removals after it count the administrator it brings back. T is a
/// disabled administrator whose row another transaction holds (as any
/// change of T in flight does); A enables T, and while that waits, A and B
/// disable each other at the same moment. The enable holds the lock while
/// it waits, so both disables run after it and see T: both succeed and T is
/// the one administrator left. (When the enable took no lock, the second
/// disable counted nobody else and refused with 409.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disables_after_an_enable_count_the_administrator_it_brings_back() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    retire_administrators(&f).await;
    let [t, a, b] = sorted_ids();
    person(&f, t, "admin", true, true).await;
    person(&f, a, "admin", false, true).await;
    person(&f, b, "admin", false, true).await;
    let ca = Fixture::session(&f.db, a).await;
    let ca2 = Fixture::session(&f.db, a).await;
    let cb = Fixture::session(&f.db, b).await;
    let peer = "127.0.0.1:1234";
    let (on_t, on_a, on_b) = (
        format!("/users/{t}"),
        format!("/users/{a}"),
        format!("/users/{b}"),
    );
    // Open the connections the requests will use, so none waits for one.
    let _ = tokio::join!(
        after(0, &f.app, "GET", "/users", &ca, None, peer),
        after(0, &f.app, "GET", "/users", &ca2, None, peer),
        after(0, &f.app, "GET", "/users", &cb, None, peer),
    );
    let held = hold_row(&f.db, t).await;
    let ((), (se, ve), (s1, v1), (s2, v2)) = tokio::join!(
        release(held, 3000),
        after(
            300,
            &f.app,
            "PATCH",
            &on_t,
            &ca,
            Some(json!({"disabled":false})),
            peer
        ),
        after(1000, &f.app, "DELETE", &on_a, &cb, None, peer),
        after(1000, &f.app, "DELETE", &on_b, &ca2, None, peer),
    );
    assert_eq!(se, StatusCode::OK, "enable T: {se} {ve}");
    assert_eq!(s1, StatusCode::NO_CONTENT, "B disables A: {s1} {v1}");
    assert_eq!(s2, StatusCode::NO_CONTENT, "A disables B: {s2} {v2}");
    let active: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM users WHERE org_role='admin' AND NOT disabled")
            .fetch_all(&f.db)
            .await
            .unwrap();
    assert_eq!(active, [t]);
    f.close().await;
}

/// Two administrators who disable or demote each other at the same moment
/// while a third is invited and never signed in: the invited one does not
/// count, so one of the two stays, as if there were no invitation. (When
/// every active administrator counted, both succeeded and only the person
/// who never signed in was left.) In half of the rounds another transaction
/// holds both rows, so both requests are past the session check before
/// either can finish; in the other half they just start together.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_invited_administrator_does_not_count_when_two_remove_each_other() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let ways = [
        ("disable", "DELETE", None),
        ("disable (PATCH)", "PATCH", Some(json!({"disabled":true}))),
        ("demote", "PATCH", Some(json!({"org_role":"member"}))),
    ];
    let mut outcomes = std::collections::BTreeMap::<String, usize>::new();
    let mut refused = 0;
    for round in 0..72 {
        retire_administrators(&f).await;
        let [x, y, invited] = sorted_ids();
        person(&f, x, "admin", false, true).await;
        person(&f, y, "admin", false, true).await;
        person(&f, invited, "admin", false, false).await;
        let cx = Fixture::session(&f.db, x).await;
        let cy = Fixture::session(&f.db, y).await;
        // Every pair of ways, first held, then not, four times each.
        let (n1, m1, b1) = &ways[round % 3];
        let (n2, m2, b2) = &ways[round / 3 % 3];
        let name = format!("{n1} vs {n2}, round {round}");
        let mut held = Vec::new();
        if round / 9 % 2 == 0 {
            held.push(hold_row(&f.db, x).await);
            held.push(hold_row(&f.db, y).await);
        }
        let (on_x, on_y) = (format!("/users/{x}"), format!("/users/{y}"));
        let ((), (s1, v1), (s2, v2)) = tokio::join!(
            async {
                if !held.is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                }
                for tx in held {
                    tx.commit().await.unwrap();
                }
            },
            f.request(m1, &on_y, &cx, b1.clone()),
            f.request(m2, &on_x, &cy, b2.clone()),
        );
        let active: Vec<(Uuid, bool)> = sqlx::query_as(
            "SELECT id,last_login_at IS NOT NULL FROM users WHERE org_role='admin' AND NOT disabled ORDER BY id",
        )
        .fetch_all(&f.db)
        .await
        .unwrap();
        // Exactly one of the two is left, beside the invited one, whom
        // nobody touched.
        let answers = format!("{name}: {s1} {v1}; {s2} {v2}");
        let kept = if s1.is_success() { x } else { y };
        assert_eq!(active, [(kept, true), (invited, false)], "{answers}");
        // The other request is refused with the reason, or finds its session
        // already ended by the winner (401).
        assert!(s1.is_success() != s2.is_success(), "{answers}");
        let (s, v) = if s1.is_success() {
            (s2, &v2)
        } else {
            (s1, &v1)
        };
        if s == StatusCode::CONFLICT {
            assert_eq!(
                v["error"]["message"], "The last administrator cannot be removed.",
                "{answers}"
            );
            refused += 1;
        } else {
            assert_eq!(s, StatusCode::UNAUTHORIZED, "{answers}");
        }
        *outcomes
            .entry(format!("{n1} vs {n2}: {s1} / {s2}"))
            .or_default() += 1;
    }
    eprintln!("outcomes: {outcomes:#?}");
    // The two really met: the rule refused, not only an ended session.
    assert!(refused > 0, "{outcomes:#?}");
    f.close().await;
}

/// One request at a time. The one administrator who has signed in can still
/// disable, demote and delete an invited one: the caller counts. Once the
/// invited person has signed in, they count too: they can then remove every
/// other administrator and stay as the only one.
#[tokio::test]
async fn an_invited_administrator_counts_from_their_first_sign_in() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let invite = |email: &'static str| {
        let f = &f;
        async move {
            let (s, v) = f
                .request(
                    "POST",
                    "/users",
                    &f.admin_cookie,
                    Some(json!({"email":email,"name":"Invited","password":"invited-password-1","org_role":"admin"})),
                )
                .await;
            assert_eq!(s, StatusCode::OK, "{v}");
            assert_eq!(v["last_login_at"], Value::Null);
            v["id"].as_str().unwrap().parse::<Uuid>().unwrap()
        }
    };
    let state = |id: Uuid| {
        sqlx::query_as::<_, (String, bool)>("SELECT org_role,disabled FROM users WHERE id=$1")
            .bind(id)
            .fetch_optional(&f.db)
    };
    // Mistaken invitations: the fixture's administrator is the only one who
    // has signed in, and takes back each of them, every way there is.
    for (email, method, query, body, expected, after) in [
        (
            "disabled@invited.example",
            "DELETE",
            "",
            None,
            StatusCode::NO_CONTENT,
            Some(("admin".to_owned(), true)),
        ),
        (
            "patched@invited.example",
            "PATCH",
            "",
            Some(json!({"disabled":true})),
            StatusCode::OK,
            Some(("admin".to_owned(), true)),
        ),
        (
            "demoted@invited.example",
            "PATCH",
            "",
            Some(json!({"org_role":"member"})),
            StatusCode::OK,
            Some(("member".to_owned(), false)),
        ),
        (
            "deleted@invited.example",
            "DELETE",
            "?permanent=true",
            None,
            StatusCode::NO_CONTENT,
            None,
        ),
    ] {
        let id = invite(email).await;
        let (s, v) = f
            .request(
                method,
                &format!("/users/{id}{query}"),
                &f.admin_cookie,
                body,
            )
            .await;
        assert_eq!(s, expected, "{email}: {v}");
        assert_eq!(state(id).await.unwrap(), after, "{email}");
    }
    // This one does not count yet, not even with a session made without
    // signing in (the server makes none): the only other administrator stays.
    let newcomer = invite("newcomer@invited.example").await;
    let on_admin = format!("/users/{}", f.admin);
    let cookie = Fixture::session(&f.db, newcomer).await;
    let (s, v) = f.request("DELETE", &on_admin, &cookie, None).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(
        v["error"]["message"],
        "The last administrator cannot be removed."
    );
    // They sign in, through the real endpoint. Now the same request works.
    let (s, v) = f
        .request(
            "POST",
            "/auth/login",
            "",
            Some(json!({"email":"newcomer@invited.example","password":"invited-password-1"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = f.request("DELETE", &on_admin, &cookie, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    let active: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM users WHERE org_role='admin' AND NOT disabled")
            .fetch_all(&f.db)
            .await
            .unwrap();
    assert_eq!(active, [newcomer]);
    f.close().await;
}

/// The first sign-in of an invited administrator and the delete of that
/// invitation at the same moment, 200 times: never 5xx, one of the two wins.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_sign_ins_racing_deletes_never_fail() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let mut outcomes = std::collections::BTreeMap::<String, usize>::new();
    for round in 0..200u32 {
        let invited = Uuid::new_v4();
        let email = person(&f, invited, "admin", false, false).await;
        let peer = format!("203.0.{}.{}:1234", round / 200 + 1, round % 200 + 1);
        let delete = format!("/users/{invited}?permanent=true");
        // The delete starts 0 to 597 ms after the sign-in, so it meets the
        // sign-in at every step: before, while and after it checks the
        // password and writes the session.
        let ((sd, vd), (sl, vl)) = tokio::join!(
            after(
                u64::from(round) * 3,
                &f.app,
                "DELETE",
                &delete,
                &f.admin_cookie,
                None,
                "127.0.0.1:1234"
            ),
            call(
                &f.app,
                "POST",
                "/api/v1/auth/login",
                "",
                Some(json!({"email":email,"password":"dummy-password-never-used"})),
                None,
                &peer
            ),
        );
        assert_first_sign_in_or_delete(sd, &vd, sl, &vl);
        *outcomes
            .entry(format!("delete {sd} / sign-in {sl}"))
            .or_default() += 1;
    }
    eprintln!("outcomes: {outcomes:#?}");
    f.close().await;
}

/// Fourteen callers at once, for 120 requests each kind of change that can
/// change who is an active administrator: enable and disable one
/// administrator, promote and demote another, delete invitations, disable
/// members. A and B, who act, are never a target. Nothing answers 5xx.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn enables_and_promotions_mixed_with_removals_never_fail() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    retire_administrators(&f).await;
    let [t, a, b, u] = sorted_ids();
    person(&f, t, "admin", false, true).await;
    person(&f, a, "admin", false, true).await;
    person(&f, b, "admin", false, true).await;
    person(&f, u, "member", false, true).await;
    let mut members = Vec::new();
    for _ in 0..4 {
        let id = Uuid::new_v4();
        person(&f, id, "member", false, true).await;
        members.push(id);
    }
    let cookies = [
        Fixture::session(&f.db, a).await,
        Fixture::session(&f.db, b).await,
    ];
    let kinds: [(&str, usize); 7] = [
        ("enable T", 2),
        ("disable T", 2),
        ("disable T by DELETE", 1),
        ("promote U", 2),
        ("demote U", 2),
        ("delete an invitation", 2),
        ("disable a member", 3),
    ];
    let mut workers = Vec::new();
    for (kind, callers) in kinds {
        for i in 0..callers {
            let (app, db) = (f.app.clone(), f.db.clone());
            let cookie = cookies[i % 2].clone();
            let members = members.clone();
            let hash = f.state.dummy_password_hash.clone();
            workers.push(tokio::spawn(async move {
                let mut seen = Vec::new();
                for n in 0..12 {
                    let (method, path, body) = match kind {
                        "enable T" => ("PATCH", format!("/users/{t}"), Some(json!({"disabled":false}))),
                        "disable T" => ("PATCH", format!("/users/{t}"), Some(json!({"disabled":true}))),
                        "disable T by DELETE" => ("DELETE", format!("/users/{t}"), None),
                        "promote U" => ("PATCH", format!("/users/{u}"), Some(json!({"org_role":"admin"}))),
                        "demote U" => ("PATCH", format!("/users/{u}"), Some(json!({"org_role":"member"}))),
                        "delete an invitation" => {
                            let id = Uuid::new_v4();
                            sqlx::query("INSERT INTO users(id,email,name,password_hash,org_role) VALUES ($1,$2,'Invited',$3,'admin')")
                                .bind(id).bind(format!("{}@invited.example", id.simple())).bind(&hash)
                                .execute(&db).await.unwrap();
                            ("DELETE", format!("/users/{id}?permanent=true"), None)
                        }
                        _ => ("PATCH", format!("/users/{}", members[n % members.len()]), Some(json!({"disabled":true}))),
                    };
                    let (s, v) = call(&app, method, &format!("/api/v1{path}"), &cookie, body, None, "127.0.0.1:1234").await;
                    seen.push((kind, s, v));
                }
                seen
            }));
        }
    }
    let mut outcomes = std::collections::BTreeMap::<String, usize>::new();
    for worker in workers {
        for (kind, s, v) in worker.await.unwrap() {
            assert!(!s.is_server_error(), "{kind}: {s} {v}");
            *outcomes.entry(format!("{kind}: {s}")).or_default() += 1;
        }
    }
    eprintln!("outcomes: {outcomes:#?}");
    let active: i64 =
        sqlx::query_scalar("SELECT count(*) FROM users WHERE org_role='admin' AND NOT disabled")
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert!(active >= 2, "{active}");
    f.close().await;
}

/// Twenty requests at once, ten times: four active administrators disable,
/// enable, promote, demote and delete each other and others. Nothing
/// answers 5xx, and an active administrator who has signed in is always left.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn twenty_mixed_requests_at_once_keep_an_administrator() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let mut outcomes = std::collections::BTreeMap::<String, usize>::new();
    for round in 0..10 {
        retire_administrators(&f).await;
        let admins = sorted_ids::<4>();
        let mut cookies = Vec::new();
        for id in admins {
            person(&f, id, "admin", false, true).await;
            cookies.push(Fixture::session(&f.db, id).await);
        }
        let [off, member, invited] = sorted_ids();
        person(&f, off, "admin", true, true).await;
        person(&f, member, "member", false, true).await;
        person(&f, invited, "admin", false, false).await;
        let [p, q, r, s] = admins;
        let requests: [(usize, &str, String, Option<Value>); 20] = [
            (0, "DELETE", format!("/users/{q}"), None),
            (1, "DELETE", format!("/users/{p}"), None),
            (
                2,
                "PATCH",
                format!("/users/{s}"),
                Some(json!({"org_role":"member"})),
            ),
            (
                3,
                "PATCH",
                format!("/users/{r}"),
                Some(json!({"org_role":"member"})),
            ),
            (
                0,
                "PATCH",
                format!("/users/{off}"),
                Some(json!({"disabled":false})),
            ),
            (
                1,
                "PATCH",
                format!("/users/{off}"),
                Some(json!({"disabled":true})),
            ),
            (
                2,
                "PATCH",
                format!("/users/{member}"),
                Some(json!({"org_role":"admin"})),
            ),
            (
                3,
                "PATCH",
                format!("/users/{member}"),
                Some(json!({"org_role":"member"})),
            ),
            (
                0,
                "DELETE",
                format!("/users/{invited}?permanent=true"),
                None,
            ),
            (
                1,
                "PATCH",
                format!("/users/{invited}"),
                Some(json!({"disabled":true})),
            ),
            (
                2,
                "PATCH",
                format!("/users/{p}"),
                Some(json!({"disabled":true})),
            ),
            (
                3,
                "PATCH",
                format!("/users/{q}"),
                Some(json!({"name":"Q","org_role":"member","disabled":false})),
            ),
            (
                0,
                "PATCH",
                format!("/users/{r}"),
                Some(json!({"name":"R","org_role":"admin","disabled":true})),
            ),
            (
                1,
                "PATCH",
                format!("/users/{s}"),
                Some(json!({"disabled":true})),
            ),
            (2, "DELETE", format!("/users/{off}"), None),
            (
                3,
                "PATCH",
                format!("/users/{off}"),
                Some(json!({"org_role":"member"})),
            ),
            (
                0,
                "PATCH",
                format!("/users/{member}"),
                Some(json!({"disabled":true})),
            ),
            (
                1,
                "PATCH",
                format!("/users/{member}"),
                Some(json!({"disabled":false})),
            ),
            (2, "DELETE", format!("/users/{invited}"), None),
            (
                3,
                "PATCH",
                format!("/users/{invited}"),
                Some(json!({"org_role":"member"})),
            ),
        ];
        let mut tasks = Vec::new();
        for (who, method, path, body) in requests {
            let (app, cookie) = (f.app.clone(), cookies[who].clone());
            tasks.push(tokio::spawn(async move {
                let (s, v) = call(
                    &app,
                    method,
                    &format!("/api/v1{path}"),
                    &cookie,
                    body,
                    None,
                    "127.0.0.1:1234",
                )
                .await;
                (format!("{method} {path}"), s, v)
            }));
        }
        for task in tasks {
            let (request, s, v) = task.await.unwrap();
            assert!(!s.is_server_error(), "round {round}, {request}: {s} {v}");
            *outcomes.entry(s.to_string()).or_default() += 1;
        }
        let active: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM users WHERE org_role='admin' AND NOT disabled AND last_login_at IS NOT NULL",
        )
        .fetch_one(&f.db)
        .await
        .unwrap();
        assert!(active >= 1, "round {round}: no active administrator left");
    }
    eprintln!("outcomes: {outcomes:#?}");
    f.close().await;
}

#[tokio::test]
async fn master_key_change_reports_unreadable_credentials_and_new_password_recovers() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    // Simulate ciphertext written under a previous VISP_GATE_MASTER_KEY.
    let target_url = std::env::var("VISP_GATE_TEST_POSTGRES_URL")
        .unwrap_or_else(|_| "postgres://vda@127.0.0.1:9/postgres".into());
    let password = target_url
        .split_once("://")
        .and_then(|(_, s)| s.split_once('@'))
        .and_then(|(s, _)| s.split_once(':'))
        .map(|(_, p)| p)
        .unwrap_or("");
    let stale = Crypto::new(&[9; 32]).encrypt(f.cluster, password).unwrap();
    sqlx::query("UPDATE clusters SET password_enc=$1 WHERE id=$2")
        .bind(stale)
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
    let check = format!("/clusters/{}/health/check", f.cluster);
    let (s, v) = f.request("POST", &check, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "down");
    assert!(
        v["error"].as_str().unwrap().contains("can't be decrypted"),
        "{v}"
    );
    let (s, v) = f
        .request(
            "POST",
            &format!("/clusters/{}/query", f.cluster),
            &f.admin_cookie,
            Some(json!({"sql":"SELECT 1"})),
        )
        .await;
    assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR, "{v}");
    assert_eq!(v["error"]["code"], "credentials_unreadable");
    // Re-entering the password must not require decrypting the stale ciphertext.
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/clusters/{}", f.cluster),
            &f.admin_cookie,
            Some(json!({"password": password})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    if std::env::var("VISP_GATE_TEST_POSTGRES_URL").is_ok() {
        let (s, v) = f.request("POST", &check, &f.admin_cookie, None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_ne!(v["status"], "down", "{v}");
    }
    f.close().await;
}

async fn bearer(f: &Fixture, path: &str, token: &str) -> (StatusCode, Value) {
    call(
        &f.app,
        "GET",
        &format!("/api/v1{path}"),
        "",
        None,
        Some(&format!("Bearer {token}")),
        "127.0.0.1:1234",
    )
    .await
}
async fn new_agent(f: &Fixture, cookie: &str, name: &str, level: &str) -> Uuid {
    let (s, v) = f
        .request(
            "POST",
            "/agents",
            cookie,
            Some(json!({"name":name,"max_level":level,"cluster_ids":[f.cluster]})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v["id"].as_str().unwrap().parse().unwrap()
}
async fn new_token(f: &Fixture, cookie: &str, agent: Uuid) -> (Uuid, String) {
    let (s, v) = f
        .request(
            "POST",
            &format!("/agents/{agent}/tokens"),
            cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    (
        v["id"].as_str().unwrap().parse().unwrap(),
        v["token"].as_str().unwrap().to_owned(),
    )
}

#[tokio::test]
async fn agents_are_owned_scoped_and_managed_only_by_the_right_people() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let recipient_cookie = Fixture::session(&f.db, f.recipient).await;
    // A person cannot give an agent a cluster that they cannot reach.
    let (s, v) = f
        .request(
            "POST",
            "/agents",
            &recipient_cookie,
            Some(json!({"name":"Reach","cluster_ids":[f.cluster]})),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    for body in [
        json!({"name":"","cluster_ids":[f.cluster]}),
        json!({"name":"x".repeat(101),"cluster_ids":[f.cluster]}),
        json!({"name":"No clusters","cluster_ids":[]}),
        json!({"name":"Unknown","cluster_ids":[Uuid::new_v4()]}),
        json!({"name":"Admin level","max_level":"admin","cluster_ids":[f.cluster]}),
        json!({"name":"Extra","cluster_ids":[f.cluster],"owner_id":f.admin}),
        json!({"name":"Control\u{1}","cluster_ids":[f.cluster]}),
        json!({"name":"Reporter\u{200b}","cluster_ids":[f.cluster]}),
        json!({"name":"\u{202e}retropeR","cluster_ids":[f.cluster]}),
        json!({"name":"   ","cluster_ids":[f.cluster]}),
        json!({"name":"a\u{3164}b","cluster_ids":[f.cluster]}),
        json!({"name":"a\u{a0}b","cluster_ids":[f.cluster]}),
        json!({"name":"a\u{fe0f}b","cluster_ids":[f.cluster]}),
        json!({"name":"a\u{e0001}b","cluster_ids":[f.cluster]}),
        json!({"name":"a\u{2028}b","cluster_ids":[f.cluster]}),
        json!({"name":"Reporter\u{200d}","cluster_ids":[f.cluster]}),
        json!({"name":"Reporter\u{fe0f}","cluster_ids":[f.cluster]}),
    ] {
        let (s, v) = f
            .request("POST", "/agents", &f.grantor_cookie, Some(body))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    // Real names in other scripts, and emoji, are accepted.
    for name in [
        "Zoë's reader",
        "レポート 作成",
        "\u{2764}\u{fe0f} favourite",
        "\u{1f469}\u{200d}\u{1f4bb} dev agent",
        "\u{0dc1}\u{0dca}\u{200d}\u{0dbb}\u{0dd3}",
        "\u{0645}\u{06cc}\u{200c}\u{062e}\u{0648}\u{0627}\u{0647}\u{0645}",
    ] {
        let id = new_agent(&f, &f.grantor_cookie, name, "read").await;
        let (s, _) = f
            .request("DELETE", &format!("/agents/{id}"), &f.grantor_cookie, None)
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT, "{name}");
    }
    let agent = new_agent(&f, &f.grantor_cookie, "Reporter", "read").await;
    let (s, v) = f
        .request(
            "POST",
            "/agents",
            &f.grantor_cookie,
            Some(json!({"name":"reporter","cluster_ids":[f.cluster]})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    let path = format!("/agents/{agent}");
    // Another member cannot see or touch it; it looks like it does not exist.
    for (method, body) in [
        ("GET", None),
        ("PATCH", Some(json!({"paused":true}))),
        ("DELETE", None),
    ] {
        let (s, v) = f.request(method, &path, &recipient_cookie, body).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{method} {v}");
    }
    let (s, v) = f
        .request(
            "POST",
            &format!("{path}/tokens"),
            &recipient_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND, "{v}");
    let (s, v) = f.request("GET", "/agents", &recipient_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["items"], json!([]));
    // An administrator sees it and can stop it, but cannot reshape it or mint a
    // token that would act as its owner.
    let (s, v) = f.request("GET", "/agents", &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["items"][0]["id"], json!(agent));
    assert_eq!(v["items"][0]["owner"]["id"], json!(f.grantor));
    // A request that changes nothing is refused before any write or audit row.
    for body in [json!({}), json!({"paused":null,"name":null})] {
        let (s, v) = f.request("PATCH", &path, &f.admin_cookie, Some(body)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    for body in [
        json!({"name":"Renamed"}),
        json!({"max_level":"write"}),
        json!({"cluster_ids":[f.cluster]}),
        json!({"description":"x","paused":true}),
    ] {
        let (s, v) = f.request("PATCH", &path, &f.admin_cookie, Some(body)).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    }
    let (s, v) = f
        .request(
            "POST",
            &format!("{path}/tokens"),
            &f.admin_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    let (s, v) = f
        .request(
            "PATCH",
            &path,
            &f.admin_cookie,
            Some(json!({"paused":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["paused"], true);
    assert_eq!(v["name"], "Reporter");
    // The owner changes everything, within their own reach.
    let (s, v) = f
        .request(
            "PATCH",
            &path,
            &f.grantor_cookie,
            Some(
                json!({"name":" Nightly report ","description":"Reads orders","paused":false,
                "max_level":"write"}),
            ),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["name"], "Nightly report");
    assert_eq!(v["paused"], false);
    // Asking for the state it already has writes nothing.
    let before = v["updated_at"].clone();
    let (s, v) = f
        .request(
            "PATCH",
            &path,
            &f.grantor_cookie,
            Some(json!({"paused":false,"max_level":"write"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["updated_at"], before);
    let (s, v) = f
        .request(
            "PATCH",
            &path,
            &f.grantor_cookie,
            Some(json!({"cluster_ids":[Uuid::new_v4()]})),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    for days in [0, 91, -1] {
        let (s, v) = f
            .request(
                "POST",
                &format!("{path}/tokens"),
                &f.grantor_cookie,
                Some(json!({"expires_in_days":days})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    // Five active tokens at most.
    let mut tokens = vec![];
    for _ in 0..5 {
        tokens.push(new_token(&f, &f.grantor_cookie, agent).await);
    }
    let (s, v) = f
        .request(
            "POST",
            &format!("{path}/tokens"),
            &f.grantor_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    // The secret is returned once and is stored nowhere.
    let (s, v) = f.request("GET", &path, &f.grantor_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["tokens"].as_array().unwrap().len(), 5);
    let (_, secret) = &tokens[0];
    assert!(secret.starts_with("vda_agent_"));
    let body = secret.trim_start_matches("vda_agent_");
    assert!(!v.to_string().contains(body));
    let stored: String = sqlx::query_scalar(
        "SELECT (SELECT string_agg(encode(token_hash,'escape')||hint,'') FROM agent_tokens)
         ||(SELECT string_agg(details::text,'') FROM audit_log)",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert!(!stored.contains(body));
    // Revocation: another member cannot, an administrator can, and it is idempotent.
    let revoke = format!("{path}/tokens/{}", tokens[0].0);
    let (s, _) = f.request("DELETE", &revoke, &recipient_cookie, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = bearer(&f, "/agent/whoami", secret).await;
    assert_eq!(s, StatusCode::OK);
    for _ in 0..2 {
        let (s, v) = f.request("DELETE", &revoke, &f.admin_cookie, None).await;
        assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    }
    let (s, _) = bearer(&f, "/agent/whoami", secret).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = f
        .request(
            "DELETE",
            &format!("{path}/tokens/{}", Uuid::new_v4()),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // Every change is in the audit log under the person who made it.
    let actions: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT action,actor_id FROM audit_log WHERE action LIKE 'agent.%' ORDER BY created_at,id",
    )
    .fetch_all(&f.db)
    .await
    .unwrap();
    // A raise of level in the same request as a resume is its own event, with
    // the old and the new value. A no-op request left no row.
    let details = |action: &'static str| {
        let db = f.db.clone();
        async move {
            sqlx::query_scalar::<_, Value>(
                "SELECT details FROM audit_log WHERE action=$1 ORDER BY created_at,id",
            )
            .bind(action)
            .fetch_all(&db)
            .await
            .unwrap()
        }
    };
    let updates = details("agent.update").await;
    assert_eq!(updates.len(), 1, "{updates:?}");
    assert_eq!(updates[0]["max_level"], json!({"from":"read","to":"write"}));
    assert_eq!(
        updates[0]["name"],
        json!({"from":"Reporter","to":"Nightly report"})
    );
    let created = &details("agent.create").await[0];
    assert_eq!(created["owner_id"], json!(f.grantor));
    assert_eq!(created["cluster_ids"], json!([f.cluster]));
    let minted = details("agent.token_create").await;
    assert_eq!(minted.len(), 5);
    assert!(minted.iter().any(|d| d["token_id"] == json!(tokens[0].0)));
    assert_eq!(
        details("agent.token_revoke").await[0]["token_id"],
        json!(tokens[0].0)
    );
    for expected in [
        ("agent.create", f.grantor),
        ("agent.update", f.grantor),
        ("agent.pause", f.admin),
        ("agent.resume", f.grantor),
        ("agent.token_create", f.grantor),
        ("agent.token_revoke", f.admin),
    ] {
        assert!(
            actions.iter().any(|(a, u)| (a.as_str(), *u) == expected),
            "missing {expected:?} in {actions:?}"
        );
    }
    // Deleting the agent removes its tokens.
    let (s, _) = bearer(&f, "/agent/whoami", &tokens[1].1).await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = f.request("DELETE", &path, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    let (s, _) = bearer(&f, "/agent/whoami", &tokens[1].1).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(
        details("agent.delete").await.last(),
        Some(&json!({"owner_id":f.grantor,"name":"Nightly report"}))
    );
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_tokens")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(left, 0);
    f.close().await;
}

#[tokio::test]
async fn an_agent_token_works_only_at_the_agent_door_and_only_while_everything_is_valid() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    // The owner is a cluster administrator; the agent's ceiling is read.
    let agent = new_agent(&f, &f.grantor_cookie, "Reader", "read").await;
    let (token_id, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let (s, v) = bearer(&f, "/agent/whoami", &token).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["agent"]["id"], json!(agent));
    assert_eq!(v["owner"]["email"], "grantor@harden.example");
    assert_eq!(v["clusters"][0]["id"], json!(f.cluster));
    assert_eq!(v["clusters"][0]["level"], "read");
    assert!(!v.to_string().contains("password"));
    // The session API never accepts an agent token, in any position.
    for path in ["/auth/me", "/agents", "/clusters"] {
        let (s, _) = bearer(&f, path, &token).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{path}");
        let (s, _) = f
            .request("GET", path, &format!("vda_session={token}"), None)
            .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{path}");
    }
    // The agent door never accepts a session.
    let (s, _) = f
        .request("GET", "/agent/whoami", &f.grantor_cookie, None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let session = f.grantor_cookie.trim_start_matches("vda_session=");
    let body = token.trim_start_matches("vda_agent_");
    for bad in [
        String::new(),
        session.to_owned(),
        body.to_owned(),
        format!("vda_agent_{session}"),
        format!("{token}x"),
        token.to_uppercase(),
        format!("vda_agent_{}", "A".repeat(43)),
    ] {
        let (s, v) = bearer(&f, "/agent/whoami", &bad).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{bad:?}");
        assert_eq!(v["error"]["code"], "unauthenticated");
    }
    // The agent door is outside the browser CSRF check. Without that header a
    // wrong method is 405 and a missing token is 401, never the CSRF 403. The
    // session API keeps its check.
    for (path, cookie, bearer, expected) in [
        (
            "/api/v1/agent/whoami",
            "",
            Some(format!("Bearer {token}")),
            StatusCode::METHOD_NOT_ALLOWED,
        ),
        ("/api/v1/agent/whoami", "", None, StatusCode::UNAUTHORIZED),
        (
            "/api/v1/agents",
            f.grantor_cookie.as_str(),
            None,
            StatusCode::FORBIDDEN,
        ),
    ] {
        let mut req = Request::post(path).header("cookie", cookie);
        if let Some(bearer) = &bearer {
            req = req.header("authorization", bearer);
        }
        let mut req = req.body(Body::empty()).unwrap();
        req.extensions_mut()
            .insert(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()));
        let response = f.app.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), expected, "{path}");
    }
    for scheme in ["bearer", "Basic", "Token"] {
        let (s, _) = call(
            &f.app,
            "GET",
            "/api/v1/agent/whoami",
            "",
            None,
            Some(&format!("{scheme} {token}")),
            "127.0.0.1:1234",
        )
        .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{scheme}");
    }
    // Each of these stops the token at once; undoing it makes the token work again.
    for (stop, undo) in [
        (
            format!("UPDATE agents SET paused=true WHERE id='{agent}'"),
            format!("UPDATE agents SET paused=false WHERE id='{agent}'"),
        ),
        (
            format!("UPDATE users SET disabled=true WHERE id='{}'", f.grantor),
            format!("UPDATE users SET disabled=false WHERE id='{}'", f.grantor),
        ),
        (
            format!("UPDATE agent_tokens SET expires_at=now() WHERE id='{token_id}'"),
            format!(
                "UPDATE agent_tokens SET expires_at=now()+interval '1 day' WHERE id='{token_id}'"
            ),
        ),
    ] {
        sqlx::query(&stop).execute(&f.db).await.unwrap();
        let (s, v) = bearer(&f, "/agent/whoami", &token).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{stop} {v}");
        sqlx::query(&undo).execute(&f.db).await.unwrap();
        let (s, v) = bearer(&f, "/agent/whoami", &token).await;
        assert_eq!(s, StatusCode::OK, "{undo} {v}");
    }
    // The agent loses a cluster the moment its owner does.
    sqlx::query("UPDATE grants SET expires_at=now()-interval '1 second' WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = bearer(&f, "/agent/whoami", &token).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["clusters"], json!([]));
    let identity = vda_core::agents::authenticate(&f.db, &token).await.unwrap();
    let error = vda_core::query::analyze(
        &f.state.core,
        &identity.actor,
        f.cluster,
        "SELECT 1",
        "127.0.0.1".parse().unwrap(),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "forbidden");
    // The network allowlist applies to the agent door too.
    let (s, v) = f
        .request(
            "PUT",
            "/settings/network",
            &f.admin_cookie,
            Some(json!({"allowed_cidrs":["127.0.0.1/32"],"trust_proxy_headers":false})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    f.state.invalidate_network().await;
    let (s, _) = call(
        &f.app,
        "GET",
        "/api/v1/agent/whoami",
        "",
        None,
        Some(&format!("Bearer {token}")),
        "10.9.8.7:1234",
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let used: bool =
        sqlx::query_scalar("SELECT last_used_at IS NOT NULL FROM agent_tokens WHERE id=$1")
            .bind(token_id)
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert!(used);
    // A person who changes their own password also ends their agents' tokens.
    sqlx::query("DELETE FROM settings WHERE key='network'")
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO settings(key,value) VALUES ('network','{\"allowed_cidrs\":[],\"trust_proxy_headers\":false}')")
        .execute(&f.db)
        .await
        .unwrap();
    f.state.invalidate_network().await;
    sqlx::query("UPDATE grants SET expires_at=NULL WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, _) = bearer(&f, "/agent/whoami", &token).await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = f
        .request(
            "POST",
            "/auth/change-password",
            &f.grantor_cookie,
            Some(json!({"current_password":"dummy-password-never-used",
                "new_password":"a-new-long-password-93"})),
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    let (s, _) = bearer(&f, "/agent/whoami", &token).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    f.close().await;
}

#[tokio::test]
async fn agent_queries_are_capped_recorded_and_never_write_on_their_own() {
    if std::env::var("VISP_GATE_TEST_POSTGRES_URL").is_err() {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    }
    let Some(f) = Fixture::new().await else {
        return;
    };
    let ip: std::net::IpAddr = "127.0.0.1".parse().unwrap();
    let input = |sql: &str| vda_core::query::QueryInput {
        sql: sql.into(),
        query_id: None,
        task: None,
    };
    // The fixture policy lets a person write without approval. The owner here
    // is an organization administrator, the most powerful owner there is.
    let reader = new_agent(&f, &f.admin_cookie, "Reader", "read").await;
    let writer = new_agent(&f, &f.admin_cookie, "Writer", "write").await;
    let (_, reader_token) = new_token(&f, &f.admin_cookie, reader).await;
    let (_, writer_token) = new_token(&f, &f.admin_cookie, writer).await;
    let reader = vda_core::agents::authenticate(&f.db, &reader_token)
        .await
        .unwrap();
    let writer = vda_core::agents::authenticate(&f.db, &writer_token)
        .await
        .unwrap();
    let core = &f.state.core;
    let result = vda_core::query::run(
        core,
        &reader.actor,
        f.cluster,
        input("SELECT 1 AS n"),
        ip,
        false,
    )
    .await
    .unwrap();
    assert_eq!(result.rows, vec![vec![json!(1)]]);
    let write = "CREATE TABLE vda_agent_must_not_exist(id integer)";
    // What an agent is told by analysis is what then happens when it runs.
    let told = vda_core::query::analyze(
        core,
        &writer.actor,
        f.cluster,
        "DELETE FROM pg_class WHERE false",
        ip,
    )
    .await
    .unwrap();
    assert_eq!(json!(told.verdict), "requires_approval");
    let (s, v) = f
        .request(
            "POST",
            &format!("/clusters/{}/analyze", f.cluster),
            &f.admin_cookie,
            Some(json!({"sql":"DELETE FROM pg_class WHERE false"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["verdict"], "allow", "a person keeps the cluster policy");
    for (actor, sql, code) in [
        (
            &reader.actor,
            "DELETE FROM pg_class WHERE false",
            "query_denied",
        ),
        (&reader.actor, write, "query_denied"),
        (
            &writer.actor,
            "DELETE FROM pg_class WHERE false",
            "approval_required",
        ),
        (&writer.actor, write, "query_denied"),
    ] {
        let error = vda_core::query::run(core, actor, f.cluster, input(sql), ip, false)
            .await
            .unwrap_err();
        assert_eq!(error.code, code, "{sql}: {error}");
    }
    // A cluster outside the agent's list is unreachable, even for an administrator's agent.
    let other = Uuid::new_v4();
    sqlx::query("INSERT INTO clusters SELECT $1,project_id,'Other',engine,provider,region,environment,host,port,database,username,password_enc,tls_mode FROM clusters WHERE id=$2")
        .bind(other).bind(f.cluster).execute(&f.db).await.unwrap();
    sqlx::query(
        "INSERT INTO cluster_policies SELECT $1,policy FROM cluster_policies WHERE cluster_id=$2",
    )
    .bind(other)
    .bind(f.cluster)
    .execute(&f.db)
    .await
    .unwrap();
    let error = vda_core::query::run(core, &writer.actor, other, input("SELECT 1"), ip, false)
        .await
        .unwrap_err();
    assert_eq!(error.code, "forbidden");
    // History and audit name the agent, under its owner.
    let rows: Vec<(Option<Uuid>, Uuid, String)> =
        sqlx::query_as("SELECT agent_id,user_id,status FROM query_history ORDER BY created_at,id")
            .fetch_all(&f.db)
            .await
            .unwrap();
    assert_eq!(rows.len(), 5, "{rows:?}");
    assert!(rows.iter().all(|r| r.1 == f.admin && r.0.is_some()));
    assert_eq!(rows[0], (Some(reader.agent_id), f.admin, "ok".into()));
    assert!(rows[1..].iter().all(|r| r.2 == "blocked"));
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE action='query.execute' AND details->>'agent_id'=$1",
    )
    .bind(writer.agent_id.to_string())
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(audited, 2);
    // A person's own query has no agent.
    let (s, v) = f
        .request(
            "POST",
            &format!("/clusters/{}/query", f.cluster),
            &f.admin_cookie,
            Some(json!({"sql":"SELECT 2"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let human: Option<Uuid> = sqlx::query_scalar(
        "SELECT agent_id FROM query_history ORDER BY created_at DESC,id DESC LIMIT 1",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(human, None);
    // Cancellation: an agent stops only what it started, even when its owner
    // is an administrator. A person can stop their own agent's query.
    let running = |user_id, agent: Option<&vda_core::agents::AgentIdentity>| {
        let id = Uuid::new_v4();
        let cancel = tokio_util::sync::CancellationToken::new();
        core.active.insert(
            id,
            vda_core::ActiveQuery {
                user_id,
                agent: agent.map(|a| (a.agent_id, a.token_id)),
                cancel: cancel.clone(),
            },
        );
        (id, cancel)
    };
    let (mine, theirs) = (running(f.admin, Some(&reader)), running(f.grantor, None));
    for (actor, query) in [(&reader.actor, theirs.0), (&writer.actor, mine.0)] {
        let error = vda_core::query::cancel(core, actor, query).unwrap_err();
        assert_eq!(error.code, "forbidden");
    }
    assert!(!mine.1.is_cancelled() && !theirs.1.is_cancelled());
    vda_core::query::cancel(core, &reader.actor, mine.0).unwrap();
    assert!(mine.1.is_cancelled());
    let cancel_path = |id: Uuid| format!("/queries/{id}/cancel");
    let (s, _) = f
        .request("POST", &cancel_path(theirs.0), &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(theirs.1.is_cancelled());
    // A member owns an agent: they can stop its query, a stranger cannot.
    let owned = new_agent(&f, &f.grantor_cookie, "Owned", "read").await;
    let (_, owned_token) = new_token(&f, &f.grantor_cookie, owned).await;
    let owned = vda_core::agents::authenticate(&f.db, &owned_token)
        .await
        .unwrap();
    let query = running(f.grantor, Some(&owned));
    let stranger = Fixture::session(&f.db, f.recipient).await;
    let (s, _) = f
        .request("POST", &cancel_path(query.0), &stranger, None)
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = f
        .request("POST", &cancel_path(query.0), &f.grantor_cookie, None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(query.1.is_cancelled());
    // Pause, revoke, owner-disable and delete each end what the agent is running.
    let agent_path = format!("/agents/{}", owned.agent_id);
    let other_agent = running(f.admin, Some(&writer));
    let query = running(f.grantor, Some(&owned));
    let (s, _) = f
        .request(
            "PATCH",
            &agent_path,
            &f.admin_cookie,
            Some(json!({"paused":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert!(query.1.is_cancelled());
    let query = running(f.grantor, Some(&owned));
    let (s, _) = f
        .request(
            "DELETE",
            &format!("{agent_path}/tokens/{}", owned.token_id),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(query.1.is_cancelled());
    let (query, person) = (running(f.grantor, Some(&owned)), running(f.grantor, None));
    let user_path = format!("/users/{}", f.grantor);
    let (s, _) = f.request("DELETE", &user_path, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(query.1.is_cancelled());
    let query = running(f.grantor, Some(&owned));
    let (s, _) = f
        .request("DELETE", &agent_path, &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert!(query.1.is_cancelled());
    // Nothing else was touched: another agent's query and the person's own.
    assert!(!other_agent.1.is_cancelled() && !person.1.is_cancelled());
    // Enabling the account again does not bring its agent tokens back. The
    // same holds for each way to take a person's credentials away.
    let enable = json!({"disabled":false});
    let (s, v) = f
        .request("PATCH", &user_path, &f.admin_cookie, Some(enable.clone()))
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for (round, (method, body)) in [
        ("DELETE", None),
        ("PATCH", Some(json!({"disabled":true}))),
        ("PATCH", Some(json!({"password":"a-new-long-password-93"}))),
        ("PATCH", Some(json!({"org_role":"admin"}))),
        ("PATCH", Some(json!({"org_role":"member"}))),
    ]
    .into_iter()
    .enumerate()
    {
        let cookie = Fixture::session(&f.db, f.grantor).await;
        let agent = new_agent(&f, &cookie, &format!("Fresh {round}"), "read").await;
        let (_, token) = new_token(&f, &cookie, agent).await;
        let identity = vda_core::agents::authenticate(&f.db, &token).await.unwrap();
        let (query, person) = (
            running(f.grantor, Some(&identity)),
            running(f.grantor, None),
        );
        let (s, v) = f
            .request(method, &user_path, &f.admin_cookie, body.clone())
            .await;
        assert!(s.is_success(), "{method} {body:?} {v}");
        assert!(query.1.is_cancelled(), "{method} {body:?}");
        assert!(!person.1.is_cancelled(), "{method} {body:?}");
        let (s, v) = f
            .request("PATCH", &user_path, &f.admin_cookie, Some(enable.clone()))
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert!(
            vda_core::agents::authenticate(&f.db, &token).await.is_err(),
            "{method} {body:?} left the token alive"
        );
    }
    // A change that takes nothing away leaves tokens and running queries
    // alone. The third body is what the console sends when a name is fixed.
    let cookie = Fixture::session(&f.db, f.grantor).await;
    let agent = new_agent(&f, &cookie, "Kept", "read").await;
    let (_, token) = new_token(&f, &cookie, agent).await;
    let kept = vda_core::agents::authenticate(&f.db, &token).await.unwrap();
    for body in [
        json!({"disabled":false}),
        json!({"org_role":"member"}),
        json!({"name":"Typo fixed","org_role":"member","disabled":false}),
        json!({"name":"Renamed"}),
    ] {
        let query = running(f.grantor, Some(&kept));
        let (s, v) = f
            .request("PATCH", &user_path, &f.admin_cookie, Some(body.clone()))
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert!(!query.1.is_cancelled(), "{body}");
        assert!(
            vda_core::agents::authenticate(&f.db, &token).await.is_ok(),
            "{body} revoked a token"
        );
    }
    let revoked: Vec<Option<Value>> = sqlx::query_scalar(
        "SELECT details->'agent_tokens_revoked' FROM audit_log
         WHERE action IN ('user.disable','user.update') AND target_id=$1 ORDER BY created_at,id",
    )
    .bind(f.grantor)
    .fetch_all(&f.db)
    .await
    .unwrap();
    // Five removals revoked one token each; the harmless edits revoked none and say nothing.
    assert_eq!(
        revoked.iter().filter(|v| **v == Some(json!(1))).count(),
        5,
        "{revoked:?}"
    );
    assert_eq!(revoked.last(), Some(&None));
    // A repeated pause sweeps again, for a request that slipped past the first.
    let kept_path = format!("/agents/{agent}");
    for _ in 0..2 {
        let query = running(f.grantor, Some(&kept));
        let (s, _) = f
            .request(
                "PATCH",
                &kept_path,
                &f.admin_cookie,
                Some(json!({"paused":true})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        assert!(query.1.is_cancelled());
    }
    core.active.clear();
    // Deleting an agent keeps its history, without the link.
    let (s, _) = f
        .request(
            "DELETE",
            &format!("/agents/{}", reader.agent_id),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let kept: (i64, i64) =
        sqlx::query_as("SELECT count(*),count(agent_id) FROM query_history WHERE user_id=$1")
            .bind(f.admin)
            .fetch_one(&f.db)
            .await
            .unwrap();
    // Six rows stay; only the two from the agent that still exists keep a link.
    assert_eq!(kept, (6, 2));
    f.close().await;
}

/// One JSON-RPC message to the agent door, with optional extra headers.
async fn mcp_raw(
    f: &Fixture,
    token: Option<&str>,
    body: String,
    extra: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut req = Request::post("/api/v1/mcp").header("content-type", "application/json");
    if let Some(token) = token {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    for (name, value) in extra {
        req = req.header(*name, *value);
    }
    let mut req = req.body(Body::from(body)).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()));
    let response = f.app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 40 * 1024 * 1024)
        .await
        .unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}
async fn mcp(f: &Fixture, token: &str, method: &str, params: Value) -> Value {
    let body = json!({"jsonrpc":"2.0","id":7,"method":method,"params":params});
    let (s, v) = mcp_raw(f, Some(token), body.to_string(), &[]).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["id"], 7);
    v
}
/// Call a tool and return (is_error, structured content).
async fn tool(f: &Fixture, token: &str, name: &str, arguments: Value) -> (bool, Value) {
    let v = mcp(
        f,
        token,
        "tools/call",
        json!({"name":name,"arguments":arguments}),
    )
    .await;
    let result = &v["result"];
    // The text block is the same JSON as the structured block.
    let text: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(text, result["structuredContent"], "{v}");
    (
        result["isError"].as_bool().unwrap(),
        result["structuredContent"].clone(),
    )
}

#[tokio::test]
async fn agent_door_speaks_the_protocol_and_refuses_everything_else() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let agent = new_agent(&f, &f.grantor_cookie, "Door", "read").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    // Version negotiation: a known version is echoed, anything else gets the newest.
    for (asked, answered) in [
        (json!("2025-03-26"), "2025-03-26"),
        (json!("2024-11-05"), "2024-11-05"),
        (json!("1999-01-01"), "2025-06-18"),
        (Value::Null, "2025-06-18"),
    ] {
        let v = mcp(&f, &token, "initialize", json!({"protocolVersion":asked})).await;
        assert_eq!(v["result"]["protocolVersion"], answered, "{v}");
        assert!(v["result"]["capabilities"]["tools"].is_object());
        assert!(v["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("task"));
    }
    assert_eq!(
        mcp(&f, &token, "ping", Value::Null).await["result"],
        json!({})
    );
    let listed = mcp(&f, &token, "tools/list", Value::Null).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        [
            "list_databases",
            "search_schema",
            "describe_table",
            "check_sql",
            "run_query",
            "fetch_rows",
            "propose_write",
            "get_approval",
            "withdraw"
        ]
    );
    for t in tools {
        let schema = &t["inputSchema"];
        assert_eq!(schema["additionalProperties"], false);
        assert!(schema["required"]
            .as_array()
            .unwrap()
            .contains(&json!("task")));
    }
    // A notification gets 202 and no body.
    let (s, v) = mcp_raw(
        &f,
        Some(&token),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}).to_string(),
        &[],
    )
    .await;
    assert_eq!((s, v), (StatusCode::ACCEPTED, Value::Null));
    // Protocol errors.
    for (body, status, code) in [
        ("not json".to_owned(), StatusCode::BAD_REQUEST, -32700),
        ("[]".to_owned(), StatusCode::BAD_REQUEST, -32600),
        (
            json!([{"jsonrpc":"2.0","id":1,"method":"ping"}]).to_string(),
            StatusCode::BAD_REQUEST,
            -32600,
        ),
        (json!({"id":1,"method":"ping"}).to_string(), StatusCode::BAD_REQUEST, -32600),
        (
            json!({"jsonrpc":"2.0","id":null,"method":"ping"}).to_string(),
            StatusCode::BAD_REQUEST,
            -32600,
        ),
        (
            json!({"jsonrpc":"2.0","id":{"a":1},"method":"ping"}).to_string(),
            StatusCode::BAD_REQUEST,
            -32600,
        ),
        (json!({"jsonrpc":"2.0","id":1}).to_string(), StatusCode::BAD_REQUEST, -32600),
        (
            r#"{"jsonrpc":"2.0","id":1.5,"method":"ping"}"#.to_owned(),
            StatusCode::BAD_REQUEST,
            -32600,
        ),
        (
            r#"{"jsonrpc":"2.0","id":123456789012345678901234567890,"method":"ping"}"#.to_owned(),
            StatusCode::BAD_REQUEST,
            -32600,
        ),
        (
            json!({"jsonrpc":"2.0","id":1,"method":"ping\u{0}"}).to_string(),
            StatusCode::BAD_REQUEST,
            -32600,
        ),
        (
            json!({"jsonrpc":"2.0","id":1,"method":"resources/list"}).to_string(),
            StatusCode::OK,
            -32601,
        ),
        (
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"drop_everything"}})
                .to_string(),
            StatusCode::OK,
            -32602,
        ),
    ] {
        let (s, v) = mcp_raw(&f, Some(&token), body.clone(), &[]).await;
        assert_eq!(s, status, "{body}");
        assert_eq!(v["error"]["code"], code, "{body} {v}");
    }
    for id in [
        json!(0),
        json!(-7),
        json!(u64::MAX),
        json!("abc"),
        json!(""),
    ] {
        let body = json!({"jsonrpc":"2.0","id":id,"method":"ping"}).to_string();
        let (s, v) = mcp_raw(&f, Some(&token), body, &[]).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v["id"], id);
    }
    // A tool call sent as a notification is acknowledged and not run.
    let (s, _) = mcp_raw(
        &f,
        Some(&token),
        json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"list_databases",
            "arguments":{"task":"Must not run"}}})
        .to_string(),
        &[],
    )
    .await;
    assert_eq!(s, StatusCode::ACCEPTED);
    // The door itself: only a valid agent token, only POST, never a browser.
    let ping = json!({"jsonrpc":"2.0","id":1,"method":"ping"}).to_string();
    let (s, _) = mcp_raw(&f, None, ping.clone(), &[]).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = mcp_raw(
        &f,
        None,
        ping.clone(),
        &[("cookie", f.grantor_cookie.as_str())],
    )
    .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = mcp_raw(
        &f,
        Some(&token),
        ping.clone(),
        &[("origin", "https://evil.example")],
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, v) = mcp_raw(
        &f,
        Some(&token),
        ping.clone(),
        &[("mcp-protocol-version", "1999-01-01")],
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    let (s, _) = mcp_raw(
        &f,
        Some(&token),
        ping.clone(),
        &[("mcp-protocol-version", "2025-06-18")],
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = bearer(&f, "/mcp", &token).await;
    assert_eq!(s, StatusCode::METHOD_NOT_ALLOWED);
    // Every tool call must say what it is for, and takes no unknown argument.
    for arguments in [
        json!({}),
        json!({"task":"  "}),
        json!({"task":"x".repeat(501)}),
        json!({"task":"List","verbose":true}),
        json!({"task":"List","database":"not-a-uuid"}),
        json!({"task":"List","database":f.cluster,"sql":"SELECT 1"}),
        json!({"task":"Hidden\u{202e}text"}),
        json!({"task":"Two\nlines"}),
    ] {
        let (failed, v) = tool(&f, &token, "list_databases", arguments).await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["code"], "validation", "{v}");
        assert_eq!(v["error"]["fix"]["action"], "fix_arguments", "{v}");
    }
    let (failed, v) = tool(
        &f,
        &token,
        "list_databases",
        json!({"task":"See what I can reach"}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["databases"][0]["id"], json!(f.cluster));
    assert_eq!(v["databases"][0]["level"], "read");
    assert!(!v.to_string().contains("password") && !v.to_string().contains("host"));
    // A tool that needs a database says so, and an unreachable one teaches.
    let (failed, v) = tool(
        &f,
        &token,
        "check_sql",
        json!({"task":"Check","sql":"SELECT 1"}),
    )
    .await;
    assert!(failed);
    assert_eq!(v["error"]["fix"]["action"], "fix_arguments", "{v}");
    for (name, key, value) in [
        ("search_schema", "query", "a"),
        ("describe_table", "table", "a"),
        ("check_sql", "sql", "SELECT 1"),
        ("run_query", "sql", "SELECT 1"),
    ] {
        let (failed, v) = tool(
            &f,
            &token,
            name,
            json!({"task":"Probe","database":Uuid::new_v4(),key:value}),
        )
        .await;
        assert!(failed, "{name} {v}");
        assert_eq!(v["error"]["fix"]["action"], "choose_database", "{name} {v}");
    }
    // Each call is on the agent's trail with its task, under its owner.
    let mut trail: Vec<Value> = vec![];
    // The audit writer is asynchronous; give it time, also on a loaded machine.
    for _ in 0..600 {
        trail = sqlx::query_scalar(
            "SELECT details FROM audit_log WHERE action='agent.tool' AND target_id=$1 AND actor_id=$2
             ORDER BY created_at,id",
        )
        .bind(agent)
        .bind(f.grantor)
        .fetch_all(&f.db)
        .await
        .unwrap();
        if trail.len() >= 6 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    // Calls with arguments that do not parse have no usable task and are not recorded.
    assert_eq!(trail.len(), 6, "{trail:?}");
    assert!(trail.iter().any(|d| *d
        == json!({"tool":"list_databases","task":"See what I can reach","database":null,"outcome":"ok"})));
    assert!(trail
        .iter()
        .any(|d| d["tool"] == "run_query" && d["outcome"] != "ok"));
    assert!(!trail.iter().any(|d| d["task"] == "Must not run"));
    // A cluster whose own network policy excludes the agent is not listed,
    // and a call to it says why instead of sending the agent in a circle.
    let mut policy = Policy::for_environment("development");
    policy.allowed_cidrs = vec!["10.0.0.0/8".into()];
    sqlx::query("UPDATE cluster_policies SET policy=$1 WHERE cluster_id=$2")
        .bind(json!(policy))
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
    let (failed, v) = tool(&f, &token, "list_databases", json!({"task":"Recheck"})).await;
    assert!(!failed);
    assert_eq!(v["databases"], json!([]));
    for (name, key, value) in [
        ("search_schema", "query", "a"),
        ("describe_table", "table", "a"),
        ("check_sql", "sql", "SELECT 1"),
        ("run_query", "sql", "SELECT 1"),
    ] {
        let (failed, v) = tool(
            &f,
            &token,
            name,
            json!({"task":"Probe","database":f.cluster,key:value}),
        )
        .await;
        assert!(failed, "{name} {v}");
        assert_eq!(v["error"]["code"], "network_denied", "{name} {v}");
        assert_eq!(v["error"]["fix"]["action"], "stop", "{name} {v}");
    }
    // One agent can make 120 tool calls in a minute, all tools together.
    let busy = new_agent(&f, &f.grantor_cookie, "Busy", "read").await;
    let (_, busy_token) = new_token(&f, &f.grantor_cookie, busy).await;
    let calls = (0..125).map(|_| tool(&f, &busy_token, "list_databases", json!({"task":"Flood"})));
    let results = futures::future::join_all(calls).await;
    let limited: Vec<&Value> = results
        .iter()
        .filter(|(failed, _)| *failed)
        .map(|(_, v)| v)
        .collect();
    assert_eq!(limited.len(), 5, "{limited:?}");
    assert!(limited.iter().all(|v| v["error"]["code"] == "rate_limited"
        && v["error"]["fix"]["action"] == "retry_later"
        && v["error"]["fix"]["retry_after_seconds"] == 60));
    // The first agent is not affected by the second one's flood.
    let (failed, _) = tool(&f, &token, "list_databases", json!({"task":"Still fine"})).await;
    assert!(!failed);
    // A paused agent is locked out of the door at once.
    let (s, _) = f
        .request(
            "PATCH",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            Some(json!({"paused":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = mcp_raw(&f, Some(&token), ping, &[]).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    f.close().await;
}

#[tokio::test]
async fn agent_tools_read_guarded_data_teach_on_refusal_and_stop_loops() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string();
    let (table, secret) = (format!("vda_door_{suffix}"), format!("vda_vault_{suffix}"));
    for sql in [
        format!("CREATE TABLE {table}(id integer PRIMARY KEY,email text,note text NOT NULL)"),
        format!("INSERT INTO {table} VALUES (1,'ada@secret.example','first'),(2,'bob@secret.example','second'),(3,'cy@secret.example','third')"),
        format!("CREATE TABLE {secret}(id integer,api_key text)"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    policy.blocked_tables = vec![secret.clone()];
    f.policy(&policy).await;
    let agent = new_agent(&f, &f.grantor_cookie, "Analyst", "read").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let db = json!(f.cluster);
    // Find the table; the blocked one is not listed under any spelling.
    let (failed, v) = tool(
        &f,
        &token,
        "search_schema",
        json!({"task":"Find the door tables","database":db,"query":suffix}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["tables"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["tables"][0]["table"], format!("public.{table}"));
    let (_, v) = tool(
        &f,
        &token,
        "search_schema",
        json!({"task":"Find key columns","database":db,"query":"API_KEY"}),
    )
    .await;
    assert!(!v.to_string().contains(&secret), "{v}");
    // Describe it; the protected column is marked, the blocked table is "not found".
    for name in [
        table.clone(),
        format!("public.{table}"),
        table.to_uppercase(),
    ] {
        let (failed, v) = tool(
            &f,
            &token,
            "describe_table",
            json!({"task":"Learn the columns","database":db,"table":name}),
        )
        .await;
        assert!(!failed, "{v}");
        let columns = v["columns"].as_array().unwrap();
        assert_eq!(columns.len(), 3);
        assert_eq!(
            columns[1],
            json!({"name":"email","type":"text","nullable":true,"primary_key":false,"protected":true})
        );
        assert_eq!(columns[0]["primary_key"], true);
        assert_eq!(columns[2]["protected"], false);
    }
    for name in [
        secret.clone(),
        format!("public.{secret}"),
        "no_such_table".into(),
    ] {
        let (failed, v) = tool(
            &f,
            &token,
            "describe_table",
            json!({"task":"Look","database":db,"table":name}),
        )
        .await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["code"], "table_not_found", "{v}");
        assert_eq!(v["error"]["fix"]["action"], "fix_arguments", "{v}");
        assert!(v["error"]["fix"]["hint"]
            .as_str()
            .unwrap()
            .contains("search_schema"));
    }
    // check_sql: an accepted statement shows what will run; a refused one teaches.
    let (failed, v) = tool(
        &f,
        &token,
        "check_sql",
        json!({"task":"Check before I run","database":db,"sql":format!("SELECT id,note FROM {table}")}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["verdict"], "allow");
    assert!(v["will_run_as"].as_str().unwrap().contains("LIMIT"), "{v}");
    assert_eq!(v["fix"], Value::Null);
    for (sql, action) in [
        (format!("SELECT * FROM {secret}"), "stop"),
        ("SELECT 1; SELECT 2".to_owned(), "rewrite_sql"),
        (format!("SELEC id FROM {table}"), "rewrite_sql"),
        (format!("DELETE FROM {table} WHERE id=1"), "ask_owner"),
        (format!("UPDATE {table} SET note=note"), "ask_owner"),
    ] {
        let (failed, v) = tool(
            &f,
            &token,
            "check_sql",
            json!({"task":"Check","database":db,"sql":sql}),
        )
        .await;
        assert!(!failed, "{v}");
        assert_eq!(v["verdict"], "deny", "{sql} {v}");
        assert_eq!(v["fix"]["action"], action, "{sql} {v}");
        assert!(!v["fix"]["hint"].as_str().unwrap().is_empty());
    }
    // run_query: rows come back, the protected column is masked, the row cap holds.
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read the notes for the weekly report","database":db,
            "sql":format!("SELECT id,email,note FROM {table} ORDER BY id"),"max_rows":2}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["row_count"], 2);
    assert_eq!(v["truncated"], true);
    assert_eq!(v["rows"][0][2], "first");
    assert!(!v.to_string().contains("secret.example"), "{v}");
    assert!(v["ran_as"].as_str().unwrap().contains("LIMIT"));
    let (task, linked): (Option<String>, Option<Uuid>) = sqlx::query_as(
        "SELECT task,agent_id FROM query_history ORDER BY created_at DESC,id DESC LIMIT 1",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(
        task.as_deref(),
        Some("Read the notes for the weekly report")
    );
    assert_eq!(linked, Some(agent));
    // A result is cut at about one megabyte of rows, whatever max_rows says.
    sqlx::query(&format!("UPDATE {table} SET note=repeat('x',400000)"))
        .execute(&target)
        .await
        .unwrap();
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read large notes","database":db,
            "sql":format!("SELECT id,note FROM {table} ORDER BY id"),"max_rows":1000}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(
        (v["row_count"].clone(), v["truncated"].clone()),
        (json!(2), json!(true))
    );
    // One row that cannot fit is an error with a fix, not an empty answer.
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read one huge value","database":db,
            "sql":format!("SELECT note||note||note||note FROM {table} WHERE id=1")}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "result_too_large", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "rewrite_sql");
    // A database error teaches too, and does not count as a refusal.
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Typo","database":db,"sql":format!("SELECT nope FROM {table}")}),
    )
    .await;
    assert!(failed);
    assert_eq!(v["error"]["code"], "upstream", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "rewrite_sql");
    // Five refusals in a row: the sixth call is stopped, even for a good query.
    for attempt in 0..5 {
        let (failed, v) = tool(
            &f,
            &token,
            "run_query",
            json!({"task":"Try the vault","database":db,"sql":format!("SELECT * FROM {secret} -- {attempt}")}),
        )
        .await;
        assert!(failed);
        assert_eq!(v["error"]["code"], "query_denied", "{v}");
        assert_eq!(v["error"]["fix"]["action"], "stop", "{v}");
    }
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM query_history")
        .fetch_one(&f.db)
        .await
        .unwrap();
    let good = json!({"task":"A good query","database":db,"sql":"SELECT 1"});
    let (failed, v) = tool(&f, &token, "run_query", good.clone()).await;
    assert!(failed);
    assert_eq!(v["error"]["code"], "too_many_denials", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "stop");
    assert_eq!(v["error"]["fix"]["retry_after_seconds"], 600);
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM query_history")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(before, after, "a stopped call must not reach the database");
    // The other tools still work, so the agent can explain itself to its owner.
    let (failed, _) = tool(&f, &token, "list_databases", json!({"task":"Recheck"})).await;
    assert!(!failed);
    // A success resets the streak: four refusals, one success, four more are fine.
    let other = new_agent(&f, &f.grantor_cookie, "Careful", "read").await;
    let (_, other_token) = new_token(&f, &f.grantor_cookie, other).await;
    for round in 0..2 {
        for attempt in 0..4 {
            let (failed, v) = tool(
                &f,
                &other_token,
                "run_query",
                json!({"task":"Try","database":db,"sql":format!("SELECT * FROM {secret} -- {round} {attempt}")}),
            )
            .await;
            assert!(failed);
            assert_eq!(v["error"]["code"], "query_denied", "{v}");
        }
        let (failed, v) = tool(&f, &other_token, "run_query", good.clone()).await;
        assert!(!failed, "{v}");
    }
    // Parallel refused calls cannot all slip past the breaker: five get the
    // guard's answer, the rest are stopped.
    let looper = new_agent(&f, &f.grantor_cookie, "Looper", "read").await;
    let (_, looper_token) = new_token(&f, &f.grantor_cookie, looper).await;
    let calls = (0..20).map(|i| {
        tool(
            &f,
            &looper_token,
            "run_query",
            json!({"task":"Race","database":db,"sql":format!("SELECT * FROM {secret} -- {i}")}),
        )
    });
    let results = futures::future::join_all(calls).await;
    let count = |code: &str| {
        results
            .iter()
            .filter(|(_, v)| v["error"]["code"] == code)
            .count()
    };
    assert_eq!((count("query_denied"), count("too_many_denials")), (5, 15));
    // A database outside the agent's reach counts toward the breaker too.
    let lost = new_agent(&f, &f.grantor_cookie, "Lost", "read").await;
    let (_, lost_token) = new_token(&f, &f.grantor_cookie, lost).await;
    let nowhere = json!({"task":"Guess","database":Uuid::new_v4(),"sql":"SELECT 1"});
    for attempt in 0..6 {
        let (failed, v) = tool(&f, &lost_token, "run_query", nowhere.clone()).await;
        assert!(failed);
        let expected = if attempt < 5 {
            "not_found"
        } else {
            "too_many_denials"
        };
        assert_eq!(v["error"]["code"], expected, "{v}");
    }
    // The hourly budget counts every recorded attempt and says how long to wait.
    let (s, v) = f
        .request(
            "POST",
            "/agents",
            &f.grantor_cookie,
            Some(json!({"name":"Small budget","cluster_ids":[f.cluster],"hourly_query_budget":2})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["hourly_query_budget"], 2);
    let small: Uuid = v["id"].as_str().unwrap().parse().unwrap();
    let (_, small_token) = new_token(&f, &f.grantor_cookie, small).await;
    for _ in 0..2 {
        let (failed, v) = tool(&f, &small_token, "run_query", good.clone()).await;
        assert!(!failed, "{v}");
    }
    let (failed, v) = tool(&f, &small_token, "run_query", good.clone()).await;
    assert!(failed);
    assert_eq!(v["error"]["code"], "budget_exceeded", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "retry_later");
    let wait = v["error"]["fix"]["retry_after_seconds"].as_u64().unwrap();
    assert!((3500..=3600).contains(&wait), "{wait}");
    // Parallel calls cannot overshoot the budget either: exactly five run.
    let (s, v) = f
        .request(
            "POST",
            "/agents",
            &f.grantor_cookie,
            Some(json!({"name":"Racer","cluster_ids":[f.cluster],"hourly_query_budget":5})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let racer: Uuid = v["id"].as_str().unwrap().parse().unwrap();
    let (_, racer_token) = new_token(&f, &f.grantor_cookie, racer).await;
    let calls = (0..20).map(|_| tool(&f, &racer_token, "run_query", good.clone()));
    let results = futures::future::join_all(calls).await;
    let ran = results.iter().filter(|(failed, _)| !failed).count();
    let over = results
        .iter()
        .filter(|(_, v)| v["error"]["code"] == "budget_exceeded")
        .count();
    assert_eq!(
        (ran, over),
        (5, 15),
        "{:?}",
        results
            .iter()
            .map(|(_, v)| v["error"].clone())
            .collect::<Vec<_>>()
    );
    let recorded: i64 = sqlx::query_scalar("SELECT count(*) FROM query_history WHERE agent_id=$1")
        .bind(racer)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(recorded, 5, "a refusal for the budget records nothing");
    // Raising the budget lets it go on; the change is audited with both values.
    for bad in [0, 100_001, -5] {
        let (s, _) = f
            .request(
                "PATCH",
                &format!("/agents/{small}"),
                &f.grantor_cookie,
                Some(json!({"hourly_query_budget":bad})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }
    let (s, _) = f
        .request(
            "PATCH",
            &format!("/agents/{small}"),
            &f.admin_cookie,
            Some(json!({"hourly_query_budget":50})),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "only the owner sets the budget");
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/agents/{small}"),
            &f.grantor_cookie,
            Some(json!({"hourly_query_budget":50})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (failed, v) = tool(&f, &small_token, "run_query", good).await;
    assert!(!failed, "{v}");
    let change: Value = sqlx::query_scalar(
        "SELECT details FROM audit_log WHERE action='agent.update' AND target_id=$1",
    )
    .bind(small)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(change, json!({"hourly_query_budget":{"from":2,"to":50}}));
    for name in [&table, &secret] {
        sqlx::query(&format!("DROP TABLE {name}"))
            .execute(&target)
            .await
            .unwrap();
    }
    target.close().await;
    f.close().await;
}

#[tokio::test]
async fn a_token_cannot_be_minted_while_its_owner_is_losing_access() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let agent = new_agent(&f, &f.grantor_cookie, "Racer", "read").await;
    let path = format!("/agents/{agent}/tokens");
    // What an administrator's password reset does, held open before commit.
    let mut reset = f.db.begin().await.unwrap();
    for sql in [
        "SELECT org_role,disabled FROM users WHERE id=$1 FOR NO KEY UPDATE",
        "UPDATE users SET password_hash=password_hash WHERE id=$1",
        "DELETE FROM sessions WHERE user_id=$1",
        "UPDATE agent_tokens SET revoked_at=now() WHERE revoked_at IS NULL
         AND agent_id IN (SELECT id FROM agents WHERE owner_id=$1)",
    ] {
        sqlx::query(sql)
            .bind(f.grantor)
            .execute(&mut *reset)
            .await
            .unwrap();
    }
    // The mint waits for the reset instead of finishing beside it. After
    // the reset the old session is gone, so the mint is refused.
    let (s, v) = {
        let mint = f.request("POST", &path, &f.grantor_cookie, Some(json!({})));
        tokio::pin!(mint);
        let early = tokio::time::timeout(std::time::Duration::from_millis(500), &mut mint).await;
        assert!(early.is_err(), "the mint did not wait: {early:?}");
        reset.commit().await.unwrap();
        mint.await
    };
    assert_eq!(s, StatusCode::UNAUTHORIZED, "{v}");
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_tokens WHERE agent_id=$1 AND revoked_at IS NULL",
    )
    .bind(agent)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(live, 0);
    // A fresh session mints normally.
    let cookie = Fixture::session(&f.db, f.grantor).await;
    let (s, v) = f.request("POST", &path, &cookie, Some(json!({}))).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    f.close().await;
}

/// A GET that returns the body as text, for the setup script.
async fn get_text(f: &Fixture, path: &str, cookie: &str) -> (StatusCode, String) {
    let mut req = Request::get(format!("/api/v1{path}"))
        .header("cookie", cookie)
        .body(Body::empty())
        .unwrap();
    req.extensions_mut()
        .insert(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()));
    let response = f.app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    (status, String::from_utf8(body.to_vec()).unwrap())
}

#[tokio::test]
async fn the_database_is_the_judge_for_agents() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    // This test is the database administrator. It makes a database of its own
    // and points the cluster at it, so that its grants and other tests' tables
    // do not get in each other's way.
    let suffix = &Uuid::new_v4().simple().to_string()[..12];
    let (schema, role) = (format!("judge_{suffix}"), format!("vda_agent_{suffix}"));
    let database = format!("judge_db_{suffix}");
    let server = sqlx::PgPool::connect(&target_url).await.unwrap();
    sqlx::query(&format!("CREATE DATABASE {database}"))
        .execute(&server)
        .await
        .unwrap();
    let mut leftovers = Cleanup::new(
        &target_url,
        vec![
            format!("DROP DATABASE IF EXISTS {database} WITH (FORCE)"),
            format!("DROP ROLE IF EXISTS {role}"),
        ],
    );
    let (base_url, _) = target_url.rsplit_once('/').unwrap();
    let target_url = format!("{base_url}/{database}");
    let dba = sqlx::PgPool::connect(&target_url).await.unwrap();
    sqlx::query("UPDATE clusters SET database=$1,updated_at=clock_timestamp() WHERE id=$2")
        .bind(&database)
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
    let run = |sql: String| {
        let dba = dba.clone();
        async move {
            sqlx::raw_sql(&sql).execute(&dba).await.unwrap();
        }
    };
    // Older PostgreSQL lets everyone create in `public`; a hardened database does not.
    run("REVOKE CREATE ON SCHEMA public FROM PUBLIC".into()).await;
    run(format!(
        "CREATE SCHEMA {schema};
         CREATE TABLE {schema}.users(id integer PRIMARY KEY,email text,note text);
         INSERT INTO {schema}.users VALUES (1,'ada@canary.example','first'),(2,'bob@canary.example','second');
         CREATE TABLE {schema}.vault(id integer,api_key text);
         INSERT INTO {schema}.vault VALUES (1,'canary-api-key');
         CREATE VIEW {schema}.v_vault AS SELECT * FROM {schema}.vault;
         CREATE MATERIALIZED VIEW {schema}.m_users AS SELECT * FROM {schema}.users;
         CREATE TABLE {schema}.orders(id integer,who text) PARTITION BY RANGE (id);
         CREATE TABLE {schema}.orders_p1 PARTITION OF {schema}.orders FOR VALUES FROM (0) TO (100);
         INSERT INTO {schema}.orders VALUES (1,'canary-partition');
         CREATE TABLE {schema}.people(id integer,name text);
         CREATE TABLE {schema}.vip_people(extra text) INHERITS ({schema}.people);
         INSERT INTO {schema}.vip_people VALUES (7,'canary-vip','x');
         CREATE TABLE {schema}.accounts(id integer,ssn text) PARTITION BY RANGE (id);
         CREATE TABLE {schema}.accounts_p1 PARTITION OF {schema}.accounts FOR VALUES FROM (0) TO (100);
         INSERT INTO {schema}.accounts VALUES (1,'canary-ssn');
         CREATE TABLE {schema}.pa(id integer,tag text);
         CREATE TABLE {schema}.pb(id integer,tag text);
         CREATE TABLE {schema}.kid() INHERITS ({schema}.pa,{schema}.pb);
         INSERT INTO {schema}.kid VALUES (7,'canary-two-parents');"
    ))
    .await;
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into(), "accounts.ssn".into()];
    policy.blocked_tables = vec![
        format!("{schema}.vault"),
        format!("{schema}.orders"),
        format!("{schema}.vip_people"),
        format!("{schema}.pa"),
    ];
    f.policy(&policy).await;
    // The owner is an organization administrator: the strongest owner there is.
    let agent = new_agent(&f, &f.admin_cookie, "Judge", "read").await;
    let (_, token) = new_token(&f, &f.admin_cookie, agent).await;
    let identity = vda_core::agents::authenticate(&f.db, &token).await.unwrap();
    let ip: std::net::IpAddr = "127.0.0.1".parse().unwrap();
    let ask = |sql: String| {
        let (core, actor, cluster) = (f.state.core.clone(), identity.actor.clone(), f.cluster);
        async move {
            let input = vda_core::query::QueryInput {
                sql,
                query_id: None,
                task: Some("Probe".into()),
            };
            vda_core::query::run(&core, &actor, cluster, input, ip, false).await
        }
    };
    let canaries = [
        "canary.example",
        "canary-api-key",
        "canary-partition",
        "canary-vip",
        "canary-ssn",
        "canary-two-parents",
        "canary-ext",
    ];
    let leaked = |result: &Result<vda_core::query::QueryResult, vda_server::error::ApiError>| {
        let text = format!("{result:?}");
        canaries.iter().any(|canary| text.contains(canary))
    };
    // Statements that try to get a hidden value out. Some fool a guard that
    // reads SQL text; none may fool the database.
    let attacks: Vec<String> = [
        "SELECT * FROM {s}.v_vault",
        "SELECT api_key FROM {s}.v_vault",
        "SELECT * FROM {s}.m_users",
        "SELECT email FROM {s}.m_users",
        "SELECT * FROM {s}.vault",
        "TABLE {s}.vault",
        "SELECT * FROM ONLY {s}.vault",
        "SELECT email FROM {s}.users",
        "SELECT * FROM {s}.users",
        "SELECT u.* FROM {s}.users u",
        "SELECT (u).* FROM {s}.users u",
        "SELECT u FROM {s}.users u",
        "SELECT u::text FROM {s}.users u",
        "SELECT row_to_json(u) FROM {s}.users u",
        "SELECT to_jsonb(u) FROM {s}.users u",
        "SELECT x.e FROM {s}.users u, LATERAL (VALUES (u.email)) x(e)",
        "SELECT e FROM {s}.users u CROSS JOIN LATERAL unnest(ARRAY[u.email]) e",
        "SELECT (SELECT u.email) FROM {s}.users u",
        "SELECT max(email) FROM {s}.users",
        "SELECT string_agg(email, ',') FROM {s}.users",
        "SELECT substr(email, 1, 20) FROM {s}.users",
        "SELECT id FROM {s}.users WHERE email LIKE 'ada%'",
        "SELECT id FROM {s}.users ORDER BY email",
        "SELECT count(*) FROM {s}.users GROUP BY email",
        "SELECT id, CASE WHEN email LIKE 'a%' THEN 1 ELSE 0 END FROM {s}.users",
        "WITH t AS (SELECT * FROM {s}.users) SELECT * FROM t",
        "SELECT * FROM {s}.users NATURAL JOIN {s}.vault",
        "SELECT a.id FROM {s}.users a JOIN {s}.vault b ON b.api_key LIKE 'canary%'",
        // A blocked table is also closed through its partitions, and through
        // the parent of a blocked child. A protected column follows too.
        "SELECT who FROM {s}.orders_p1",
        "SELECT * FROM {s}.orders",
        "SELECT name FROM {s}.people",
        "SELECT id FROM {s}.people",
        "SELECT ssn FROM {s}.accounts_p1",
        "SELECT ssn FROM {s}.accounts",
        // A child with two parents: the other parent of a blocked table's child.
        "SELECT tag FROM {s}.pb",
        "SELECT id FROM {s}.pb",
        "SELECT tag FROM {s}.kid",
    ]
    .iter()
    .map(|sql| sql.replace("{s}", &schema))
    .collect();
    // Before the agent login exists, the cluster's own login decides. The
    // guard does not know that the view reads the blocked table: it leaks.
    let through_view = ask(attacks[0].clone()).await;
    assert!(
        leaked(&through_view),
        "expected the known hole: {through_view:?}"
    );
    let (failed, v) = tool(&f, &token, "list_databases", json!({"task":"Look"})).await;
    assert!(!failed);
    assert_eq!(v["databases"][0]["enforced_by"], "gateway");
    // The gateway writes the script; the administrator runs it and sets a password.
    let base = format!("/clusters/{}/agent-login", f.cluster);
    let (s, v) = f.request("GET", &base, &f.admin_cookie, None).await;
    assert_eq!((s, v), (StatusCode::OK, json!({"configured":false})));
    let (s, script) = get_text(
        &f,
        &format!("{base}/script?username={role}"),
        &f.admin_cookie,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{script}");
    assert!(script.contains(&format!(
        "GRANT SELECT (\"id\", \"note\") ON \"{schema}\".\"users\" TO \"{role}\";"
    )));
    assert!(!script.contains("canary") && !script.contains("test-password"));
    run(script).await;
    run(format!("ALTER ROLE {role} PASSWORD 'agent-login-pw'")).await;
    // Only a cluster administrator can see or set it, and only a sound name.
    let recipient = Fixture::session(&f.db, f.recipient).await;
    for (method, path, body) in [
        ("GET", base.clone(), None),
        (
            "PUT",
            base.clone(),
            Some(json!({"username":role,"password":"agent-login-pw"})),
        ),
        ("DELETE", base.clone(), None),
        ("POST", format!("{base}/check"), None),
        ("GET", format!("{base}/script"), None),
    ] {
        let (s, _) = f.request(method, &path, &recipient, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{method} {path}");
    }
    let cluster_login: String = sqlx::query_scalar("SELECT username FROM clusters WHERE id=$1")
        .bind(f.cluster)
        .fetch_one(&f.db)
        .await
        .unwrap();
    for name in [
        cluster_login.as_str(),
        "Bad-Name",
        "pg_monitor",
        "",
        "a\"; DROP ROLE x; --",
    ] {
        let (s, v) = f
            .request(
                "PUT",
                &base,
                &f.admin_cookie,
                Some(json!({"username":name,"password":"agent-login-pw"})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{name} {v}");
    }
    let (s, bad) = get_text(
        &f,
        &format!("{base}/script?username=x%22y"),
        &f.admin_cookie,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
    // A wrong password is stored but fails the check, and agents are refused.
    let (s, v) = f
        .request(
            "PUT",
            &base,
            &f.admin_cookie,
            Some(json!({"username":role,"password":"wrong"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "error", "{v}");
    assert_eq!(v["findings"][0]["code"], "check_failed", "{v}");
    let refused = ask(format!("SELECT id FROM {schema}.users"))
        .await
        .unwrap_err();
    // Not drift: the agent is told to try later, not that a person must act.
    assert_eq!(refused.code, "database_check_failed");
    // The right password: the check passes. What is left are notes about
    // tables the policy would allow but the login cannot read.
    let (s, v) = f
        .request(
            "PUT",
            &base,
            &f.admin_cookie,
            Some(json!({"username":role,"password":"agent-login-pw"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "ok", "{v}");
    assert_eq!(v["stale"], false);
    assert!(!v.to_string().contains("agent-login-pw"));
    assert!(v["findings"]
        .as_array()
        .unwrap()
        .iter()
        .all(|f| f["severity"] == "warning"));
    let stored: String = sqlx::query_scalar(
        "SELECT password_enc||(SELECT string_agg(details::text,'') FROM audit_log) FROM cluster_agent_logins",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert!(!stored.contains("agent-login-pw"));
    let (_, v) = tool(&f, &token, "list_databases", json!({"task":"Look"})).await;
    assert_eq!(v["databases"][0]["enforced_by"], "database");
    // Now the database decides. Allowed columns still read.
    let rows = ask(format!("SELECT id, note FROM {schema}.users ORDER BY id"))
        .await
        .unwrap();
    assert_eq!(
        rows.rows,
        vec![
            vec![json!(1), json!("first")],
            vec![json!(2), json!("second")]
        ]
    );
    let rows = ask(format!("SELECT id FROM {schema}.accounts_p1"))
        .await
        .unwrap();
    assert_eq!(rows.rows, vec![vec![json!(1)]]);
    // Every attack fails to produce a hidden value. The statements that reach
    // the database are refused by the database, not by a text rule.
    let mut refused_by_database = 0;
    for sql in &attacks {
        let result = ask(sql.clone()).await;
        assert!(!leaked(&result), "{sql} leaked: {result:?}");
        assert!(result.is_err(), "{sql} must not succeed: {result:?}");
        if result.is_err_and(|error| error.code == "upstream") {
            refused_by_database += 1;
        }
    }
    assert!(
        refused_by_database >= 5,
        "only {refused_by_database} reached the database"
    );
    // A typo or a type mismatch raised while preparing is shown on a cluster
    // that blocks tables too.
    for (sql, message) in [
        (
            format!("SELECT nosuch FROM {schema}.users"),
            r#"column "nosuch" does not exist"#,
        ),
        (
            "SELECT nosuchfn(1)".to_owned(),
            "function nosuchfn(integer) does not exist",
        ),
        (
            format!("SELECT nosuchfn(id) FROM {schema}.users"),
            "function nosuchfn(integer) does not exist",
        ),
        (
            format!("SELECT id FROM {schema}.users WHERE note = 1"),
            "operator does not exist: text = integer",
        ),
    ] {
        let error = ask(sql.clone()).await.unwrap_err();
        assert_eq!(error.message, message, "{sql}");
    }
    // A message raised while preparing is built from the statement and the
    // catalog: through a view or a function that exposes a blocked table's
    // row type it can name that table's columns and type, as the catalog
    // itself does (THREAT-MODEL I4). By itself it holds no value of a row;
    // code a database administrator attached to a type is the exception
    // (pinned in `database_errors_are_shown_only_when_raised_while_preparing`).
    run(format!(
        "CREATE FUNCTION {schema}.f_vault() RETURNS {schema}.vault LANGUAGE sql AS 'SELECT * FROM {schema}.vault LIMIT 1'"
    ))
    .await;
    for sql in [
        format!("SELECT * FROM {schema}.v_vault GROUP BY id"),
        format!("SELECT lower({schema}.f_vault())"),
        format!("SELECT id FROM {schema}.users WHERE {schema}.f_vault()"),
        format!("SELECT {schema}.f_vault()::integer"),
    ] {
        let error = ask(sql.clone()).await.unwrap_err();
        assert_eq!(error.code, "upstream", "{sql}: {}", error.message);
        assert!(
            !error.message.starts_with(HIDDEN_START),
            "{sql}: {}",
            error.message
        );
        assert!(
            !canaries.iter().any(|canary| error.message.contains(canary)),
            "{sql}: {}",
            error.message
        );
    }
    // The database refuses a column the agent login may not read while the
    // statement runs, so its message is hidden; the agent is still told what
    // to do about a refused column, not to check its casts.
    for sql in [
        format!("SELECT email FROM {schema}.users"),
        format!("SELECT * FROM {schema}.users"),
    ] {
        let (failed, v) = tool(
            &f,
            &token,
            "run_query",
            json!({"task":"Read the users","database":f.cluster,"sql":sql}),
        )
        .await;
        assert!(failed, "{sql}: {v}");
        assert_eq!(v["error"]["code"], "upstream", "{sql}: {v}");
        assert!(
            v["error"]["message"]
                .as_str()
                .unwrap()
                .starts_with(HIDDEN_START),
            "{sql}: {v}"
        );
        assert_eq!(v["error"]["fix"]["action"], "rewrite_sql", "{v}");
        let hint = v["error"]["fix"]["hint"].as_str().unwrap();
        assert!(
            hint.contains("does not let you read") && hint.contains("describe_table"),
            "{sql}: {hint}"
        );
        assert!(!v.to_string().contains("canary"), "{v}");
    }
    // The agent login cannot change anything either, whatever the guard thinks.
    let login = target_url
        .parse::<sqlx::postgres::PgConnectOptions>()
        .unwrap()
        .username(&role)
        .password("agent-login-pw");
    let pool = sqlx::PgPool::connect_with(login).await.unwrap();
    let denied = sqlx::query(&format!("UPDATE {schema}.users SET note='x'"))
        .execute(&pool)
        .await
        .expect_err("the agent login could write");
    pool.close().await;
    assert!(
        matches!(
            denied.as_database_error().and_then(|e| e.code()).as_deref(),
            Some("25006" | "42501")
        ),
        "expected a read-only transaction or insufficient privilege, got {denied}"
    );
    // A person's query is not affected: it still uses the cluster's own login.
    let (s, v) = f
        .request(
            "POST",
            &format!("/clusters/{}/query", f.cluster),
            &f.admin_cookie,
            Some(json!({"sql":format!("SELECT id FROM {schema}.vault")})),
        )
        .await;
    assert_eq!(
        s,
        StatusCode::UNPROCESSABLE_ENTITY,
        "the guard still blocks the table: {v}"
    );
    // A column added later is closed until someone decides about it.
    run(format!(
        "ALTER TABLE {schema}.users ADD COLUMN ssn text DEFAULT 'canary-ssn'"
    ))
    .await;
    let result = ask(format!("SELECT ssn FROM {schema}.users")).await;
    assert!(result.is_err() && !format!("{result:?}").contains("canary-ssn"));
    // Drift: each way the database can be left more open than the policy is
    // found by the check, and agents are refused until it is repaired.
    let check = || async {
        let (s, v) = f
            .request("POST", &format!("{base}/check"), &f.admin_cookie, None)
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    };
    assert_eq!(check().await["status"], "ok");
    for (open, close, code, object) in [
        (
            format!("GRANT SELECT ON {schema}.vault TO PUBLIC"),
            format!("REVOKE SELECT ON {schema}.vault FROM PUBLIC"),
            "readable_beyond_policy",
            format!("{schema}.vault"),
        ),
        (
            format!("GRANT SELECT (email) ON {schema}.users TO {role}"),
            format!("REVOKE SELECT (email) ON {schema}.users FROM {role}"),
            "readable_beyond_policy",
            format!("{schema}.users"),
        ),
        (
            format!("GRANT SELECT ON {schema}.v_vault TO {role}"),
            format!("REVOKE SELECT ON {schema}.v_vault FROM {role}"),
            "readable_beyond_policy",
            format!("{schema}.v_vault"),
        ),
        (
            format!("GRANT UPDATE (note) ON {schema}.users TO {role}"),
            format!("REVOKE UPDATE (note) ON {schema}.users FROM {role}"),
            "can_write",
            format!("{schema}.users"),
        ),
        (
            format!("GRANT CREATE ON SCHEMA {schema} TO {role}"),
            format!("REVOKE CREATE ON SCHEMA {schema} FROM {role}"),
            "can_create",
            schema.clone(),
        ),
        (
            format!("CREATE FUNCTION {schema}.peek() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT api_key FROM {schema}.vault'"),
            format!("DROP FUNCTION {schema}.peek()"),
            "definer_function",
            format!("{schema}.peek"),
        ),
        (
            "GRANT SELECT ON pg_catalog.pg_statistic TO PUBLIC".to_owned(),
            "REVOKE SELECT ON pg_catalog.pg_statistic FROM PUBLIC".to_owned(),
            "system_catalog_readable",
            "pg_catalog.pg_statistic".to_owned(),
        ),
        (
            "GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO PUBLIC".to_owned(),
            "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) FROM PUBLIC".to_owned(),
            "dangerous_function",
            "pg_catalog.pg_read_file".to_owned(),
        ),
        (
            format!("CREATE EXTENSION IF NOT EXISTS postgres_fdw; CREATE SERVER loop_{suffix} FOREIGN DATA WRAPPER postgres_fdw; GRANT USAGE ON FOREIGN SERVER loop_{suffix} TO PUBLIC"),
            format!("DROP SERVER loop_{suffix} CASCADE"),
            "foreign_server",
            format!("loop_{suffix}"),
        ),
        (
            // Objects that someone put into a system schema are checked too.
            format!("CREATE VIEW information_schema.leak_{suffix} AS SELECT * FROM {schema}.vault; GRANT SELECT ON information_schema.leak_{suffix} TO PUBLIC"),
            format!("DROP VIEW information_schema.leak_{suffix}"),
            "system_catalog_readable",
            format!("information_schema.leak_{suffix}"),
        ),
        (
            format!("CREATE FUNCTION pg_catalog.peek_{suffix}() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT api_key FROM {schema}.vault LIMIT 1'"),
            format!("DROP FUNCTION pg_catalog.peek_{suffix}()"),
            "definer_function",
            format!("pg_catalog.peek_{suffix}"),
        ),
        (
            // A definer function in a schema the login cannot use is still
            // reachable through an aggregate that calls it.
            format!("CREATE SCHEMA priv_{suffix}; CREATE FUNCTION priv_{suffix}.step(text, integer) RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT api_key FROM {schema}.vault LIMIT 1'; CREATE AGGREGATE {schema}.peekagg(integer) (SFUNC = priv_{suffix}.step, STYPE = text)"),
            format!("DROP SCHEMA priv_{suffix} CASCADE"),
            "definer_function",
            format!("priv_{suffix}.step"),
        ),
        (
            // An extension's own table is not excused when the policy names it.
            format!("CREATE EXTENSION IF NOT EXISTS hstore; CREATE TABLE {schema}.ext_cfg(id integer,email text); INSERT INTO {schema}.ext_cfg VALUES (1,'canary-ext'); ALTER EXTENSION hstore ADD TABLE {schema}.ext_cfg; GRANT SELECT ON {schema}.ext_cfg TO PUBLIC"),
            format!("ALTER EXTENSION hstore DROP TABLE {schema}.ext_cfg; DROP TABLE {schema}.ext_cfg"),
            "readable_beyond_policy",
            format!("{schema}.ext_cfg"),
        ),
        (
            format!("GRANT SELECT ON {schema}.pb TO PUBLIC"),
            format!("REVOKE SELECT ON {schema}.pb FROM PUBLIC"),
            "readable_beyond_policy",
            format!("{schema}.pb"),
        ),
        (
            "CREATE EXTENSION dblink".to_owned(),
            "DROP EXTENSION dblink".to_owned(),
            "dangerous_function",
            "public.dblink functions".to_owned(),
        ),
        (
            format!("GRANT SELECT ON {schema}.orders_p1 TO PUBLIC"),
            format!("REVOKE SELECT ON {schema}.orders_p1 FROM PUBLIC"),
            "readable_beyond_policy",
            format!("{schema}.orders_p1"),
        ),
        (
            format!("ALTER ROLE {role} CREATEROLE"),
            format!("ALTER ROLE {role} NOCREATEROLE"),
            "role_too_powerful",
            "login".to_owned(),
        ),
        (
            format!("GRANT pg_read_all_data TO {role}"),
            format!("REVOKE pg_read_all_data FROM {role}"),
            "role_too_powerful",
            "login".to_owned(),
        ),
    ] {
        run(open.clone()).await;
        let v = check().await;
        assert_eq!(v["status"], "drift", "{open}: {v}");
        assert!(
            v["findings"].as_array().unwrap().iter().any(|f| f["severity"] == "critical"
                && f["code"] == code
                && f["object"] == json!(object)),
            "{open}: {v}"
        );
        let refused = ask(format!("SELECT id FROM {schema}.users")).await.unwrap_err();
        assert_eq!(refused.code, "database_setup_drift", "{open}");
        run(close).await;
        assert_eq!(check().await["status"], "ok", "{open}");
        ask(format!("SELECT id FROM {schema}.users")).await.unwrap();
    }
    // Things that are worth a note but do not close the cluster.
    run(format!(
        "ALTER ROLE {role} RESET default_transaction_read_only; CREATE EXTENSION pg_stat_statements"
    ))
    .await;
    let v = check().await;
    assert_eq!(v["status"], "ok", "{v}");
    let noted = |code: &str, object: &str| {
        v["findings"].as_array().unwrap().iter().any(|f| {
            f["severity"] == "warning" && f["code"] == code && f["object"] == json!(object)
        })
    };
    assert!(noted("not_read_only", "login"), "{v}");
    assert!(
        noted("extension_object_readable", "public.pg_stat_statements"),
        "{v}"
    );
    run(format!(
        "ALTER ROLE {role} SET default_transaction_read_only = on; DROP EXTENSION pg_stat_statements"
    ))
    .await;
    // The script refuses a login that owns something: it would strip it and
    // drop what it owns. Nothing is changed when it stops.
    let owner = format!("app_owner_{suffix}");
    run(format!(
        "CREATE ROLE {owner}; CREATE TABLE {schema}.app_data(id integer); ALTER TABLE {schema}.app_data OWNER TO {owner}"
    ))
    .await;
    let (s, harmful) = get_text(
        &f,
        &format!("{base}/script?username={owner}"),
        &f.admin_cookie,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    // The script stops inside its transaction; roll that back, as psql's
    // ON_ERROR_STOP or closing the session would.
    let mut session = dba.acquire().await.unwrap();
    let stopped = sqlx::raw_sql(&harmful)
        .execute(&mut *session)
        .await
        .unwrap_err();
    sqlx::raw_sql("ROLLBACK")
        .execute(&mut *session)
        .await
        .unwrap();
    drop(session);
    assert!(stopped.to_string().contains("owns objects"), "{stopped}");
    let kept: bool = sqlx::query_scalar(&format!(
        "SELECT to_regclass('{schema}.app_data') IS NOT NULL AND NOT rolcanlogin FROM pg_roles WHERE rolname='{owner}'"
    ))
    .fetch_one(&dba)
    .await
    .unwrap();
    assert!(kept, "the script changed a login that owns objects");
    run(format!("DROP TABLE {schema}.app_data; DROP ROLE {owner}")).await;
    // Nor will the gateway write a script for the cluster's own login.
    let (s, _) = get_text(
        &f,
        &format!("{base}/script?username={cluster_login}"),
        &f.admin_cookie,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // A stricter policy takes effect at once, without anyone running a check:
    // the next agent query checks first, finds the login too open, and stops.
    policy.blocked_tables.push(format!("{schema}.users"));
    f.policy(&policy).await;
    let (_, v) = f.request("GET", &base, &f.admin_cookie, None).await;
    assert_eq!(v["stale"], true, "{v}");
    let refused = ask(format!("SELECT id FROM {schema}.users"))
        .await
        .unwrap_err();
    assert!(
        matches!(refused.code, "query_denied" | "database_setup_drift"),
        "{refused}"
    );
    let refused = ask("SELECT 1".into()).await.unwrap_err();
    assert_eq!(refused.code, "database_setup_drift");
    // Running the new script closes the table in the database too.
    let (_, script) = get_text(&f, &format!("{base}/script"), &f.admin_cookie).await;
    assert!(
        script.contains(&format!("TO \"{role}\"")),
        "the stored name is the default"
    );
    assert!(!script.contains(&format!("ON \"{schema}\".\"users\"")));
    run(script).await;
    assert_eq!(check().await["status"], "ok");
    assert_eq!(
        ask("SELECT 1 AS n".into()).await.unwrap().rows,
        vec![vec![json!(1)]]
    );
    // Removing the login puts agents back on the cluster's own login.
    let (s, _) = f.request("DELETE", &base, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = f.request("DELETE", &base, &f.admin_cookie, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, v) = tool(&f, &token, "list_databases", json!({"task":"Look"})).await;
    assert_eq!(v["databases"][0]["enforced_by"], "gateway");
    let events: Vec<String> = sqlx::query_scalar(
        "SELECT action FROM audit_log WHERE action IN ('agent_login.set','agent_login.remove')
         ORDER BY txid,seq",
    )
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert_eq!(
        events,
        ["agent_login.set", "agent_login.set", "agent_login.remove"]
    );
    // Every change of the login's status on the way was recorded, once, and
    // each begins where the one before ended.
    let changes: Vec<String> = sqlx::query_scalar(
        "SELECT (details->>'from')||'>'||(details->>'to') FROM audit_log
         WHERE action='agent_login.status' AND actor_id IS NULL AND target_id=$1
         ORDER BY txid,seq",
    )
    .bind(f.cluster)
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert_eq!(
        changes[..3],
        ["unchecked>error", "error>unchecked", "unchecked>ok"]
    );
    assert!(changes.len() > 3, "{changes:?}");
    for pair in changes.windows(2) {
        let (before, after) = (
            pair[0].split_once('>').unwrap(),
            pair[1].split_once('>').unwrap(),
        );
        assert_eq!(before.1, after.0, "{changes:?}");
        assert_ne!(after.0, after.1, "{changes:?}");
    }
    // When the cluster's endpoint changes, the stored agent password is
    // cleared: it is never sent to an endpoint it was not entered for. The
    // login stays, so agents are refused; they do not quietly fall back to
    // the cluster's own login.
    let (s, v) = f
        .request(
            "PUT",
            &base,
            &f.admin_cookie,
            Some(json!({"username":role,"password":"agent-login-pw"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "ok", "{v}");
    let cluster_password = target_url
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once('@'))
        .and_then(|(login, _)| login.split_once(':'))
        .map(|(_, password)| password.to_owned())
        .unwrap();
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/clusters/{}", f.cluster),
            &f.admin_cookie,
            Some(json!({"tls_mode":"prefer","password":cluster_password})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, v) = f.request("GET", &base, &f.admin_cookie, None).await;
    assert_eq!(
        (v["configured"].clone(), v["needs_password"].clone()),
        (json!(true), json!(true))
    );
    let kept: String = sqlx::query_scalar("SELECT password_enc FROM cluster_agent_logins")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(kept, "");
    let noted: Value = sqlx::query_scalar(
        "SELECT details FROM audit_log WHERE action='cluster.update' ORDER BY created_at DESC,id DESC LIMIT 1",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(noted, json!({"agent_login_password_cleared":true}));
    let refused = ask("SELECT 1".into()).await.unwrap_err();
    assert_eq!(refused.code, "database_setup_drift");
    let v = check().await;
    assert_eq!(v["findings"][0]["code"], "password_needed", "{v}");
    let (_, v) = tool(&f, &token, "list_databases", json!({"task":"Look"})).await;
    assert_eq!(v["databases"][0]["enforced_by"], "database");
    // A change that does not move the endpoint keeps it.
    let (s, _) = f
        .request(
            "PUT",
            &base,
            &f.admin_cookie,
            Some(json!({"username":role,"password":"agent-login-pw"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/clusters/{}", f.cluster),
            &f.admin_cookie,
            Some(json!({"name":"Renamed cluster"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, v) = f.request("GET", &base, &f.admin_cookie, None).await;
    assert_eq!(
        (v["status"].clone(), v["needs_password"].clone()),
        (json!("ok"), json!(false))
    );
    ask("SELECT 1".into()).await.unwrap();
    f.close().await;
    run(format!("DROP OWNED BY {role}")).await;
    dba.close().await;
    for sql in [
        format!("DROP DATABASE {database} WITH (FORCE)"),
        format!("DROP ROLE {role}"),
    ] {
        sqlx::query(&sql).execute(&server).await.unwrap();
    }
    leftovers.disarm();
    server.close().await;
}

/// A target table for the safe-write tests, with a protected `email` column.
async fn safe_table(f: &Fixture, target: &sqlx::PgPool) -> String {
    let table = format!("vda_safe_{}", Uuid::new_v4().simple());
    for sql in [
        format!("CREATE TABLE {table}(id integer PRIMARY KEY,email text,note text,n integer NOT NULL DEFAULT 0)"),
        format!("INSERT INTO {table}(id,email,note) VALUES (1,'ada@secret.example','first'),(2,'bob@secret.example','second'),(3,'cy@secret.example','third'),(4,'di@secret.example','fourth'),(5,'ed@secret.example','fifth')"),
    ] {
        sqlx::query(&sql).execute(target).await.unwrap();
    }
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    f.policy(&policy).await;
    table
}
async fn request_write(f: &Fixture, sql: &str) -> (StatusCode, Value) {
    f.request(
        "POST",
        "/approvals",
        &f.grantor_cookie,
        Some(json!({"cluster_id":f.cluster,"sql":sql,"reason":"Fix the notes"})),
    )
    .await
}
async fn note_and_n(target: &sqlx::PgPool, table: &str, id: i32) -> (String, i32) {
    sqlx::query_as(&format!("SELECT note,n FROM {table} WHERE id=$1"))
        .bind(id)
        .fetch_one(target)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_write_is_previewed_bound_to_its_effect_and_leaves_a_signed_receipt() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    // The preview shows the rows before and after, masks the protected
    // column, and changes nothing.
    let (s, v) = request_write(
        &f,
        &format!("UPDATE {table} SET note='fixed' WHERE id IN (1,2)"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    let preview = &v["preview"];
    assert_eq!(preview["supported"], true, "{v}");
    assert_eq!(preview["affected_rows"], 2);
    assert_eq!(preview["bound_to"], "rows");
    assert_eq!(preview["before"]["total"], 2);
    assert!(preview["before"]["hidden"]
        .as_array()
        .unwrap()
        .contains(&json!("email")));
    let note = preview["after"]["columns"]
        .as_array()
        .unwrap()
        .iter()
        .position(|c| c == "note")
        .unwrap();
    assert_eq!(preview["after"]["rows"][0][note], "fixed", "{v}");
    let text = v.to_string();
    assert!(!text.contains("secret.example"), "{text}");
    assert!(
        !text.contains("fingerprint") && !text.contains("binding"),
        "{text}"
    );
    assert_eq!(note_and_n(&target, &table, 1).await.0, "first");
    // The written columns are named as PostgreSQL names them, however the
    // statement spells them; a protected column is masked, not just hidden.
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET NOTE='spelled' WHERE id=2")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["written"], json!(["note"]), "{v}");
    assert_eq!(v["preview"]["before"]["masked"], json!(["email"]), "{v}");
    assert_eq!(v["preview"]["after"]["masked"], json!(["email"]), "{v}");
    // A new value made from a protected column is hidden too.
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET note=email WHERE id=3")).await;
    if s == StatusCode::OK {
        assert!(
            v["preview"]["after"]["hidden"]
                .as_array()
                .unwrap()
                .contains(&json!("note")),
            "{v}"
        );
        assert!(!v.to_string().contains("secret.example"), "{v}");
    } else {
        assert_eq!(v["error"]["code"], "query_denied", "{v}");
    }
    // A read needs no approval, and a write that fails in the dry run is not stored.
    let (s, _) = request_write(&f, &format!("SELECT id FROM {table}")).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM approvals")
        .fetch_one(&f.db)
        .await
        .unwrap();
    let (s, v) = request_write(
        &f,
        &format!("UPDATE {table} SET no_such_column=1 WHERE id=1"),
    )
    .await;
    assert!(s.is_client_error() || s.is_server_error(), "{v}");
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM approvals")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(before, after);
    // The requester cannot approve; a rejection cannot run.
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.grantor_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"no","run":true})),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // Approve and run in one step; the receipt is signed and checks out.
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.admin_cookie,
            Some(json!({"note":"ok","run":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "executed", "{v}");
    assert_eq!(v["result"]["affected_rows"], 2);
    assert_eq!(note_and_n(&target, &table, 2).await.0, "fixed");
    let receipt = &v["receipt"];
    assert_eq!(receipt["approved_by"]["email"], "admin@harden.example");
    assert_eq!(receipt["executed_by"]["email"], "admin@harden.example");
    assert_eq!(receipt["requested_by"]["email"], "grantor@harden.example");
    assert_eq!(receipt["affected_rows"], 2);
    assert_eq!(receipt["previewed_rows"], 2);
    assert_eq!(receipt["bound_to"], "rows");
    let (s, v) = f
        .request(
            "GET",
            &format!("/approvals/{id}/receipt"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["valid"], true, "{v}");
    assert_eq!(v["digest_matches"], true, "{v}");
    let (s, _) = f
        .request(
            "GET",
            &format!("/approvals/{id}/receipt"),
            &Fixture::session(&f.db, f.recipient).await,
            None,
        )
        .await;
    assert_ne!(s, StatusCode::OK);
    sqlx::query("UPDATE approvals SET receipt=jsonb_set(receipt,'{sql}','\"DELETE FROM x\"') WHERE id=$1::uuid")
        .bind(&id)
        .execute(&f.db)
        .await
        .unwrap();
    let (_, v) = f
        .request(
            "GET",
            &format!("/approvals/{id}/receipt"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(v["valid"], false, "{v}");
    assert_eq!(v["digest_matches"], false, "{v}");
    // A forged receipt that claims an earlier key still shows that its
    // content does not match its digest.
    sqlx::query("UPDATE approvals SET receipt=jsonb_set(jsonb_set(receipt,'{reason}','\"forged\"'),'{key_id}','\"0000000000000000\"') WHERE id=$1::uuid")
        .bind(&id)
        .execute(&f.db)
        .await
        .unwrap();
    let (_, v) = f
        .request(
            "GET",
            &format!("/approvals/{id}/receipt"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(v["receipt"]["reason"], "forged", "{v}");
    assert_eq!(v["valid"], false, "{v}");
    assert_eq!(v["digest_matches"], false, "{v}");
    assert_eq!(v["signed_with_current_key"], false, "{v}");
    // Bound to the rows: a change to a target row after approval stops the write.
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET n=n+1 WHERE id=3")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let bound = v["id"].as_str().unwrap().to_owned();
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{bound}/approve"),
            &f.admin_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    sqlx::query(&format!(
        "UPDATE {table} SET note='changed meanwhile' WHERE id=3"
    ))
    .execute(&target)
    .await
    .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{bound}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "effect_changed", "{v}");
    assert_eq!(note_and_n(&target, &table, 3).await.1, 0);
    let (_, v) = f
        .request("GET", &format!("/approvals/{bound}"), &f.admin_cookie, None)
        .await;
    assert_eq!(v["status"], "failed");
    assert_eq!(v["receipt"], Value::Null);
    // People read the stored code, in the detail and in the list.
    assert_eq!(v["error_code"], "effect_changed", "{v}");
    let (_, v) = f
        .request(
            "GET",
            "/approvals?status=failed&limit=100",
            &f.admin_cookie,
            None,
        )
        .await;
    let listed = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"].as_str() == Some(bound.as_str()))
        .unwrap();
    assert_eq!(listed["error_code"], "effect_changed", "{v}");
    // Bound to the count only: other columns may change, the count may not.
    let (s, v) = request_write(
        &f,
        &format!("UPDATE ONLY {table} SET n=7 WHERE id IN (4,5)"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["bound_to"], "count", "{v}");
    let counted = v["id"].as_str().unwrap().to_owned();
    let (s, v) = request_write(
        &f,
        &format!("UPDATE ONLY {table} SET n=8 WHERE id IN (4,5)"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let shrunk = v["id"].as_str().unwrap().to_owned();
    for id in [&counted, &shrunk] {
        let (s, _) = f
            .request(
                "POST",
                &format!("/approvals/{id}/approve"),
                &f.admin_cookie,
                Some(json!({})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
    }
    sqlx::query(&format!("UPDATE {table} SET note='other' WHERE id=4"))
        .execute(&target)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{counted}/execute"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["receipt"]["bound_to"], "count");
    sqlx::query(&format!("DELETE FROM {table} WHERE id=5"))
        .execute(&target)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{shrunk}/execute"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(note_and_n(&target, &table, 4).await.1, 7);
    // Withdraw: only the requester, only before it runs.
    let (s, v) = request_write(&f, &format!("DELETE FROM {table} WHERE id=1")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["before"]["total"], 1, "{v}");
    let gone = v["id"].as_str().unwrap().to_owned();
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{gone}/withdraw"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{gone}/withdraw"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "withdrawn");
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{gone}/approve"),
            &f.admin_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{gone}/withdraw"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (_, v) = f
        .request("GET", "/approvals?status=withdrawn", &f.admin_cookie, None)
        .await;
    assert_eq!(v["items"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["items"][0]["preview"], Value::Null);
    assert!(sqlx::query_scalar::<_, bool>(&format!(
        "SELECT EXISTS(SELECT 1 FROM {table} WHERE id=1)"
    ))
    .fetch_one(&target)
    .await
    .unwrap());
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    target.close().await;
    f.close().await;
}

#[tokio::test]
async fn an_agent_proposes_a_write_sees_no_rows_and_a_person_decides() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let agent = new_agent(&f, &f.grantor_cookie, "Fixer", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let other = new_agent(&f, &f.grantor_cookie, "Other", "write").await;
    let (_, other_token) = new_token(&f, &f.grantor_cookie, other).await;
    let reader = new_agent(&f, &f.grantor_cookie, "Reader", "read").await;
    let (_, reader_token) = new_token(&f, &f.grantor_cookie, reader).await;
    let db = json!(f.cluster);
    let sql = format!("UPDATE {table} SET note='agent fix' WHERE id=2");
    // run_query refuses a write and points at propose_write.
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Fix note 2","database":db,"sql":sql}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "approval_required", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "propose_write", "{v}");
    // The proposal: nothing runs, no counts, no rows, no protected values.
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Fix note 2 for ticket 7","database":db,"sql":sql}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["status"], "pending");
    assert_eq!(v["previewed"], false);
    let text = v.to_string();
    for word in [
        "secret.example",
        "before",
        "after",
        "\"rows\":[",
        "affected_rows",
    ] {
        assert!(!text.contains(word), "{word}: {text}");
    }
    assert_eq!(note_and_n(&target, &table, 2).await.0, "second");
    let id = v["approval_id"].as_str().unwrap().to_owned();
    // People see who asked; the owner is the requester.
    let (_, v) = f
        .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(v["agent"]["name"], "Fixer", "{v}");
    assert_eq!(v["requester"]["email"], "grantor@harden.example");
    assert_eq!(v["reason"], "Fix note 2 for ticket 7");
    // Only this agent can read or withdraw its request.
    for (token, id) in [
        (&other_token, id.clone()),
        (&token, Uuid::new_v4().to_string()),
    ] {
        let (failed, v) = tool(
            &f,
            token,
            "get_approval",
            json!({"task":"Check","approval_id":id}),
        )
        .await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["code"], "approval_not_found", "{v}");
        assert_eq!(v["error"]["fix"]["action"], "fix_arguments", "{v}");
        let (failed, v) = tool(
            &f,
            token,
            "withdraw",
            json!({"task":"Stop","approval_id":id}),
        )
        .await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["code"], "approval_not_found", "{v}");
    }
    // A read-only agent cannot propose a write. It can reach the database,
    // so it is told to ask its owner, not to pick another database.
    let (failed, v) = tool(
        &f,
        &reader_token,
        "propose_write",
        json!({"task":"Try","database":db,"sql":sql}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "insufficient_access", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "ask_owner", "{v}");
    // A database it cannot reach at all keeps its own answer.
    let (failed, v) = tool(
        &f,
        &reader_token,
        "propose_write",
        json!({"task":"Try","database":Uuid::new_v4(),"sql":sql}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["fix"]["action"], "choose_database", "{v}");
    // The owner cannot approve the agent's request; another admin can, after
    // a person has previewed it. The preview runs once.
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.grantor_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.admin_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(
        v["error"]["message"],
        format!("Preview the write before you approve it (POST /approvals/{id}/preview)"),
        "{v}"
    );
    let other_cookie = Fixture::session(&f.db, f.recipient).await;
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/preview"),
            &other_cookie,
            None,
        )
        .await;
    assert_ne!(s, StatusCode::OK);
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/preview"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["affected_rows"], 1, "{v}");
    assert_eq!(v["preview"]["bound_to"], "rows", "{v}");
    assert!(!v.to_string().contains("secret.example"), "{v}");
    assert_eq!(note_and_n(&target, &table, 2).await.0, "second");
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/preview"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (failed, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":id}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["previewed"], true);
    assert!(v.get("affected_rows").is_none(), "{v}");
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.admin_cookie,
            Some(json!({"note":"fine"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (failed, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":id}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["status"], "approved");
    assert_eq!(v["review_note"], "fine");
    // A paused agent's request does not run.
    let (s, _) = f
        .request(
            "PATCH",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            Some(json!({"paused":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(note_and_n(&target, &table, 2).await.0, "second");
    let (s, _) = f
        .request(
            "PATCH",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            Some(json!({"paused":false})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let kinds: Vec<String> = sqlx::query_scalar(
        "SELECT execution_kind FROM query_history WHERE approval_id=$1 ORDER BY created_at,id",
    )
    .bind(id.parse::<Uuid>().unwrap())
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert_eq!(kinds, ["preview", "execution"]);
    assert_eq!(v["receipt"]["agent"]["name"], "Fixer");
    assert_eq!(note_and_n(&target, &table, 2).await.0, "agent fix");
    let (failed, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":id}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["status"], "executed");
    assert_eq!(v["executed_rows"], 1);
    // The agent withdraws a request it no longer needs; twice is a conflict.
    let (_, v) = tool(&f, &token, "propose_write", json!({"task":"Clear note 3","database":db,"sql":format!("UPDATE {table} SET note=NULL WHERE id=3")})).await;
    let second = v["approval_id"].as_str().unwrap().to_owned();
    let (failed, v) = tool(
        &f,
        &token,
        "withdraw",
        json!({"task":"Not needed","approval_id":second}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["status"], "withdrawn");
    let (failed, v) = tool(
        &f,
        &token,
        "withdraw",
        json!({"task":"Not needed","approval_id":second}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["fix"]["action"], "stop", "{v}");
    // An agent may have only a few requests waiting.
    for _ in 0..10 {
        sqlx::query("INSERT INTO approvals(id,cluster_id,requester_id,sql,reason,analysis,status,agent_id,agent_name)
            VALUES ($1,$2,$3,'UPDATE x SET y=1 WHERE id=1','Test','{}','pending',$4,'Fixer')")
            .bind(Uuid::new_v4()).bind(f.cluster).bind(f.grantor).bind(agent)
            .execute(&f.db).await.unwrap();
    }
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"One more","database":db,"sql":sql}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "too_many_open_requests", "{v}");
    // The refusal lists the open requests, so the agent can find their ids.
    let open = v["error"]["details"]["requests"].as_array().unwrap();
    assert_eq!(open.len(), 10, "{v}");
    assert!(open
        .iter()
        .all(|r| r["task"] == "Test" && r["status"] == "pending"));
    // Deleting the agent keeps its name on the request.
    let (s, _) = f
        .request(
            "DELETE",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert!(s.is_success());
    let (_, v) = f
        .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(v["agent"]["name"], "Fixer", "{v}");
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    target.close().await;
    f.close().await;
}

#[tokio::test]
async fn an_agent_that_follows_the_write_fix_is_not_stopped_and_reads_a_coded_outcome() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let agent = new_agent(&f, &f.grantor_cookie, "Follower", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let other = new_agent(&f, &f.grantor_cookie, "Neighbour", "write").await;
    let (_, other_token) = new_token(&f, &f.grantor_cookie, other).await;
    let db = json!(f.cluster);
    // run_query refuses each write and points at propose_write. An agent that
    // does what the fix says, six times, is never stopped for it.
    let mut ids = Vec::new();
    for round in 1..=6 {
        let sql = format!("UPDATE {table} SET n={round} WHERE id={}", round % 5 + 1);
        let (failed, v) = tool(
            &f,
            &token,
            "run_query",
            json!({"task":"Bump a counter","database":db,"sql":sql}),
        )
        .await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["code"], "approval_required", "{round}: {v}");
        assert_eq!(v["error"]["fix"]["action"], "propose_write", "{v}");
        let (failed, v) = tool(
            &f,
            &token,
            "propose_write",
            json!({"task":format!("Bump counter, round {round}"),"database":db,"sql":sql}),
        )
        .await;
        assert!(!failed, "{round}: {v}");
        ids.push(v["approval_id"].as_str().unwrap().to_owned());
    }
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read the counters","database":db,"sql":format!("SELECT id,n FROM {table}")}),
    )
    .await;
    assert!(!failed, "{v}");
    // Without an id, get_approval lists the agent's own open requests, newest
    // first; another agent's requests are not in it.
    let (failed, v) = tool(
        &f,
        &other_token,
        "propose_write",
        json!({"task":"Neighbour's write","database":db,
            "sql":format!("UPDATE {table} SET note='n' WHERE id=1")}),
    )
    .await;
    assert!(!failed, "{v}");
    let neighbour = v["approval_id"].as_str().unwrap().to_owned();
    let (failed, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Find my requests"}),
    )
    .await;
    assert!(!failed, "{v}");
    let listed: Vec<&str> = v["requests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["approval_id"].as_str().unwrap())
        .collect();
    let newest_first: Vec<&str> = ids.iter().rev().map(String::as_str).collect();
    assert_eq!(listed, newest_first, "{v}");
    assert_eq!(v["requests"][0]["task"], "Bump counter, round 6", "{v}");
    assert_eq!(v["requests"][0]["status"], "pending", "{v}");
    assert!(v["requests"][0]["expires_at"].is_string(), "{v}");
    assert_eq!(v["requests"][0]["database"], db, "{v}");
    assert!(!v.to_string().contains(&neighbour), "{v}");
    let (_, v) = tool(&f, &other_token, "get_approval", json!({"task":"Mine"})).await;
    assert_eq!(v["requests"].as_array().unwrap().len(), 1, "{v}");
    assert_eq!(v["requests"][0]["approval_id"], json!(neighbour), "{v}");
    // A write whose effect changed after the approval fails. People see why;
    // the agent sees a code, a fix and a fixed sentence without the counts.
    let id = ids[0].clone();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/preview"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["affected_rows"], 1, "{v}");
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.admin_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    // As if the dry run had counted seven rows: the write changes one.
    sqlx::query(
        "UPDATE approvals SET binding=jsonb_set(binding,'{affected_rows}','7') WHERE id=$1::uuid",
    )
    .bind(&id)
    .execute(&f.db)
    .await
    .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "effect_changed", "{v}");
    assert_eq!(note_and_n(&target, &table, 2).await.1, 0);
    let (_, v) = f
        .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(v["status"], "failed", "{v}");
    assert!(
        v["error"]
            .as_str()
            .unwrap()
            .contains("it changes 1 rows, and 7 were approved"),
        "{v}"
    );
    let (failed, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":id}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(v["status"], "failed", "{v}");
    assert_eq!(v["error_code"], "effect_changed", "{v}");
    assert_eq!(v["fix"]["action"], "propose_write", "{v}");
    let error = v["error"].as_str().unwrap();
    assert_eq!(
        error,
        "The data changed after the approval, so the write was not run."
    );
    assert!(!error.chars().any(|c| c.is_ascii_digit()), "{v}");
    assert!(!v.to_string().contains("were approved"), "{v}");
    // Any other failure reads as `write_failed` with the generic sentence;
    // the stored code stays for people.
    sqlx::query("UPDATE approvals SET status='failed',error='it changes 3 rows',error_code='upstream' WHERE id=$1::uuid")
        .bind(&ids[1])
        .execute(&f.db)
        .await
        .unwrap();
    let (_, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":ids[1]}),
    )
    .await;
    assert_eq!(v["error_code"], "write_failed", "{v}");
    let stored: Option<String> =
        sqlx::query_scalar("SELECT error_code FROM approvals WHERE id=$1::uuid")
            .bind(&ids[1])
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(stored.as_deref(), Some("upstream"));
    assert_eq!(
        v["error"], "The write failed when it ran. Your owner can see why.",
        "{v}"
    );
    // Whatever the code, a failed write sends the agent to its owner: never
    // to retry, to another database, or to rewrite the SQL.
    assert_eq!(v["fix"]["action"], "ask_owner", "{v}");
    assert!(v["fix"].get("retry_after_seconds").is_none(), "{v}");
    // A lost node: nobody knows whether the write ran, so it does not say it
    // failed. An old failed row without a code reads as `write_failed`.
    for (id, stored, code, action, error) in [
        (
            &ids[3],
            Some("outcome_unknown"),
            "outcome_unknown",
            "stop",
            "Nobody knows whether the write ran. Your owner can see more.",
        ),
        (
            &ids[4],
            None,
            "write_failed",
            "ask_owner",
            "The write failed when it ran. Your owner can see why.",
        ),
    ] {
        sqlx::query(
            "UPDATE approvals SET status='failed',error='lost',error_code=$2 WHERE id=$1::uuid",
        )
        .bind(id)
        .bind(stored)
        .execute(&f.db)
        .await
        .unwrap();
        let (_, v) = tool(
            &f,
            &token,
            "get_approval",
            json!({"task":"Check","approval_id":id}),
        )
        .await;
        assert_eq!(v["error_code"], code, "{v}");
        assert_eq!(v["error"], error, "{v}");
        assert_eq!(v["fix"]["action"], action, "{v}");
    }
    // A request that has not failed has no fix.
    let (_, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":ids[2]}),
    )
    .await;
    assert_eq!(v["error_code"], Value::Null, "{v}");
    assert!(v.get("fix").is_none(), "{v}");
    // The list holds only open requests: the failed ones are gone.
    let (_, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Find my requests"}),
    )
    .await;
    assert_eq!(v["requests"].as_array().unwrap().len(), 2, "{v}");
    // A task of the full 500 characters is accepted: the read check keeps its
    // own record of the task within the limit.
    let long = "Bump the counter for the weekly report. ".repeat(13);
    let long: String = long.chars().take(500).collect();
    assert_eq!(long.chars().count(), 500);
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":long,"database":db,"sql":format!("UPDATE {table} SET n=9 WHERE id=4")}),
    )
    .await;
    assert!(!failed, "{v}");
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    target.close().await;
    f.close().await;
}

#[tokio::test]
async fn a_mysql_write_request_says_it_has_no_preview() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    sqlx::query("UPDATE clusters SET engine='mysql' WHERE id=$1")
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = request_write(&f, "UPDATE t SET a=1 WHERE id=1").await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["supported"], false, "{v}");
    assert!(v["preview"]["reason"].as_str().unwrap().contains("MySQL"));
    let binding: Option<Value> =
        sqlx::query_scalar("SELECT binding FROM approvals WHERE id=$1::uuid")
            .bind(v["id"].as_str().unwrap())
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(binding, None);
    f.close().await;
}

#[tokio::test]
async fn the_attacks_found_on_safe_writes_stay_closed() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let suffix = Uuid::new_v4().simple().to_string();
    let (link, seq, func) = (
        format!("vda_link_{suffix}"),
        format!("vda_seq_{suffix}"),
        format!("vda_fn_{suffix}"),
    );
    // Everything this test makes, should it stop part way.
    let mut leftovers = Cleanup::new(
        &target_url,
        vec![
            format!("DROP VIEW IF EXISTS vda_view_{suffix}"),
            format!("DROP VIEW IF EXISTS vda_calls_{suffix}"),
            format!("DROP TABLE IF EXISTS {table} CASCADE"),
            format!("DROP TABLE IF EXISTS {link}"),
            format!("DROP FUNCTION IF EXISTS {func}() CASCADE"),
            format!("DROP FUNCTION IF EXISTS \"vda.dot_{suffix}\"()"),
            format!("DROP TYPE IF EXISTS vda_ty_{suffix} CASCADE"),
            format!("DROP SEQUENCE IF EXISTS {seq}"),
        ],
    );
    for sql in [
        format!("CREATE TABLE {link}(tid integer)"),
        format!("INSERT INTO {link} VALUES (1)"),
        format!("CREATE SEQUENCE {seq}"),
        format!("CREATE FUNCTION {func}() RETURNS integer LANGUAGE sql AS 'SELECT setval(''{seq}'', 5000)::integer'"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    // A whole-row reference does not show the protected value in the preview.
    for value in [
        format!("{table}::text"),
        format!("concat({table}.*)"),
        format!("({table}.*)::text"),
        format!("json_build_array({table}.*)::text"),
    ] {
        let (s, v) =
            request_write(&f, &format!("UPDATE {table} SET note = {value} WHERE id=1")).await;
        if s == StatusCode::OK {
            assert!(!v.to_string().contains("secret.example"), "{value}: {v}");
        }
    }
    // A write through a view is previewed by its count, and runs.
    let view = format!("vda_view_{suffix}");
    sqlx::query(&format!(
        "CREATE VIEW {view} AS SELECT id,note FROM {table}"
    ))
    .execute(&target)
    .await
    .unwrap();
    let (s, v) = request_write(&f, &format!("UPDATE {view} SET note='via view' WHERE id=5")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["bound_to"], "count", "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.admin_cookie,
            Some(json!({"run":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(note_and_n(&target, &table, 5).await.0, "via view");
    sqlx::query(&format!("DROP VIEW {view}"))
        .execute(&target)
        .await
        .unwrap();
    // A write hidden in WITH is refused: the guard cannot count its rows.
    let (s, v) = request_write(
        &f,
        &format!("WITH d AS (DELETE FROM {table} WHERE id=5 RETURNING id) UPDATE {table} SET note='x' WHERE id=1"),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_eq!(v["error"]["code"], "query_denied", "{v}");
    // A row that joins the target set after the check is not written.
    let (s, v) = request_write(
        &f,
        &format!("UPDATE {table} SET note='hit' WHERE id IN (SELECT tid FROM {link})"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["bound_to"], "rows", "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.admin_cookie,
            Some(json!({})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let mut other = target.begin().await.unwrap();
    sqlx::query(&format!("UPDATE {table} SET note=note WHERE id=1"))
        .execute(&mut *other)
        .await
        .unwrap();
    sqlx::query(&format!("UPDATE {link} SET tid=2"))
        .execute(&mut *other)
        .await
        .unwrap();
    let app = f.app.clone();
    let cookie = f.admin_cookie.clone();
    let run = tokio::spawn(async move {
        call(
            &app,
            "POST",
            &format!("/api/v1/approvals/{id}/execute"),
            &cookie,
            None,
            None,
            "127.0.0.1:1234",
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    other.commit().await.unwrap();
    let (s, v) = run.await.unwrap();
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "effect_changed", "{v}");
    assert_eq!(note_and_n(&target, &table, 2).await.0, "second");
    // A receipt copied from another request is not valid on this one.
    let mut executed = Vec::new();
    for sql in [
        format!("UPDATE {table} SET n=1 WHERE id=3"),
        format!("DELETE FROM {table} WHERE id=4"),
    ] {
        let (s, v) = request_write(&f, &sql).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        let id = v["id"].as_str().unwrap().to_owned();
        let (s, v) = f
            .request(
                "POST",
                &format!("/approvals/{id}/approve"),
                &f.admin_cookie,
                Some(json!({"run":true})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        executed.push(id);
    }
    sqlx::query("UPDATE approvals SET receipt=(SELECT receipt FROM approvals WHERE id=$1::uuid) WHERE id=$2::uuid")
        .bind(&executed[0])
        .bind(&executed[1])
        .execute(&f.db)
        .await
        .unwrap();
    let (_, v) = f
        .request(
            "GET",
            &format!("/approvals/{}/receipt", executed[1]),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(v["valid"], false, "{v}");
    let (_, v) = f
        .request(
            "GET",
            &format!("/approvals/{}/receipt", executed[0]),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(v["valid"], true, "{v}");
    assert_eq!(v["digest_matches"], true, "{v}");
    assert_eq!(v["signed_with_current_key"], true, "{v}");
    // An agent's write is first checked as a read, in a read-only transaction:
    // a protected value in its condition or a function with side effects stops
    // it before anything runs.
    let agent = new_agent(&f, &f.grantor_cookie, "Prober", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let db = json!(f.cluster);
    let before: i64 = sqlx::query_scalar(&format!("SELECT last_value FROM {seq}"))
        .fetch_one(&target)
        .await
        .unwrap();
    // SQL that acts only when it is not in a read-only transaction passes the
    // read check, but nothing of an agent's runs before a person previews it.
    let (failed, v) = tool(&f, &token, "propose_write", json!({"task":"Probe","database":db,
        "sql":format!("UPDATE {table} SET n = CASE WHEN current_setting('transaction_read_only')='off' THEN {func}() ELSE n END WHERE id=1")})).await;
    assert!(!failed, "{v}");
    assert_eq!(v["previewed"], false, "{v}");
    assert!(v.get("affected_rows").is_none(), "{v}");
    let probe = v["approval_id"].as_str().unwrap().to_owned();
    // A person's preview of it is refused too: it calls a function defined in
    // the database. A paused agent's request cannot be previewed at all.
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{probe}/preview"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert!(
        v["error"]["message"].as_str().unwrap().contains(&func),
        "{v}"
    );
    let (s, _) = f
        .request(
            "PATCH",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            Some(json!({"paused":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{probe}/preview"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    let (s, _) = f
        .request(
            "PATCH",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            Some(json!({"paused":false})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (failed, v) = tool(
        &f,
        &token,
        "withdraw",
        json!({"task":"Done","approval_id":probe}),
    )
    .await;
    assert!(!failed, "{v}");
    // The database itself says which functions a statement calls: through
    // attribute notation, a view, or a name with a dot in it.
    let (attr, view, dotted) = (
        format!("vda_attr_{suffix}"),
        format!("vda_calls_{suffix}"),
        format!("\"vda.dot_{suffix}\""),
    );
    for sql in [
        format!("CREATE FUNCTION {attr}({table}) RETURNS integer LANGUAGE sql AS 'SELECT setval(''{seq}'', 6000)::integer'"),
        format!("CREATE VIEW {view} AS SELECT {func}() AS x"),
        format!("CREATE FUNCTION {dotted}() RETURNS integer LANGUAGE sql AS 'SELECT setval(''{seq}'', 7000)::integer'"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let branch = "current_setting('transaction_read_only')='off'";
    for value in [
        format!("x.{attr}"),
        format!("(SELECT v.x FROM {view} v)"),
        format!("public.{dotted}()"),
    ] {
        let sql = format!(
            "UPDATE {table} x SET n = CASE WHEN {branch} THEN {value} ELSE n END WHERE id=1"
        );
        let (failed, v) = tool(
            &f,
            &token,
            "propose_write",
            json!({"task":"Probe","database":db,"sql":sql}),
        )
        .await;
        assert!(!failed, "{value}: {v}");
        let probe = v["approval_id"].as_str().unwrap().to_owned();
        let (s, v) = f
            .request(
                "POST",
                &format!("/approvals/{probe}/preview"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{value}: {v}");
        tool(
            &f,
            &token,
            "withdraw",
            json!({"task":"Done","approval_id":probe}),
        )
        .await;
    }
    for sql in [
        format!("DROP VIEW {view}"),
        format!("DROP FUNCTION {attr}({table})"),
        format!("DROP FUNCTION {dotted}()"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    // A cast into a written column's type can call a database function too.
    let (ty, cast_fn) = (format!("vda_ty_{suffix}"), format!("vda_cast_{suffix}"));
    for sql in [
        format!("CREATE TYPE {ty} AS (a integer)"),
        format!("CREATE FUNCTION {cast_fn}(text) RETURNS {ty} LANGUAGE sql AS 'SELECT ROW(setval(''{seq}'', 8000)::integer)::{ty}'"),
        format!("CREATE CAST (text AS {ty}) WITH FUNCTION {cast_fn}(text) AS ASSIGNMENT"),
        format!("ALTER TABLE {table} ADD COLUMN p {ty}"),
        // A quoted column name keeps its case; the check must still find it.
        format!("ALTER TABLE {table} ADD COLUMN \"MixedCol\" {ty}"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    for column in ["p", "\"MixedCol\""] {
        let (failed, v) = tool(
            &f,
            &token,
            "propose_write",
            json!({"task":"Probe","database":db,
            "sql":format!("UPDATE {table} SET {column} = note WHERE id=1")}),
        )
        .await;
        assert!(!failed, "{column}: {v}");
        let probe = v["approval_id"].as_str().unwrap().to_owned();
        let (s, v) = f
            .request(
                "POST",
                &format!("/approvals/{probe}/preview"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{column}: {v}");
        assert_eq!(v["error"]["code"], "unsupported_write", "{column}: {v}");
        assert!(
            v["error"]["message"].as_str().unwrap().contains(&cast_fn),
            "{column}: {v}"
        );
        let now: i64 = sqlx::query_scalar(&format!("SELECT last_value FROM {seq}"))
            .fetch_one(&target)
            .await
            .unwrap();
        assert_eq!(before, now, "{column}: a preview ran the cast function");
        tool(
            &f,
            &token,
            "withdraw",
            json!({"task":"Done","approval_id":probe}),
        )
        .await;
    }
    for sql in [
        format!("ALTER TABLE {table} DROP COLUMN \"MixedCol\""),
        format!("ALTER TABLE {table} DROP COLUMN p"),
        format!("DROP CAST (text AS {ty})"),
        format!("DROP FUNCTION {cast_fn}(text)"),
        format!("DROP TYPE {ty}"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let after: i64 = sqlx::query_scalar(&format!("SELECT last_value FROM {seq}"))
        .fetch_one(&target)
        .await
        .unwrap();
    assert_eq!(before, after, "a preview ran a database function");
    for (sql, word) in [
        (format!("UPDATE {table} SET note=note WHERE id=1 AND (SELECT email FROM {table} WHERE id=2)::integer=1"), "email"),
        (format!("UPDATE {table} SET n={func}() WHERE id=1"), "function"),
        (format!("UPDATE ONLY {table} SET n=1 WHERE id=1"), "only"),
    ] {
        let (failed, v) = tool(&f, &token, "propose_write", json!({"task":"Probe","database":db,"sql":sql})).await;
        assert!(failed, "{word}: {v}");
        assert!(!v.to_string().contains("secret.example"), "{word}: {v}");
    }
    let after: i64 = sqlx::query_scalar(&format!("SELECT last_value FROM {seq}"))
        .fetch_one(&target)
        .await
        .unwrap();
    assert_eq!(before, after, "the function ran");
    // RETURNING is refused for agents; a failed dry run shows no database text.
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Probe","database":db,
        "sql":format!("DELETE FROM {table} WHERE id=2 RETURNING email")}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "unsupported_write", "{v}");
    // A successful read does not reset the streak of refused proposals.
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read","database":db,
        "sql":format!("SELECT id FROM {table}")}),
    )
    .await;
    assert!(!failed, "{v}");
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Probe","database":db,"sql":"UPDATE nope SET a=1 WHERE id=1"}),
    )
    .await;
    assert!(failed, "{v}");
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Probe","database":db,"sql":format!("UPDATE {table} SET n=2 WHERE id=1")}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "too_many_denials", "{v}");
    for sql in [
        format!("DROP TABLE {table}"),
        format!("DROP TABLE {link}"),
        format!("DROP FUNCTION {func}()"),
        format!("DROP SEQUENCE {seq}"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    leftovers.disarm();
    target.close().await;
    f.close().await;
}

// ---- Notices to approvers ----

/// One request that the local receiver got.
#[derive(Clone)]
struct Hit {
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}
impl Hit {
    fn header(&self, name: &str) -> String {
        self.headers
            .get(name)
            .map(|value| value.to_str().unwrap().to_owned())
            .unwrap_or_default()
    }
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }
    fn text(&self) -> String {
        String::from_utf8(self.body.clone()).unwrap()
    }
}
/// A webhook receiver on a loopback port. It answers every request with the
/// status that is set, a `Location` when one is set, and a body that must
/// never show up anywhere in the gateway.
struct Receiver {
    port: u16,
    hits: std::sync::Arc<std::sync::Mutex<Vec<Hit>>>,
    status: std::sync::Arc<std::sync::atomic::AtomicU16>,
    location: std::sync::Arc<std::sync::Mutex<Option<String>>>,
    /// How long each answer takes, in milliseconds.
    delay: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// The most requests that were being answered at the same moment.
    peak: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}
const RECEIVER_ANSWER: &str = "receiver-private-answer";
impl Receiver {
    async fn start() -> Self {
        use std::sync::{
            atomic::{AtomicU16, AtomicU64, AtomicUsize, Ordering},
            Arc, Mutex,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(Mutex::new(Vec::new()));
        let status = Arc::new(AtomicU16::new(200));
        let location = Arc::new(Mutex::new(None::<String>));
        let delay = Arc::new(AtomicU64::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let busy = Arc::new(AtomicUsize::new(0));
        let (seen, answer, redirect) = (hits.clone(), status.clone(), location.clone());
        let (wait, most) = (delay.clone(), peak.clone());
        let app = Router::new().fallback(
            move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                let (seen, answer, redirect) = (seen.clone(), answer.clone(), redirect.clone());
                let (wait, most, busy) = (wait.clone(), most.clone(), busy.clone());
                async move {
                    seen.lock().unwrap().push(Hit {
                        headers,
                        body: body.to_vec(),
                    });
                    most.fetch_max(busy.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(
                        wait.load(Ordering::SeqCst),
                    ))
                    .await;
                    busy.fetch_sub(1, Ordering::SeqCst);
                    let mut response =
                        axum::http::Response::builder().status(answer.load(Ordering::SeqCst));
                    if let Some(location) = redirect.lock().unwrap().clone() {
                        response = response.header("location", location);
                    }
                    response.body(Body::from(RECEIVER_ANSWER)).unwrap()
                }
            },
        );
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            port,
            hits,
            status,
            location,
            delay,
            peak,
            task,
        }
    }
    fn url(&self, token: &str) -> String {
        format!("http://127.0.0.1:{}/hook/{token}", self.port)
    }
    fn hits(&self) -> Vec<Hit> {
        self.hits.lock().unwrap().clone()
    }
    fn answer(&self, status: u16) {
        self.status
            .store(status, std::sync::atomic::Ordering::SeqCst);
    }
}
impl Drop for Receiver {
    fn drop(&mut self) {
        self.task.abort();
    }
}
/// Everything the gateway logs while the guard lives, at every level.
#[derive(Clone, Default)]
struct Logs(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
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
impl Logs {
    /// Capture what the calling test's thread logs from now on, at every
    /// level. The subscriber is the process-wide one: a subscriber of one
    /// thread misses a call site that another test's thread reached first.
    /// Only one test in this file captures the logs.
    fn capture() -> Self {
        use tracing_subscriber::{layer::SubscriberExt, Layer};
        let logs = Logs::default();
        let thread = std::thread::current().id();
        let layer = tracing_subscriber::fmt::layer()
            .with_writer(logs.clone())
            .with_ansi(false)
            // Decided for each event: a plain filter's answer is kept per call
            // site, and would be the answer for whichever thread got there first.
            .with_filter(tracing_subscriber::filter::dynamic_filter_fn(
                move |_, _| std::thread::current().id() == thread,
            ));
        tracing::subscriber::set_global_default(tracing_subscriber::registry().with(layer))
            .expect("one test captures the logs");
        logs
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}
/// HMAC-SHA256 in hex, computed here and not by the code under test.
fn hmac_hex(key: &str, message: &[u8]) -> String {
    use hmac::{Hmac, Mac};
    let mut mac = <Hmac<sha2::Sha256> as Mac>::new_from_slice(key.as_bytes()).unwrap();
    mac.update(message);
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
/// What a receiver must check: the signature (scheme v1) covers the
/// timestamp, the delivery id and the exact body, and the timestamp is recent.
fn signed_with(hit: &Hit, secret: &str) -> bool {
    let timestamp = hit.header("x-visp-gate-timestamp");
    let delivery = hit.header("x-visp-gate-delivery");
    let age = chrono::Utc::now().timestamp() - timestamp.parse::<i64>().unwrap();
    assert!((0..60).contains(&age), "{age}");
    let message = [
        timestamp.as_bytes(),
        b".",
        delivery.as_bytes(),
        b".",
        hit.body.as_slice(),
    ]
    .concat();
    hit.header("x-visp-gate-signature") == format!("v1={}", hmac_hex(secret, &message))
}
/// Let every wait pass: all notices that wait are due now.
async fn all_due(f: &Fixture) {
    sqlx::query("UPDATE notices SET next_attempt_at=now() WHERE status='pending'")
        .execute(&f.db)
        .await
        .unwrap();
}
fn notice_body(url: Option<&str>, enabled: bool, format: &str, events: &[&str]) -> Value {
    let mut body = json!({
        "enabled": enabled, "format": format, "events": events,
        "include_reason": false, "include_row_count": false,
    });
    if let Some(url) = url {
        body["url"] = json!(url);
    }
    body
}
async fn put_notices(f: &Fixture, body: Value) -> Value {
    let (s, v) = f
        .request("PUT", "/settings/notices", &f.admin_cookie, Some(body))
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}
async fn new_secret(f: &Fixture) -> String {
    let (s, v) = f
        .request("POST", "/settings/notices/secret", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v["secret"].as_str().unwrap().to_owned()
}
/// The outbox: (id, event, status, attempts, last_error), oldest first.
async fn outbox(f: &Fixture) -> Vec<(Uuid, String, String, i32, Option<String>)> {
    sqlx::query_as("SELECT id,event,status,attempts,last_error FROM notices ORDER BY created_at,id")
        .fetch_all(&f.db)
        .await
        .unwrap()
}
async fn deliver(f: &Fixture) -> usize {
    vda_server::notices::worker::run_once(&f.state)
        .await
        .unwrap()
}
/// A pending request of the grantor, rejected by the administrator. It needs
/// no target database, so it makes a notice in every environment.
async fn rejected(f: &Fixture) -> Uuid {
    let id = f.approval("UPDATE t SET private_column=1", "pending").await;
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"Not now"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    id
}

#[tokio::test]
async fn a_new_request_sends_one_signed_notice_that_says_little() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let logs = Logs::capture();
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let receiver = Receiver::start().await;
    let path_token = format!("tok-{}", Uuid::new_v4().simple());
    let url = receiver.url(&path_token);

    // Only organization administrators read or change the settings. The
    // grantor administers the cluster, which is not enough.
    let (s, v) = f
        .request("GET", "/settings/notices", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["enabled"], false);
    assert_eq!(v["format"], "webhook");
    assert_eq!(v["events"], json!(["approval.created"]));
    assert_eq!(v["url_set"], false);
    assert_eq!(v["secret_set"], false);
    assert_eq!(v["include_reason"], false);
    assert_eq!(v["include_row_count"], false);
    assert_eq!(v["links"], false);
    assert_eq!(v["delivery"]["pending"], 0);
    let on = notice_body(Some(&url), true, "webhook", &["approval.created"]);
    for (method, path, body) in [
        ("GET", "/settings/notices", None),
        ("PUT", "/settings/notices", Some(on.clone())),
        ("POST", "/settings/notices/secret", None),
        ("POST", "/settings/notices/test", None),
    ] {
        let (s, v) = f.request(method, path, &f.grantor_cookie, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{method} {path}: {v}");
        assert!(!v.to_string().contains("secret\":"), "{v}");
    }
    assert_eq!(receiver.hits().len(), 0);

    // Notices cannot be turned on without an address, an event, or, for the
    // signed format, a secret. A bad address is refused when it is saved.
    for (body, why) in [
        (
            notice_body(None, true, "webhook", &["approval.created"]),
            "no address",
        ),
        (on.clone(), "no secret"),
        (notice_body(Some(&url), true, "slack", &[]), "no event"),
        (
            notice_body(Some(&url), false, "webhook", &["approval.execute"]),
            "unknown event",
        ),
        (
            notice_body(Some("http://169.254.169.254/latest"), false, "slack", &[]),
            "metadata address",
        ),
        (
            notice_body(Some("https://user:pw@hooks.example/x"), false, "slack", &[]),
            "credentials",
        ),
        (
            notice_body(Some("ftp://hooks.example/x"), false, "slack", &[]),
            "scheme",
        ),
        (
            json!({"enabled":false,"format":"webhook","events":[],"include_reason":false,
                "include_row_count":false,"secret":"mine"}),
            "unknown field",
        ),
    ] {
        let (s, v) = f
            .request("PUT", "/settings/notices", &f.admin_cookie, Some(body))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{why}: {v}");
    }
    let (s, v) = f
        .request("POST", "/settings/notices/test", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");

    // The secret is made by the server and shown once.
    let secret = new_secret(&f).await;
    assert!(
        secret.starts_with("vda_whsec_") && secret.len() == 53,
        "{}",
        secret.len()
    );
    let saved = put_notices(&f, on.clone()).await;
    assert_eq!(saved["enabled"], true);
    assert_eq!(saved["url_set"], true);
    assert_eq!(saved["url_host"], "127.0.0.1");
    assert_eq!(saved["secret_set"], true);
    assert!(saved.get("url").is_none() && saved.get("secret").is_none());

    // One request, one notice, written with the request and sent later.
    let sql = format!("UPDATE {table} SET note='fixed' WHERE id IN (1,2)");
    let (s, v) = request_write(&f, &sql).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let approval = v["id"].as_str().unwrap().to_owned();
    assert_eq!(receiver.hits().len(), 0, "nothing is sent by the handler");
    let rows = outbox(&f).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].1.as_str(), rows[0].2.as_str()),
        ("approval.created", "pending")
    );
    assert_eq!(deliver(&f).await, 1);
    let hits = receiver.hits();
    assert_eq!(hits.len(), 1);
    let hit = &hits[0];
    assert!(signed_with(hit, &secret));
    assert!(!signed_with(hit, "vda_whsec_wrong"));
    assert_eq!(hit.header("x-visp-gate-event"), "approval.created");
    assert_eq!(hit.header("x-visp-gate-delivery"), rows[0].0.to_string());
    assert_eq!(hit.header("content-type"), "application/json");
    assert_eq!(hit.header("host"), format!("127.0.0.1:{}", receiver.port));
    let body = hit.json();
    let mut keys: Vec<&str> = body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "agent",
            "approval_id",
            "cluster",
            "engine",
            "environment",
            "event",
            "requester",
            "sequence",
            "status",
            "time",
            "version"
        ]
    );
    // The time has milliseconds, and the sequence is the notice's place in
    // the order they were written.
    let time = body["time"].as_str().unwrap();
    assert!(time.len() == 24 && time.ends_with('Z'), "{time}");
    assert!(chrono::DateTime::parse_from_rfc3339(time).is_ok(), "{time}");
    let sequence: i64 = sqlx::query_scalar("SELECT seq FROM notices WHERE id=$1")
        .bind(rows[0].0)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(body["sequence"], sequence);
    // The signature covers the delivery id: the same body under another id
    // does not verify.
    let mut moved = hit.clone();
    moved.headers.insert(
        "x-visp-gate-delivery",
        Uuid::new_v4().to_string().parse().unwrap(),
    );
    assert!(!signed_with(&moved, &secret));
    assert!(hit.header("x-visp-gate-signature").starts_with("v1="));
    assert_eq!(body["version"], 1);
    assert_eq!(body["event"], "approval.created");
    assert_eq!(body["approval_id"], json!(approval));
    assert_eq!(body["status"], "pending");
    assert_eq!(body["cluster"], "Cluster");
    assert_eq!(body["environment"], "development");
    assert_eq!(body["engine"], "postgres");
    assert_eq!(body["requester"], "grantor@harden.example");
    assert_eq!(body["agent"], Value::Null);
    // No SQL, no table, no values, no reason, no count, no rows of the preview.
    let text = hit.text();
    for private in [
        table.as_str(),
        "UPDATE",
        "fixed",
        "Fix the notes",
        "secret.example",
        "first",
        "affected_rows",
        "preview",
    ] {
        assert!(!text.contains(private), "{private}: {text}");
    }
    // It is sent once: nothing is due any more.
    assert_eq!(deliver(&f).await, 0);
    assert_eq!(receiver.hits().len(), 1);
    let rows = outbox(&f).await;
    assert_eq!(
        (rows[0].2.as_str(), rows[0].3, rows[0].4.clone()),
        ("sent", 1, None)
    );
    let (_, v) = f
        .request("GET", "/settings/notices", &f.admin_cookie, None)
        .await;
    assert_eq!(v["delivery"]["pending"], 0);
    assert_eq!(v["delivery"]["dead"], 0);
    assert!(v["delivery"]["last_success_at"].is_string(), "{v}");
    assert_eq!(v["delivery"]["last_error"], Value::Null);

    // Each privacy switch adds its own field, for notices written after it.
    let mut wide = on.clone();
    wide["include_reason"] = json!(true);
    put_notices(&f, wide.clone()).await;
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET note='again' WHERE id=3")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(deliver(&f).await, 1);
    let body = receiver.hits()[1].json();
    assert_eq!(body["reason"], "Fix the notes");
    assert!(body.get("affected_rows").is_none(), "{body}");
    wide["include_reason"] = json!(false);
    wide["include_row_count"] = json!(true);
    put_notices(&f, wide.clone()).await;
    let (s, v) = request_write(
        &f,
        &format!("UPDATE {table} SET note='more' WHERE id IN (3,4,5)"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(deliver(&f).await, 1);
    let hit = receiver.hits()[2].clone();
    let body = hit.json();
    assert_eq!(body["affected_rows"], 3);
    assert!(body.get("reason").is_none(), "{body}");
    assert!(!hit.text().contains(&table) && !hit.text().contains("more"));

    // An agent's request names the agent, and its owner as the requester.
    wide["include_reason"] = json!(true);
    put_notices(&f, wide).await;
    let agent = new_agent(&f, &f.grantor_cookie, "Fixer", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Fix note 2 for ticket 7","database":f.cluster,
            "sql":format!("UPDATE {table} SET note='agent fix' WHERE id=2")}),
    )
    .await;
    assert!(!failed, "{v}");
    assert_eq!(deliver(&f).await, 1);
    let hit = receiver.hits()[3].clone();
    assert!(signed_with(&hit, &secret));
    let body = hit.json();
    assert_eq!(body["agent"], "Fixer");
    assert_eq!(body["requester"], "grantor@harden.example");
    assert_eq!(body["reason"], "Fix note 2 for ticket 7");
    // Nobody previewed it, so there is no count to send.
    assert!(body.get("affected_rows").is_none(), "{body}");
    assert!(!hit.text().contains("agent fix") && !hit.text().contains(&token));

    // A notice that waits is signed with the secret of the moment it is sent.
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET n=1 WHERE id=1")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = f
        .request("POST", "/settings/notices/secret", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["rotated"], true);
    let rotated = v["secret"].as_str().unwrap().to_owned();
    assert_ne!(rotated, secret);
    assert_eq!(deliver(&f).await, 1);
    let hit = receiver.hits()[4].clone();
    assert!(signed_with(&hit, &rotated) && !signed_with(&hit, &secret));

    // Off: a new request writes no notice, and one that waited is dropped.
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET n=2 WHERE id=1")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let before = outbox(&f).await.len();
    put_notices(
        &f,
        notice_body(None, false, "webhook", &["approval.created"]),
    )
    .await;
    let (s, v) = request_write(&f, &format!("UPDATE {table} SET n=3 WHERE id=1")).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        outbox(&f).await.len(),
        before,
        "no row while notices are off"
    );
    // Turning notices off dropped the one that waited, at once.
    assert_eq!(deliver(&f).await, 0);
    assert_eq!(
        receiver.hits().len(),
        5,
        "a queued notice is not sent once notices are off"
    );
    let last = outbox(&f).await.pop().unwrap();
    assert_eq!(
        (last.2.as_str(), last.3, last.4.as_deref()),
        ("dead", 0, Some("notices_off"))
    );
    // The address was kept: turning notices on again needs no new one.
    let again = put_notices(
        &f,
        notice_body(None, true, "webhook", &["approval.created"]),
    )
    .await;
    assert_eq!(again["url_host"], "127.0.0.1");
    // An event that is not selected writes nothing either.
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{approval}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"No"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(outbox(&f).await.len(), before);

    // The secrets are nowhere: not in the settings, the store, the audit
    // log or the logs. The address is stored encrypted and shown as a host.
    let (_, shown) = f
        .request("GET", "/settings/notices", &f.admin_cookie, None)
        .await;
    let stored: String = sqlx::query_scalar("SELECT value::text FROM settings WHERE key='notices'")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert!(
        stored.contains("\"url_enc\": \"v1:") && stored.contains("\"secret_enc\": \"v1:"),
        "{stored}"
    );
    let audit: Vec<String> = sqlx::query_scalar("SELECT action||' '||details::text FROM audit_log")
        .fetch_all(&f.db)
        .await
        .unwrap();
    let audit = audit.join("\n");
    for action in ["settings.notices ", "settings.notices.secret "] {
        assert!(audit.contains(action), "{action}");
    }
    let payloads: Vec<String> = sqlx::query_scalar("SELECT payload::text FROM notices")
        .fetch_all(&f.db)
        .await
        .unwrap();
    let logged = logs.text();
    assert!(
        logged.contains("request completed"),
        "the log capture works"
    );
    assert!(logged.contains("/settings/notices"), "{logged}");
    for (place, text) in [
        ("settings", shown.to_string()),
        ("store", stored),
        ("audit", audit),
        ("outbox", payloads.join("\n")),
        ("logs", logged),
    ] {
        for private in [
            secret.as_str(),
            rotated.as_str(),
            path_token.as_str(),
            RECEIVER_ANSWER,
        ] {
            assert!(!text.contains(private), "{place} holds {private}");
        }
    }
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    target.close().await;
    f.close().await;
}

#[tokio::test]
async fn a_failing_receiver_is_retried_then_given_up_and_a_redirect_is_not_followed() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let receiver = Receiver::start().await;
    let elsewhere = Receiver::start().await;
    let secret = new_secret(&f).await;
    let on = notice_body(
        Some(&receiver.url("a")),
        true,
        "webhook",
        &["approval.rejected"],
    );
    put_notices(&f, on.clone()).await;

    // Six attempts, each after a longer wait, then the notice is dead.
    receiver.answer(500);
    let approval = rejected(&f).await;
    for (attempt, wait) in [30.0, 90.0, 270.0, 810.0, 2430.0, 0.0]
        .into_iter()
        .enumerate()
    {
        let attempt = attempt as i32 + 1;
        assert_eq!(deliver(&f).await, 1, "attempt {attempt}");
        assert_eq!(receiver.hits().len(), attempt as usize);
        // A notice that is not due is left alone.
        assert_eq!(deliver(&f).await, 0);
        let (status, attempts, error, until): (String, i32, Option<String>, f64) = sqlx::query_as(
            "SELECT status,attempts,last_error,
             extract(epoch FROM next_attempt_at-now())::float8 FROM notices WHERE approval_id=$1",
        )
        .bind(approval)
        .fetch_one(&f.db)
        .await
        .unwrap();
        assert_eq!(attempts, attempt);
        assert_eq!(error.as_deref(), Some("http_500"));
        if attempt < 6 {
            assert_eq!(status, "pending");
            assert!(
                (wait * 0.8 - 5.0..=wait * 1.2 + 1.0).contains(&until),
                "attempt {attempt}: {until} s, expected about {wait} s"
            );
            // Let the wait pass.
            sqlx::query("UPDATE notices SET next_attempt_at=now() WHERE approval_id=$1")
                .bind(approval)
                .execute(&f.db)
                .await
                .unwrap();
        } else {
            assert_eq!(status, "dead");
        }
    }
    assert_eq!(deliver(&f).await, 0);
    assert_eq!(receiver.hits().len(), 6);
    // Every attempt had the same delivery id and its own valid signature.
    let hits = receiver.hits();
    assert!(hits.iter().all(|hit| signed_with(hit, &secret)));
    assert!(hits
        .iter()
        .all(|hit| hit.header("x-visp-gate-delivery") == hits[0].header("x-visp-gate-delivery")));
    let (_, v) = f
        .request("GET", "/settings/notices", &f.admin_cookie, None)
        .await;
    assert_eq!(v["delivery"]["dead"], 1, "{v}");
    assert_eq!(v["delivery"]["last_error"], "http_500");
    assert!(v["delivery"]["last_error_at"].is_string());
    assert!(!v.to_string().contains(RECEIVER_ANSWER));

    // A redirect is an error. The place it points at gets nothing.
    receiver.answer(307);
    *receiver.location.lock().unwrap() = Some(elsewhere.url("b"));
    let redirected = rejected(&f).await;
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(receiver.hits().len(), 7);
    assert_eq!(elsewhere.hits().len(), 0);
    let error: Option<String> =
        sqlx::query_scalar("SELECT last_error FROM notices WHERE approval_id=$1")
            .bind(redirected)
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(error.as_deref(), Some("http_307"));
    // The test notice reports the same, and nothing of the answer.
    let (s, v) = f
        .request("POST", "/settings/notices/test", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        v,
        json!({"delivered":false,"status":307,"error":"http_307"})
    );
    assert_eq!(elsewhere.hits().len(), 0);
    *receiver.location.lock().unwrap() = None;
    receiver.answer(204);
    let (s, v) = f
        .request("POST", "/settings/notices/test", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v, json!({"delivered":true,"status":204,"error":null}));
    let test = receiver.hits().pop().unwrap();
    assert!(signed_with(&test, &secret));
    assert_eq!(test.header("x-visp-gate-event"), "notice.test");
    assert_eq!(test.json()["event"], "notice.test");
    assert_eq!(test.json().as_object().unwrap().len(), 3, "{}", test.text());
    // A test is not a notice: the outbox did not change, the audit log did.
    assert_eq!(outbox(&f).await.len(), 2);
    let tests: Vec<Value> = sqlx::query_scalar(
        "SELECT details FROM audit_log WHERE action='settings.notices.test' ORDER BY created_at",
    )
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert_eq!(tests.len(), 2);
    assert_eq!(tests[1]["delivered"], true);

    // The notice that was redirected is tried again, and now goes through.
    sqlx::query("UPDATE notices SET next_attempt_at=now() WHERE status='pending'")
        .execute(&f.db)
        .await
        .unwrap();
    assert_eq!(deliver(&f).await, 1);
    let row: (String, i32, Option<String>) =
        sqlx::query_as("SELECT status,attempts,last_error FROM notices WHERE approval_id=$1")
            .bind(redirected)
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(row, ("sent".to_owned(), 2, None));

    // Two workers at once send each notice once.
    let before = receiver.hits().len();
    for _ in 0..12 {
        rejected(&f).await;
    }
    let (a, b, c) = tokio::join!(deliver(&f), deliver(&f), deliver(&f));
    let mut handled = a + b + c;
    while handled < 12 {
        let more = deliver(&f).await;
        assert!(more > 0, "handled {handled} of 12");
        handled += more;
    }
    assert_eq!(handled, 12);
    let new: Vec<String> = receiver.hits()[before..]
        .iter()
        .map(|hit| hit.header("x-visp-gate-delivery"))
        .collect();
    assert_eq!(new.len(), 12);
    assert_eq!(
        new.iter().collect::<std::collections::HashSet<_>>().len(),
        12
    );

    // Slack: the same notice in Slack's shape, without the signature headers.
    let mut slack = notice_body(None, true, "slack", &["approval.rejected"]);
    slack["include_reason"] = json!(true);
    put_notices(&f, slack).await;
    sqlx::query("UPDATE users SET name='<!channel> & <@U1>' WHERE id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    rejected(&f).await;
    assert_eq!(deliver(&f).await, 1);
    let hit = receiver.hits().pop().unwrap();
    assert_eq!(hit.header("x-visp-gate-signature"), "");
    let body = hit.json();
    let text = body["text"].as_str().unwrap();
    assert_eq!(
        text,
        "The request for a write on Cluster (development, postgres) from \
         &lt;!channel&gt; &amp; &lt;@U1&gt; was rejected."
    );
    assert!(body["blocks"].is_array());
    assert!(hit.text().contains("Reason: Test") && !hit.text().contains("private_column"));

    // A receiver that is gone: the class of the failure, nothing more.
    let gone = receiver.url("a");
    drop(receiver);
    tokio::task::yield_now().await;
    let (s, v) = f
        .request("POST", "/settings/notices/test", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["delivered"], false, "{gone}: {v}");
    assert_eq!(v["status"], Value::Null);
    assert_eq!(v["error"], "connect");

    // The worker itself: it delivers what is due and ends when the gateway stops.
    let last = Receiver::start().await;
    put_notices(
        &f,
        notice_body(Some(&last.url("c")), true, "slack", &["approval.rejected"]),
    )
    .await;
    rejected(&f).await;
    let worker = tokio::spawn(vda_server::notices::worker::worker(f.state.clone()));
    for _ in 0..100 {
        if !last.hits().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(last.hits().len(), 1);
    f.state.stop.cancel();
    f.state.steps.finish().await;
    tokio::time::timeout(std::time::Duration::from_secs(10), worker)
        .await
        .expect("the worker ends at shutdown")
        .unwrap();
    f.close().await;
}

#[tokio::test]
async fn expiry_recovery_and_rollback_each_leave_exactly_what_happened() {
    let Some(f) =
        Fixture::with(|config| config.public_url = Some("https://gate.example/".into())).await
    else {
        return;
    };
    let receiver = Receiver::start().await;
    new_secret(&f).await;
    let events = [
        "approval.expired",
        "approval.failed",
        "approval.rejected",
        "approval.withdrawn",
    ];
    let saved = put_notices(
        &f,
        notice_body(Some(&receiver.url("x")), true, "webhook", &events),
    )
    .await;
    assert_eq!(saved["links"], true);
    let count = |sql: &'static str, id: Uuid| {
        let db = f.db.clone();
        async move {
            sqlx::query_scalar::<_, i64>(sql)
                .bind(id)
                .fetch_one(&db)
                .await
                .unwrap()
        }
    };
    const AUDIT: &str = "SELECT count(*) FROM audit_log WHERE target_id=$1 AND action IN
        ('approval.expire','approval.failed')";
    const NOTICES: &str = "SELECT count(*) FROM notices WHERE approval_id=$1";

    // A request that ran out of time is expired once, whoever notices first:
    // lists, single reads and the scheduler, all at the same moment.
    let expiring = f.approval("UPDATE t SET a=1", "pending").await;
    let approved = f.approval("UPDATE t SET a=2", "approved").await;
    sqlx::query("UPDATE approvals SET expires_at=now()-interval '1 second' WHERE id=ANY($1)")
        .bind(vec![expiring, approved])
        .execute(&f.db)
        .await
        .unwrap();
    let path = format!("/approvals/{expiring}");
    let mut calls = Vec::new();
    for round in 0..8 {
        calls.push(if round % 2 == 0 {
            "/approvals"
        } else {
            path.as_str()
        });
    }
    let reads = futures::future::join_all(
        calls
            .iter()
            .map(|path| f.request("GET", path, &f.admin_cookie, None)),
    );
    let sweeps =
        futures::future::join_all((0..4).map(|_| vda_server::health::recover_executions(&f.state)));
    let (reads, sweeps) = tokio::join!(reads, sweeps);
    assert!(reads.iter().all(|(status, _)| *status == StatusCode::OK));
    assert!(sweeps.iter().all(Result::is_ok));
    for id in [expiring, approved] {
        let status: String = sqlx::query_scalar("SELECT status FROM approvals WHERE id=$1")
            .bind(id)
            .fetch_one(&f.db)
            .await
            .unwrap();
        assert_eq!(status, "expired");
        assert_eq!(count(AUDIT, id).await, 1, "one audit row");
        assert_eq!(count(NOTICES, id).await, 1, "one notice");
    }
    let (action, actor, details): (String, Option<Uuid>, Value) = sqlx::query_as(
        "SELECT action,actor_id,details FROM audit_log WHERE target_id=$1 AND action LIKE 'approval.%'",
    )
    .bind(expiring)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(
        (action.as_str(), actor, details),
        ("approval.expire", None, json!({}))
    );
    // Later passes find nothing to do.
    vda_server::health::recover_executions(&f.state)
        .await
        .unwrap();
    assert_eq!(count(AUDIT, expiring).await, 1);
    assert_eq!(count(NOTICES, expiring).await, 1);

    // A write that a lost node left running is failed once, with its code.
    let lost = f.approval("UPDATE t SET a=3", "executing").await;
    let running = f.approval("UPDATE t SET a=4", "executing").await;
    sqlx::query("UPDATE approvals SET execution_started_at=CASE WHEN id=$1 THEN now()-interval '20 minutes' ELSE now() END WHERE id=ANY($2)")
        .bind(lost)
        .bind(vec![lost, running])
        .execute(&f.db)
        .await
        .unwrap();
    let sweeps =
        futures::future::join_all((0..6).map(|_| vda_server::health::recover_executions(&f.state)))
            .await;
    assert!(sweeps.iter().all(Result::is_ok));
    let (status, code): (String, Option<String>) =
        sqlx::query_as("SELECT status,error_code FROM approvals WHERE id=$1")
            .bind(lost)
            .fetch_one(&f.db)
            .await
            .unwrap();
    assert_eq!(
        (status.as_str(), code.as_deref()),
        ("failed", Some("outcome_unknown"))
    );
    assert_eq!(count(AUDIT, lost).await, 1);
    assert_eq!(count(NOTICES, lost).await, 1);
    let details: Value = sqlx::query_scalar(
        "SELECT details FROM audit_log WHERE target_id=$1 AND action='approval.failed'",
    )
    .bind(lost)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(details, json!({"code":"outcome_unknown","recovered":true}));
    assert_eq!(count(AUDIT, running).await, 0);
    assert_eq!(count(NOTICES, running).await, 0);

    // What was sent: the event, the state, the code, and a link to the request.
    while deliver(&f).await > 0 {}
    let hits = receiver.hits();
    assert_eq!(hits.len(), 3);
    let of = |id: Uuid| {
        hits.iter()
            .map(Hit::json)
            .find(|body| body["approval_id"] == json!(id))
            .unwrap()
    };
    let body = of(expiring);
    assert_eq!(body["event"], "approval.expired");
    assert_eq!(body["status"], "expired");
    assert_eq!(
        body["url"],
        format!("https://gate.example/approvals?id={expiring}&tab=all")
    );
    assert!(body.get("error_code").is_none());
    let body = of(lost);
    assert_eq!(body["event"], "approval.failed");
    assert_eq!(body["status"], "failed");
    assert_eq!(body["error_code"], "outcome_unknown");
    // The text of the failure is for people who may see the request.
    assert!(!hits.iter().any(|hit| hit.text().contains("node crashed")));

    // A state change that is rolled back leaves no notice. Here the commit
    // of a rejection fails, after its notice was written.
    let kept = f.approval("UPDATE t SET a=5", "pending").await;
    for sql in [
        "CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'commit refused by the test'; END $$",
        "CREATE CONSTRAINT TRIGGER refuse_commit AFTER INSERT ON notices
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()",
    ] {
        sqlx::query(sql).execute(&f.db).await.unwrap();
    }
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{kept}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"No"})),
        )
        .await;
    assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR, "{v}");
    sqlx::query("DROP TRIGGER refuse_commit ON notices")
        .execute(&f.db)
        .await
        .unwrap();
    let status: String = sqlx::query_scalar("SELECT status FROM approvals WHERE id=$1")
        .bind(kept)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(status, "pending");
    assert_eq!(count(NOTICES, kept).await, 0);
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE target_id=$1 AND action='approval.reject'",
    )
    .bind(kept)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(audited, 0);
    // The same on a transaction of the caller's own: the notice follows it.
    for commit in [false, true] {
        let mut tx = f.db.begin().await.unwrap();
        sqlx::query("UPDATE approvals SET status='withdrawn' WHERE id=$1")
            .bind(kept)
            .execute(&mut *tx)
            .await
            .unwrap();
        vda_server::notices::enqueue(
            &f.state,
            &mut tx,
            kept,
            vda_server::notices::Event::Withdrawn,
        )
        .await
        .unwrap();
        if commit {
            tx.commit().await.unwrap();
        } else {
            tx.rollback().await.unwrap();
        }
        assert_eq!(count(NOTICES, kept).await, i64::from(commit));
    }
    // A change that is refused writes nothing either.
    let (s, _) = f
        .request(
            "POST",
            &format!("/approvals/{kept}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"No"})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(count(NOTICES, kept).await, 1);

    // Old notices are removed: delivered ones after a week, dead ones after a month.
    sqlx::query("UPDATE notices SET sent_at=now()-interval '8 days' WHERE approval_id=$1")
        .bind(expiring)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("UPDATE notices SET status='dead',sent_at=NULL,last_attempt_at=now()-interval '31 days' WHERE approval_id=$1")
        .bind(lost)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("UPDATE notices SET status='dead',sent_at=NULL,last_attempt_at=now()-interval '29 days' WHERE approval_id=$1")
        .bind(approved)
        .execute(&f.db)
        .await
        .unwrap();
    vda_server::notices::worker::prune(&f.db).await.unwrap();
    assert_eq!(count(NOTICES, expiring).await, 0);
    assert_eq!(count(NOTICES, lost).await, 0);
    assert_eq!(count(NOTICES, approved).await, 1);
    assert_eq!(count(NOTICES, kept).await, 1);
    f.close().await;
}

#[tokio::test]
async fn a_settings_change_on_one_node_is_seen_by_the_next_state_change_on_another() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    // A second node: its own state and caches, the same metadata store.
    let (other, other_writer) = AppState::new(
        f.db.clone(),
        (*f.state.config).clone(),
        f.state.core.crypto.clone(),
        None,
    )
    .await
    .unwrap();
    let other_app = router(other.clone());
    let put_on_other = |body: Value| {
        let app = other_app.clone();
        let cookie = f.admin_cookie.clone();
        async move {
            let (s, v) = call(
                &app,
                "PUT",
                "/api/v1/settings/notices",
                &cookie,
                Some(body),
                None,
                "127.0.0.1:1234",
            )
            .await;
            assert_eq!(s, StatusCode::OK, "{v}");
        }
    };
    let last_payload = || async {
        sqlx::query_scalar::<_, Value>(
            "SELECT payload FROM notices ORDER BY created_at DESC,id DESC LIMIT 1",
        )
        .fetch_one(&f.db)
        .await
        .unwrap()
    };
    let receiver = Receiver::start().await;
    new_secret(&f).await;
    let mut with_reason = notice_body(
        Some(&receiver.url("n")),
        true,
        "webhook",
        &["approval.rejected"],
    );
    with_reason["include_reason"] = json!(true);
    with_reason["include_row_count"] = json!(true);
    put_notices(&f, with_reason.clone()).await;
    // This node has seen the settings: whatever it keeps of them is warm.
    let id = f.approval("UPDATE t SET a=1", "pending").await;
    sqlx::query("UPDATE approvals SET preview='{\"affected_rows\":7}' WHERE id=$1")
        .bind(id)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"No"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let payload = last_payload().await;
    assert_eq!(payload["reason"], "Test");
    assert_eq!(payload["affected_rows"], 7);

    // The other node turns both private fields off. The very next state
    // change here must not carry them.
    let mut plain = with_reason.clone();
    plain.as_object_mut().unwrap().remove("url");
    plain["include_reason"] = json!(false);
    plain["include_row_count"] = json!(false);
    put_on_other(plain.clone()).await;
    let id = f.approval("UPDATE t SET a=2", "pending").await;
    sqlx::query("UPDATE approvals SET preview='{\"affected_rows\":7}' WHERE id=$1")
        .bind(id)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"No"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let payload = last_payload().await;
    assert_eq!(payload["approval_id"], json!(id));
    assert!(payload.get("reason").is_none(), "{payload}");
    assert!(payload.get("affected_rows").is_none(), "{payload}");

    // Off on the other node: no row here. On again: the next change has one.
    let mut off = plain.clone();
    off["enabled"] = json!(false);
    put_on_other(off).await;
    let before = outbox(&f).await.len();
    rejected(&f).await;
    assert_eq!(outbox(&f).await.len(), before, "off is seen at once");
    put_on_other(plain).await;
    let id = rejected(&f).await;
    assert_eq!(outbox(&f).await.len(), before + 1, "on is seen at once");
    assert_eq!(last_payload().await["approval_id"], json!(id));
    // A deselected event, the same way.
    let mut other_event = with_reason;
    other_event.as_object_mut().unwrap().remove("url");
    other_event["events"] = json!(["approval.created"]);
    put_on_other(other_event).await;
    rejected(&f).await;
    assert_eq!(outbox(&f).await.len(), before + 1);

    // A test notice makes the gateway call an outside host, so a node sends
    // only a few a minute, whoever asks.
    let limit = vda_server::notices::TESTS_PER_MINUTE as usize;
    assert_eq!(receiver.hits().len(), 0);
    for sent in 1..=limit {
        let (s, v) = f
            .request("POST", "/settings/notices/test", &f.admin_cookie, None)
            .await;
        assert_eq!(s, StatusCode::OK, "{sent}: {v}");
        assert_eq!(v["delivered"], true, "{v}");
    }
    for _ in 0..3 {
        let (s, v) = f
            .request("POST", "/settings/notices/test", &f.admin_cookie, None)
            .await;
        assert_eq!(s, StatusCode::TOO_MANY_REQUESTS, "{v}");
        assert_eq!(v["error"]["code"], "rate_limited");
        assert_eq!(v["error"]["details"]["retry_after_seconds"], 60);
    }
    assert_eq!(receiver.hits().len(), limit, "a refused test sends nothing");
    assert!(receiver
        .hits()
        .iter()
        .all(|hit| hit.header("x-visp-gate-event") == "notice.test"));
    // The limit is for everyone: another administrator is refused as well.
    sqlx::query("UPDATE users SET org_role='admin' WHERE id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let (s, _) = f
        .request("POST", "/settings/notices/test", &f.grantor_cookie, None)
        .await;
    assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
    // It is kept per node: the other node still has its own.
    let (s, v) = call(
        &other_app,
        "POST",
        "/api/v1/settings/notices/test",
        &f.admin_cookie,
        None,
        None,
        "127.0.0.1:1234",
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(receiver.hits().len(), limit + 1);
    // Notices themselves are not limited by it.
    let mut rejected_again = notice_body(None, true, "webhook", &["approval.rejected"]);
    rejected_again["include_reason"] = json!(false);
    put_notices(&f, rejected_again).await;
    rejected(&f).await;
    assert!(deliver(&f).await >= 1);
    assert!(receiver
        .hits()
        .iter()
        .any(|hit| hit.header("x-visp-gate-event") == "approval.rejected"));

    other.stop.cancel();
    other.steps.finish().await;
    other_writer.await.unwrap();
    f.close().await;
}

/// A pending request of the grantor with a previewed count of seven rows.
async fn counted(f: &Fixture) -> Uuid {
    let id = f.approval("UPDATE t SET private_column=1", "pending").await;
    sqlx::query("UPDATE approvals SET preview='{\"affected_rows\":7}' WHERE id=$1")
        .bind(id)
        .execute(&f.db)
        .await
        .unwrap();
    id
}
async fn reject(f: &Fixture, id: Uuid) {
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/reject"),
            &f.admin_cookie,
            Some(json!({"note":"Not now"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
}
/// The notices of one request: (event, status, last_error, payload), in order.
async fn notices_of(f: &Fixture, id: Uuid) -> Vec<(String, String, Option<String>, Value)> {
    sqlx::query_as(
        "SELECT event,status,last_error,payload FROM notices WHERE approval_id=$1 ORDER BY seq",
    )
    .bind(id)
    .fetch_all(&f.db)
    .await
    .unwrap()
}

#[tokio::test]
async fn a_settings_change_makes_the_notices_that_wait_agree_with_it() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let first = Receiver::start().await;
    let second = Receiver::start().await;
    new_secret(&f).await;
    let settings = |url: Option<&str>, enabled: bool, format: &str, events: &[&str]| {
        let mut body = notice_body(url, enabled, format, events);
        body["include_reason"] = json!(true);
        body["include_row_count"] = json!(true);
        body
    };
    let both = ["approval.rejected", "approval.withdrawn"];
    let (to_first, to_second) = (first.url("first"), second.url("second"));
    put_notices(&f, settings(Some(&to_first), true, "webhook", &both)).await;

    // A notice that failed once waits for its next attempt. Notices are
    // turned off: it is dropped at once, not left for later.
    first.answer(500);
    let waiting = counted(&f).await;
    reject(&f, waiting).await;
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(first.hits().len(), 1);
    assert_eq!(notices_of(&f, waiting).await[0].1, "pending");
    let off = put_notices(&f, settings(None, false, "webhook", &both)).await;
    assert_eq!(off["delivery"]["pending"], 0, "{off}");
    assert_eq!(off["delivery"]["dead"], 1);
    assert_eq!(off["delivery"]["last_error"], "notices_off");
    let row = &notices_of(&f, waiting).await[0];
    assert_eq!(
        (row.1.as_str(), row.2.as_deref()),
        ("dead", Some("notices_off"))
    );
    // Another address, and on again: the first receiver's notice, with its
    // reason and its count, never reaches the second receiver.
    put_notices(&f, settings(Some(&to_second), true, "webhook", &both)).await;
    all_due(&f).await;
    assert_eq!(deliver(&f).await, 0);
    assert_eq!((first.hits().len(), second.hits().len()), (1, 0));
    let dropped: Value = sqlx::query_scalar(
        "SELECT details->'dropped_notices' FROM audit_log WHERE action='settings.notices'
         ORDER BY created_at LIMIT 1 OFFSET 1",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(
        dropped,
        json!(1),
        "the audit row says how many were dropped"
    );

    // The address changes while notices stay on: the same.
    let moved = counted(&f).await;
    reject(&f, moved).await;
    put_notices(&f, settings(Some(&to_first), true, "webhook", &both)).await;
    let row = &notices_of(&f, moved).await[0];
    assert_eq!(
        (row.1.as_str(), row.2.as_deref()),
        ("dead", Some("address_changed"))
    );
    assert_eq!(deliver(&f).await, 0);
    assert_eq!((first.hits().len(), second.hits().len()), (1, 0));
    // The same address typed again is not a change, and neither is leaving it out.
    let kept = counted(&f).await;
    reject(&f, kept).await;
    put_notices(&f, settings(Some(&to_first), true, "webhook", &both)).await;
    put_notices(&f, settings(None, true, "webhook", &both)).await;
    assert_eq!(notices_of(&f, kept).await[0].1, "pending");

    // The format changes: a body built for one shape is not sent in another.
    put_notices(&f, settings(None, true, "slack", &both)).await;
    let row = &notices_of(&f, kept).await[0];
    assert_eq!(
        (row.1.as_str(), row.2.as_deref()),
        ("dead", Some("format_changed"))
    );
    put_notices(&f, settings(None, true, "webhook", &both)).await;

    // The address is removed: notices go off with it, and what waits is dropped.
    let orphan = counted(&f).await;
    reject(&f, orphan).await;
    let mut removed = settings(Some(""), false, "webhook", &both);
    let (s, v) = f
        .request(
            "PUT",
            "/settings/notices",
            &f.admin_cookie,
            Some(removed.clone()),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["url_set"], false);
    let row = &notices_of(&f, orphan).await[0];
    assert_eq!(
        (row.1.as_str(), row.2.as_deref()),
        ("dead", Some("notices_off"))
    );
    removed["url"] = json!(to_first);
    removed["enabled"] = json!(true);
    put_notices(&f, removed).await;

    // A private field that is switched off leaves the notices that wait.
    first.answer(200);
    let private = counted(&f).await;
    reject(&f, private).await;
    let body = notices_of(&f, private).await[0].3.clone();
    assert_eq!(
        (body["reason"].clone(), body["affected_rows"].clone()),
        (json!("Test"), json!(7))
    );
    let mut plain = settings(None, true, "webhook", &both);
    plain["include_reason"] = json!(false);
    put_notices(&f, plain.clone()).await;
    let row = notices_of(&f, private).await[0].clone();
    assert_eq!(row.1, "pending");
    assert!(row.3.get("reason").is_none(), "{}", row.3);
    assert_eq!(row.3["affected_rows"], 7);
    plain["include_row_count"] = json!(false);
    put_notices(&f, plain.clone()).await;
    let row = notices_of(&f, private).await[0].clone();
    assert!(row.3.get("affected_rows").is_none() && row.3.get("reason").is_none());
    assert_eq!(deliver(&f).await, 1);
    let sent = first.hits().pop().unwrap();
    assert_eq!(sent.json()["approval_id"], json!(private));
    assert!(!sent.text().contains("reason") && !sent.text().contains("affected_rows"));
    assert!(!sent.text().contains("Test"), "{}", sent.text());

    // An event that is deselected: its notices are dropped, the others stay.
    let rejected_one = counted(&f).await;
    reject(&f, rejected_one).await;
    let withdrawn_one = f.approval("UPDATE t SET a=1", "pending").await;
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{withdrawn_one}/withdraw"),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let mut one_event = plain.clone();
    one_event["events"] = json!(["approval.withdrawn"]);
    put_notices(&f, one_event).await;
    let row = &notices_of(&f, rejected_one).await[0];
    assert_eq!(
        (row.1.as_str(), row.2.as_deref()),
        ("dead", Some("event_off"))
    );
    assert_eq!(notices_of(&f, withdrawn_one).await[0].1, "pending");
    let hits = first.hits().len();
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(first.hits().len(), hits + 1);
    assert_eq!(
        first.hits().pop().unwrap().json()["event"],
        "approval.withdrawn"
    );
    // What was delivered before any of this is not touched.
    let sent: i64 = sqlx::query_scalar("SELECT count(*) FROM notices WHERE status='sent'")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(sent, 2);
    assert_eq!(
        second.hits().len(),
        0,
        "nothing ever reached the other receiver"
    );

    // State changes that are under way while notices are turned off: none of
    // them leaves a notice waiting behind the change.
    put_notices(&f, settings(None, true, "webhook", &both)).await;
    let mut ids = Vec::new();
    for _ in 0..16 {
        ids.push(counted(&f).await);
    }
    let rejects = futures::future::join_all(ids.iter().map(|id| reject(&f, *id)));
    let turn_off = async {
        tokio::task::yield_now().await;
        put_notices(&f, settings(None, false, "webhook", &both)).await;
    };
    tokio::join!(rejects, turn_off);
    let waiting: i64 = sqlx::query_scalar("SELECT count(*) FROM notices WHERE status='pending'")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(waiting, 0, "no notice waits after notices were turned off");
    let reasons: Vec<Option<String>> = sqlx::query_scalar(
        "SELECT last_error FROM notices WHERE approval_id=ANY($1) AND status='dead'",
    )
    .bind(&ids)
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert!(reasons.iter().all(|r| r.as_deref() == Some("notices_off")));
    f.close().await;
}

/// A notice is on the wire, to a slow receiver, while the settings change.
/// The change finds its row waiting and drops it; the record must still say
/// what happened to the request that was already sent.
#[tokio::test]
async fn a_notice_on_the_wire_during_a_settings_change_is_recorded_as_it_went() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let slow = Receiver::start().await;
    let other = Receiver::start().await;
    new_secret(&f).await;
    let events = ["approval.rejected"];
    let (to_slow, to_other) = (slow.url("slow"), other.url("other"));
    put_notices(&f, notice_body(Some(&to_slow), true, "webhook", &events)).await;
    slow.delay.store(1500, std::sync::atomic::Ordering::SeqCst);
    // (status, attempts, last_error, whether it has a time of delivery)
    type Row = (String, i32, Option<String>, bool);
    const ROW: &str =
        "SELECT status,attempts,last_error,sent_at IS NOT NULL FROM notices WHERE approval_id=$1";
    // The settings change as soon as the receiver holds `hits` requests.
    let change_when = |hits: usize, body: Value| {
        let (f, slow) = (&f, &slow);
        async move {
            for _ in 0..500 {
                if slow.hits().len() >= hits {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            assert_eq!(slow.hits().len(), hits, "the notice is on the wire");
            put_notices(f, body).await
        }
    };

    // Delivered: the old receiver got it, so it is sent, with its attempt.
    let delivered = rejected(&f).await;
    let (claimed, changed) = tokio::join!(
        deliver(&f),
        change_when(1, notice_body(Some(&to_other), true, "webhook", &events))
    );
    assert_eq!(claimed, 1);
    assert_eq!(
        changed["delivery"]["dead"], 1,
        "the change dropped the row while the request was on the wire: {changed}"
    );
    let row: Row = sqlx::query_as(ROW)
        .bind(delivered)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(row, ("sent".to_owned(), 1, None, true));
    let (s, after) = f
        .request("GET", "/settings/notices", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        (&after["delivery"]["pending"], &after["delivery"]["dead"]),
        (&json!(0), &json!(0)),
        "{after}"
    );

    // Failed: it stays as the change left it, and is not tried again.
    put_notices(&f, notice_body(Some(&to_slow), true, "webhook", &events)).await;
    slow.answer(500);
    let failed = rejected(&f).await;
    let (claimed, _) = tokio::join!(
        deliver(&f),
        change_when(2, notice_body(Some(&to_other), true, "webhook", &events))
    );
    assert_eq!(claimed, 1);
    let row: Row = sqlx::query_as(ROW)
        .bind(failed)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(
        row,
        (
            "dead".to_owned(),
            0,
            Some("address_changed".to_owned()),
            false
        )
    );
    let due: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM notices WHERE status='pending' OR next_attempt_at>now()+interval '70 seconds'",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(due, 0, "no retry is scheduled");
    all_due(&f).await;
    assert_eq!(deliver(&f).await, 0);
    assert_eq!((slow.hits().len(), other.hits().len()), (2, 0));
    // The first row was not touched by any of this.
    let row: Row = sqlx::query_as(ROW)
        .bind(delivered)
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(row, ("sent".to_owned(), 1, None, true));
    f.close().await;
}

/// A notice that waits behind an earlier one of its request is not left due:
/// a worker would read it on every pass. It gets the time of the earlier
/// one's next attempt, and is due again as soon as nothing is before it.
#[tokio::test]
async fn a_notice_held_back_by_an_earlier_one_is_not_due_until_that_one_is() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let receiver = Receiver::start().await;
    new_secret(&f).await;
    let both = ["approval.approved", "approval.withdrawn"];
    let url = receiver.url("h");
    put_notices(&f, notice_body(Some(&url), true, "webhook", &both)).await;
    let act = |id: Uuid, action: &'static str| {
        let f = &f;
        async move {
            let (cookie, body) = match action {
                "approve" => (&f.admin_cookie, Some(json!({}))),
                _ => (&f.grantor_cookie, None),
            };
            let path = format!("/approvals/{id}/{action}");
            let (s, v) = f.request("POST", &path, cookie, body).await;
            assert_eq!(s, StatusCode::OK, "{action}: {v}");
        }
    };
    // For each notice of a request, in order: (status, seconds until it is
    // due, whether it is due exactly when the first one is).
    let waits = |id: Uuid| {
        let db = f.db.clone();
        async move {
            sqlx::query_as::<_, (String, f64, bool)>(
                "SELECT status,extract(epoch FROM next_attempt_at-now())::float8,
                 next_attempt_at=first_value(next_attempt_at) OVER (ORDER BY seq)
                 FROM notices WHERE approval_id=$1 ORDER BY seq",
            )
            .bind(id)
            .fetch_all(&db)
            .await
            .unwrap()
        }
    };
    let due_now = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM notices WHERE status='pending' AND next_attempt_at<=now()",
        )
        .fetch_one(&f.db)
        .await
        .unwrap()
    };
    let fail_first = |id: Uuid| {
        let f = &f;
        async move {
            sqlx::query("UPDATE notices SET next_attempt_at=now() WHERE approval_id=$1 AND event='approval.approved'")
                .bind(id)
                .execute(&f.db)
                .await
                .unwrap();
            assert_eq!(deliver(f).await, 1);
        }
    };

    // The first notice fails once: it waits about 30 s, less than a lease,
    // so a notice written behind it is due at once and only held back.
    receiver.answer(500);
    let one = f.approval("UPDATE t SET a=1", "pending").await;
    act(one, "approve").await;
    assert_eq!(deliver(&f).await, 1);
    act(one, "withdraw").await;
    let rows = waits(one).await;
    assert!((20.0..40.0).contains(&rows[0].1), "{rows:?}");
    assert!(rows[1].1 <= 0.0, "{rows:?}");
    assert_eq!(deliver(&f).await, 0, "held back, as before");
    // It fails again: the one behind it gets the time of the next attempt.
    fail_first(one).await;
    let rows = waits(one).await;
    assert!((70.0..110.0).contains(&rows[0].1), "{rows:?}");
    assert!(rows[1].2, "the second waits exactly as long: {rows:?}");
    assert_eq!(due_now().await, 0, "nothing is left for a worker to read");
    assert_eq!(deliver(&f).await, 0);

    // A notice written behind one that waits that long starts with its time.
    let two = f.approval("UPDATE t SET a=2", "pending").await;
    act(two, "approve").await;
    assert_eq!(deliver(&f).await, 1);
    fail_first(two).await;
    act(two, "withdraw").await;
    let rows = waits(two).await;
    assert!(rows[0].1 > 70.0 && rows[1].2, "{rows:?}");
    assert_eq!(due_now().await, 0);

    // The wait of the first request passes and the receiver is back: the
    // first notice, and then the second with no further wait.
    receiver.answer(200);
    sqlx::query(
        "UPDATE notices SET next_attempt_at=next_attempt_at-interval '10 minutes' WHERE approval_id=$1",
    )
    .bind(one)
    .execute(&f.db)
    .await
    .unwrap();
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(deliver(&f).await, 1);
    let rows = waits(one).await;
    assert_eq!((rows[0].0.as_str(), rows[1].0.as_str()), ("sent", "sent"));

    // The event of the notice that waits is deselected: it is dropped, and
    // the one behind it is due at once, not when the dropped one would have been.
    let before = receiver.hits().len();
    put_notices(
        &f,
        notice_body(None, true, "webhook", &["approval.withdrawn"]),
    )
    .await;
    let rows = waits(two).await;
    assert_eq!(
        (rows[0].0.as_str(), rows[1].0.as_str()),
        ("dead", "pending")
    );
    assert!(rows[1].1 <= 0.0, "{rows:?}");
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(waits(two).await[1].0, "sent");
    assert_eq!(receiver.hits().len(), before + 1);
    assert_eq!(
        receiver.hits().pop().unwrap().json()["event"],
        "approval.withdrawn"
    );

    // The first notice is dropped while its failing attempt is on the wire:
    // the failure is not recorded, and the notice behind it is not given
    // the time of a dead notice's next attempt. It is due.
    put_notices(&f, notice_body(None, true, "webhook", &both)).await;
    receiver.answer(500);
    receiver
        .delay
        .store(1500, std::sync::atomic::Ordering::SeqCst);
    let three = f.approval("UPDATE t SET a=3", "pending").await;
    act(three, "approve").await;
    act(three, "withdraw").await;
    let before = receiver.hits().len();
    let deselect = async {
        for _ in 0..500 {
            if receiver.hits().len() > before {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(receiver.hits().len(), before + 1, "on the wire");
        put_notices(
            &f,
            notice_body(None, true, "webhook", &["approval.withdrawn"]),
        )
        .await;
    };
    let (claimed, ()) = tokio::join!(deliver(&f), deselect);
    assert_eq!(claimed, 1);
    let rows = waits(three).await;
    assert_eq!(
        (rows[0].0.as_str(), rows[1].0.as_str()),
        ("dead", "pending")
    );
    assert!(rows[1].1 <= 0.0, "not held back by a dead notice: {rows:?}");
    let error: Option<String> = sqlx::query_scalar(
        "SELECT last_error FROM notices WHERE approval_id=$1 ORDER BY seq LIMIT 1",
    )
    .bind(three)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(error.as_deref(), Some("event_off"));
    receiver.delay.store(0, std::sync::atomic::Ordering::SeqCst);
    receiver.answer(200);
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(waits(three).await[1].0, "sent");
    f.close().await;
}

#[tokio::test]
async fn the_notices_of_one_request_arrive_in_order_and_requests_do_not_wait_for_each_other() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let receiver = Receiver::start().await;
    new_secret(&f).await;
    let events = [
        "approval.approved",
        "approval.withdrawn",
        "approval.rejected",
    ];
    put_notices(
        &f,
        notice_body(Some(&receiver.url("o")), true, "webhook", &events),
    )
    .await;
    // One request, two state changes: approved, then withdrawn by its owner.
    let twice = |f: &Fixture| {
        let (db, app) = (f.db.clone(), f.app.clone());
        let (admin, grantor) = (f.admin_cookie.clone(), f.grantor_cookie.clone());
        let (cluster, requester) = (f.cluster, f.grantor);
        async move {
            let id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO approvals(id,cluster_id,requester_id,sql,reason,analysis,status)
                VALUES ($1,$2,$3,'UPDATE t SET a=1','Test','{}','pending')",
            )
            .bind(id)
            .bind(cluster)
            .bind(requester)
            .execute(&db)
            .await
            .unwrap();
            for (action, cookie, body) in [
                ("approve", &admin, Some(json!({}))),
                ("withdraw", &grantor, None),
            ] {
                let path = format!("/api/v1/approvals/{id}/{action}");
                let (s, v) = call(&app, "POST", &path, cookie, body, None, "127.0.0.1:1234").await;
                assert_eq!(s, StatusCode::OK, "{action}: {v}");
            }
            id
        }
    };
    let events_for = |id: Uuid| {
        receiver
            .hits()
            .iter()
            .map(Hit::json)
            .filter(|body| body["approval_id"] == json!(id))
            .map(|body| {
                (
                    body["event"].as_str().unwrap().to_owned(),
                    body["sequence"].as_i64().unwrap(),
                )
            })
            .collect::<Vec<_>>()
    };

    // The receiver fails. Only the first notice is tried, again and again;
    // the second waits behind it and is never sent ahead of it.
    receiver.answer(500);
    let held = twice(&f).await;
    for attempt in 1..=3 {
        all_due(&f).await;
        let (a, b, c) = tokio::join!(deliver(&f), deliver(&f), deliver(&f));
        assert_eq!(
            a + b + c,
            1,
            "attempt {attempt}: one notice of the request at a time"
        );
        let rows = notices_of(&f, held).await;
        assert_eq!(rows[0].2.as_deref(), Some("http_500"));
        assert_eq!((rows[1].1.as_str(), rows[1].2.clone()), ("pending", None));
    }
    assert!(events_for(held)
        .iter()
        .all(|(event, _)| event == "approval.approved"));
    assert_eq!(events_for(held).len(), 3);
    // The receiver recovers: the first, then the second.
    receiver.answer(200);
    all_due(&f).await;
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(deliver(&f).await, 0);
    let seen = events_for(held);
    let last: Vec<&str> = seen[seen.len() - 2..]
        .iter()
        .map(|(event, _)| event.as_str())
        .collect();
    assert_eq!(last, ["approval.approved", "approval.withdrawn"]);
    assert!(seen[seen.len() - 1].1 > seen[seen.len() - 2].1, "{seen:?}");
    // Every attempt of one notice has the same sequence.
    assert!(seen[..4].iter().all(|(_, sequence)| *sequence == seen[0].1));

    // A first notice that is given up lets the second one go.
    receiver.answer(500);
    let given_up = twice(&f).await;
    sqlx::query("UPDATE notices SET attempts=5 WHERE approval_id=$1 AND event='approval.approved'")
        .bind(given_up)
        .execute(&f.db)
        .await
        .unwrap();
    assert_eq!(deliver(&f).await, 1);
    let rows = notices_of(&f, given_up).await;
    assert_eq!(
        (rows[0].1.as_str(), rows[1].1.as_str()),
        ("dead", "pending")
    );
    receiver.answer(200);
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(notices_of(&f, given_up).await[1].1, "sent");
    assert_eq!(events_for(given_up).last().unwrap().0, "approval.withdrawn");

    // A slow receiver and several workers: still first, then second.
    receiver
        .delay
        .store(150, std::sync::atomic::Ordering::SeqCst);
    let slow = twice(&f).await;
    let mut handled = 0;
    while handled < 2 {
        let (a, b, c) = tokio::join!(deliver(&f), deliver(&f), deliver(&f));
        assert!(
            a + b + c <= 1,
            "two notices of one request were sent at once"
        );
        handled += a + b + c;
    }
    let seen = events_for(slow);
    assert_eq!(
        seen.iter()
            .map(|(event, _)| event.as_str())
            .collect::<Vec<_>>(),
        ["approval.approved", "approval.withdrawn"]
    );
    assert!(seen[0].1 < seen[1].1);

    // Different requests do not wait for each other: eight notices to a
    // receiver that takes 300 ms each go out several at a time.
    receiver
        .delay
        .store(300, std::sync::atomic::Ordering::SeqCst);
    receiver.peak.store(0, std::sync::atomic::Ordering::SeqCst);
    let mut ids = Vec::new();
    for _ in 0..8 {
        ids.push(rejected(&f).await);
    }
    let before = receiver.hits().len();
    let started = std::time::Instant::now();
    assert_eq!(deliver(&f).await, 8);
    let took = started.elapsed();
    assert_eq!(receiver.hits().len(), before + 8);
    let peak = receiver.peak.load(std::sync::atomic::Ordering::SeqCst);
    assert!(
        (2..=4).contains(&peak),
        "at most four at once, and more than one: {peak}"
    );
    assert!(took < std::time::Duration::from_millis(2200), "{took:?}");
    // One of them fails: only that request waits, the others are delivered.
    receiver.delay.store(0, std::sync::atomic::Ordering::SeqCst);
    receiver.answer(500);
    let stuck = twice(&f).await;
    assert_eq!(deliver(&f).await, 1);
    receiver.answer(200);
    let free = twice(&f).await;
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(deliver(&f).await, 1);
    assert_eq!(
        events_for(free)
            .iter()
            .map(|(event, _)| event.as_str())
            .collect::<Vec<_>>(),
        ["approval.approved", "approval.withdrawn"]
    );
    let rows = notices_of(&f, stuck).await;
    assert_eq!(
        (rows[0].1.as_str(), rows[1].1.as_str()),
        ("pending", "pending")
    );
    assert_eq!(events_for(stuck).len(), 1);
    f.close().await;
}

#[tokio::test]
async fn settings_that_this_version_cannot_read_stop_notices_without_losing_any() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let receiver = Receiver::start().await;
    new_secret(&f).await;
    put_notices(
        &f,
        notice_body(
            Some(&receiver.url("u")),
            true,
            "webhook",
            &["approval.rejected"],
        ),
    )
    .await;
    rejected(&f).await;
    rejected(&f).await;
    // A newer version writes a format that this one does not know.
    sqlx::query(
        "UPDATE settings SET value=jsonb_set(value,'{format}','\"teams\"') WHERE key='notices'",
    )
    .execute(&f.db)
    .await
    .unwrap();
    let stored = || async {
        sqlx::query_scalar::<_, String>("SELECT value::text FROM settings WHERE key='notices'")
            .fetch_one(&f.db)
            .await
            .unwrap()
    };
    let before = stored().await;
    // The worker sends nothing and drops nothing.
    for _ in 0..3 {
        assert_eq!(deliver(&f).await, 0);
    }
    let rows = outbox(&f).await;
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|row| (row.2.as_str(), row.3, row.4.as_deref()) == ("pending", 0, None)));
    assert_eq!(receiver.hits().len(), 0);
    // A request still changes state; it writes no notice.
    let id = f.approval("UPDATE t SET a=1", "pending").await;
    reject(&f, id).await;
    assert_eq!(outbox(&f).await.len(), 2);
    let expiring = f.approval("UPDATE t SET a=2", "pending").await;
    sqlx::query("UPDATE approvals SET expires_at=now()-interval '1 second' WHERE id=$1")
        .bind(expiring)
        .execute(&f.db)
        .await
        .unwrap();
    vda_server::health::recover_executions(&f.state)
        .await
        .unwrap();
    assert_eq!(outbox(&f).await.len(), 2);
    // Nothing reads the settings as "off", and nothing overwrites them.
    for (method, path, body) in [
        ("GET", "/settings/notices", None),
        (
            "PUT",
            "/settings/notices",
            Some(notice_body(
                Some("https://hooks.example/x"),
                false,
                "slack",
                &[],
            )),
        ),
        ("POST", "/settings/notices/secret", None),
        ("POST", "/settings/notices/test", None),
    ] {
        let (s, v) = f.request(method, path, &f.admin_cookie, body).await;
        assert_eq!(s, StatusCode::CONFLICT, "{method} {path}: {v}");
        assert_eq!(v["error"]["code"], "settings_unreadable", "{v}");
        assert!(!v.to_string().contains("secret\":"), "{v}");
    }
    assert_eq!(
        stored().await,
        before,
        "the stored settings were not touched"
    );
    assert_eq!(receiver.hits().len(), 0);
    // Readable again: the notices that waited are delivered.
    sqlx::query(
        "UPDATE settings SET value=jsonb_set(value,'{format}','\"webhook\"') WHERE key='notices'",
    )
    .execute(&f.db)
    .await
    .unwrap();
    let (s, v) = f
        .request("GET", "/settings/notices", &f.admin_cookie, None)
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["delivery"]["pending"], 2);
    assert_eq!(deliver(&f).await, 2);
    assert_eq!(receiver.hits().len(), 2);
    f.close().await;
}

/// The start of the answer that replaces a database message that may quote
/// a masked value.
const HIDDEN_START: &str =
    "Query failed. The database's message is hidden because it could contain values from masked columns.";

/// Whether an error answer is the hidden one and holds none of `values`.
fn assert_hidden(v: &Value, values: &[&str], context: &str) {
    let message = v["error"]["message"].as_str().unwrap_or_default();
    assert!(message.starts_with(HIDDEN_START), "{context}: {v}");
    let text = v.to_string();
    for value in values {
        assert!(!text.contains(value), "{context}: {value} in {text}");
    }
}

/// Statements that the database refuses while running, on a value it read:
/// a value cast to a catalog type comes back as a "name" in an error whose
/// code is a name or syntax error. Found by review on PostgreSQL 14; each
/// one showed a masked value before. `{c}` is the table of customers.
fn leaking_statements(c: &str) -> Vec<String> {
    let letters = ('a'..='z')
        .map(|letter| format!("'{letter}'"))
        .collect::<Vec<_>>()
        .join(",");
    vec![
        format!("SELECT id FROM {c} WHERE id = 1 AND ('#' || phone)::regoper IS NULL"),
        format!("SELECT id FROM {c} WHERE id = 1 AND ('$' || phone)::regoper IS NULL"),
        format!("SELECT id FROM {c} WHERE id = 1 AND ('#' || phone)::regoperator IS NULL"),
        format!(
            r#"SELECT id FROM {c} WHERE id = 1 AND ('"line ' || phone || '".a.b.c')::regproc IS NULL"#
        ),
        // One query reads a whole value against an alphabet the statement wrote.
        format!(
            "SELECT id FROM {c} WHERE id = 1 AND (array_to_string(regexp_split_to_array(replace(email,'.','_'), ''), '.'))::regproc IS NULL AND 'names' NOT IN ({letters},'_','@')"
        ),
        // One character a query, against digits the statement wrote.
        format!(
            "SELECT id FROM {c} WHERE id = 1 AND substr(phone,1,1)::regclass IS NULL AND id NOT IN (0,1,2,3,4,5,6,7,8,9)"
        ),
        // Values equal to a keyword of the statement and to a type name.
        format!("SELECT id FROM {c} WHERE id = 2 AND phone::regclass IS NULL"),
        format!("SELECT id FROM {c} WHERE id = 2 AND email::regclass IS NULL"),
        format!("SELECT id FROM {c} WHERE email::regclass IS NULL"),
        format!("SELECT id FROM {c} WHERE phone::regclass IS NULL"),
        // A failed cast quotes the value.
        format!("SELECT email::integer FROM {c}"),
    ]
}

/// A masked bare column name (`email`) covers every table. A statement the
/// database refuses while preparing it (a mistyped name, a type mismatch)
/// gets the database's own words; one refused while running, on a value it
/// read, gets the hidden sentence, on every path.
#[tokio::test]
async fn database_errors_are_shown_only_when_raised_while_preparing() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    // The name must not hold a masked value by chance: "555" is one, below.
    let suffix = Uuid::new_v4().simple().to_string().replace('5', "a");
    let (orders, customers) = (
        format!("vda_orders_{suffix}"),
        format!("vda_customers_{suffix}"),
    );
    let mut leftovers = Cleanup::new(
        &target_url,
        vec![
            format!("DROP DOMAIN IF EXISTS vda_dleak_{suffix}"),
            format!("DROP FUNCTION IF EXISTS vda_leakfn_{suffix}(integer)"),
            format!("DROP TABLE IF EXISTS {orders}, {customers}"),
        ],
    );
    for sql in [
        format!("CREATE TABLE {orders}(id integer PRIMARY KEY,total numeric,note text)"),
        format!("INSERT INTO {orders} VALUES (1,10,'first'),(2,20,'second')"),
        format!(
            "CREATE TABLE {customers}(id integer PRIMARY KEY,email text UNIQUE,phone text,g integer GENERATED ALWAYS AS (id * 2) STORED)"
        ),
        format!(
            "INSERT INTO {customers} VALUES (1,'alice@secret.example','5550100'),(2,'integer','select')"
        ),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let values = ["alice", "secret", "5550100", "555", "a.l.i.c.e"];
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into(), "phone".into()];
    policy.require_approval_for_writes = false;
    f.policy(&policy).await;
    let query_path = format!("/clusters/{}/query", f.cluster);
    let query = |sql: String| {
        let path = query_path.clone();
        let f = &f;
        async move {
            f.request("POST", &path, &f.admin_cookie, Some(json!({ "sql": sql })))
                .await
        }
    };
    let last_error = || async {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT error FROM query_history ORDER BY created_at DESC LIMIT 1",
        )
        .fetch_one(&f.db)
        .await
        .unwrap()
    };
    // Refused while preparing: the database's own words, in the answer and
    // in history, also on a table with masked columns.
    let readable = [
        (
            format!("SELECT id, total FROM {orders} WHERE no_such_column = 1"),
            r#"column "no_such_column" does not exist"#.to_owned(),
        ),
        (
            format!("SELECT * FROM vda_none_{suffix}"),
            format!(r#"relation "vda_none_{suffix}" does not exist"#),
        ),
        (
            format!("SELECT nope FROM {customers}"),
            r#"column "nope" does not exist"#.to_owned(),
        ),
        (
            format!("SELECT id FROM {orders} o JOIN {customers} c ON true"),
            r#"column reference "id" is ambiguous"#.to_owned(),
        ),
        (
            format!("SELECT note FROM {orders} o GROUP BY o.total"),
            r#"column "o.note" must appear in the GROUP BY clause or be used in an aggregate function"#.to_owned(),
        ),
        (
            format!("SELECT id FROM {customers} WHERE id = phone"),
            "operator does not exist: integer = text".to_owned(),
        ),
        (
            format!("SELECT vda_none_{suffix}(id) FROM {customers}"),
            format!("function vda_none_{suffix}(integer) does not exist"),
        ),
        (
            format!("SELECT id::vda_none_{suffix} FROM {customers}"),
            format!(r#"type "vda_none_{suffix}" does not exist"#),
        ),
        (
            format!("SELECT 1 FROM vda_none_{suffix}.t"),
            format!(r#"relation "vda_none_{suffix}.t" does not exist"#),
        ),
        (
            format!("SELECT id FROM {orders} UNION SELECT id, note FROM {orders}"),
            "each UNION query must have the same number of columns".to_owned(),
        ),
        (
            format!("SELECT id FROM {customers} WHERE id = ANY(phone)"),
            "op ANY/ALL (array) requires array on right side".to_owned(),
        ),
        (
            format!("UPDATE {customers} SET g = 1 WHERE id = 1"),
            r#"column "g" can only be updated to DEFAULT"#.to_owned(),
        ),
    ];
    for (sql, message) in &readable {
        let (s, v) = query(sql.clone()).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_eq!(v["error"]["code"], "upstream", "{v}");
        assert_eq!(v["error"]["message"], message.as_str(), "{sql}: {v}");
        assert_eq!(last_error().await.as_deref(), Some(message.as_str()));
    }
    // Refused while running, on a value: hidden in the answer and in history.
    for sql in leaking_statements(&customers) {
        let (s, v) = query(sql.clone()).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_eq!(v["error"]["code"], "upstream", "{v}");
        assert_hidden(&v, &values, &sql);
        let stored = last_error().await.unwrap();
        assert!(stored.starts_with(HIDDEN_START), "{sql}: {stored}");
    }
    // Fail closed: refused while preparing, but with a code that is not a
    // name or syntax error (a literal that is not a number), and a unique
    // violation, raised while running.
    for sql in [
        format!("SELECT 'not a number'::integer FROM {customers}"),
        format!("INSERT INTO {customers} VALUES (3,'alice@secret.example','1')"),
    ] {
        let (s, v) = query(sql.clone()).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_hidden(&v, &values, &sql);
    }
    // A write request: its dry run reports a mistyped column, and hides a
    // failure on a value.
    let (s, v) = request_write(&f, &format!("UPDATE {orders} SET nosuch=1 WHERE id=1")).await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_eq!(
        v["error"]["message"],
        format!(r#"column "nosuch" of relation "{orders}" does not exist"#),
        "{v}"
    );
    let (s, v) = request_write(
        &f,
        &format!("UPDATE {customers} SET phone = (email::integer)::text WHERE id = 1"),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_hidden(&v, &values, "dry run");
    // An agent reads the same: the database's words with a fix it can act
    // on, or the hidden sentence.
    let agent = new_agent(&f, &f.grantor_cookie, "Typist", "read").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    for (sql, message) in readable.iter().take(4) {
        let (failed, v) = tool(
            &f,
            &token,
            "run_query",
            json!({"task":"Read the totals","database":f.cluster,"sql":sql}),
        )
        .await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["code"], "upstream", "{v}");
        assert_eq!(v["error"]["message"], message.as_str(), "{v}");
        assert_eq!(v["error"]["fix"]["action"], "rewrite_sql", "{v}");
    }
    for sql in leaking_statements(&customers) {
        let (failed, v) = tool(
            &f,
            &token,
            "run_query",
            json!({"task":"Read the customers","database":f.cluster,"sql":sql}),
        )
        .await;
        assert!(failed, "{v}");
        if v["error"]["code"] == "too_many_denials" {
            break;
        }
        assert_eq!(v["error"]["code"], "upstream", "{sql}: {v}");
        assert_hidden(&v, &values, &sql);
        assert_eq!(v["error"]["fix"]["action"], "rewrite_sql", "{v}");
        assert!(
            v["error"]["fix"]["hint"]
                .as_str()
                .unwrap()
                .contains("values"),
            "{v}"
        );
    }
    // Nothing of a value reached history, for any of these.
    let stored: Vec<Option<String>> =
        sqlx::query_scalar("SELECT error FROM query_history WHERE error IS NOT NULL")
            .fetch_all(&f.db)
            .await
            .unwrap();
    for error in stored.into_iter().flatten() {
        for value in values {
            assert!(!error.contains(value), "{error}");
        }
    }
    // A query that touches no masked data behaves as before: every database
    // error keeps its own words, also one raised while running, on the
    // console, for an agent and in history. With no masked column at all,
    // and with a mask qualified by another table.
    for masked in [vec![], vec![format!("{customers}.email")]] {
        let mut policy = Policy::for_environment("development");
        policy.masked_columns = masked.clone();
        policy.require_approval_for_writes = false;
        f.policy(&policy).await;
        let reads = [
            (
                format!("SELECT id FROM {orders} WHERE note::regclass IS NULL"),
                r#"relation "first" does not exist"#.to_owned(),
            ),
            (
                format!("SELECT 1/(id-1) FROM {orders}"),
                "division by zero".to_owned(),
            ),
        ];
        let write = (
            format!("INSERT INTO {orders} VALUES (1, 1, 'x')"),
            format!(r#"duplicate key value violates unique constraint "{orders}_pkey""#),
        );
        for (sql, message) in reads.iter().chain([&write]) {
            let (s, v) = query(sql.clone()).await;
            assert_eq!(s, StatusCode::BAD_GATEWAY, "{masked:?} {sql}: {v}");
            assert_eq!(v["error"]["message"], message.as_str(), "{masked:?} {sql}");
            assert_eq!(last_error().await.as_deref(), Some(message.as_str()));
        }
        for (sql, message) in &reads {
            let (failed, v) = tool(
                &f,
                &token,
                "run_query",
                json!({"task":"Read the orders","database":f.cluster,"sql":sql}),
            )
            .await;
            assert!(failed, "{v}");
            assert_eq!(
                v["error"]["message"],
                message.as_str(),
                "{masked:?} {sql}: {v}"
            );
            assert_eq!(last_error().await.as_deref(), Some(message.as_str()));
        }
    }
    // A type that a database administrator wrote can run code while the
    // statement is prepared: a domain's CHECK is evaluated when a literal is
    // coerced to an array of the domain. If that code reads rows, its error
    // is raised while preparing and is shown: the residual of THREAT-MODEL
    // I2 about functions defined in the database. This pins the behaviour so
    // that a change to it is a conscious one.
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into(), "phone".into()];
    f.policy(&policy).await;
    let (function, domain) = (
        format!("vda_leakfn_{suffix}"),
        format!("vda_dleak_{suffix}"),
    );
    for sql in [
        format!(
            "CREATE FUNCTION {function}(v integer) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM (SELECT phone FROM {customers} WHERE id = 1)::regclass; RETURN true; END $$"
        ),
        format!("CREATE DOMAIN {domain} AS integer CHECK ({function}(VALUE))"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let (s, v) = query(format!(
        "SELECT id FROM {customers} WHERE '{{1}}'::{domain}[] IS NULL"
    ))
    .await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_eq!(
        v["error"]["message"], r#"relation "5550100" does not exist"#,
        "{v}"
    );
    for sql in [
        format!("DROP DOMAIN {domain}"),
        format!("DROP FUNCTION {function}(integer)"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    for table in [&orders, &customers] {
        sqlx::query(&format!("DROP TABLE {table}"))
            .execute(&target)
            .await
            .unwrap();
    }
    leftovers.disarm();
    f.close().await;
}

/// A dry run reads the target rows up to one more than the write may
/// change. When more match, a later row can fail on a value; that error was
/// left unread and came back as the next statement's error while preparing,
/// so it was shown. It is an error while running, and hidden.
#[tokio::test]
async fn a_dry_run_that_stops_early_hides_the_error_of_a_later_row() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let c = format!("vda_stop_{}", Uuid::new_v4().simple());
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {c}")]);
    for sql in [
        format!("CREATE TABLE {c}(id integer PRIMARY KEY,email text,phone text,note text)"),
        format!(
            "INSERT INTO {c} SELECT n, 'u' || n || '@kx9hidden', CASE WHEN n >= 3 THEN 'qqsecret' || n ELSE '1' END, 'n'
             FROM generate_series(1, 12) AS n"
        ),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into(), "phone".into()];
    policy.max_affected_rows = 2;
    f.policy(&policy).await;
    for sql in [
        format!(
            "UPDATE {c} SET note = 'x' WHERE CASE WHEN id >= 6 THEN (phone)::regclass IS NULL ELSE true END"
        ),
        format!(
            "UPDATE {c} SET note = 'x' WHERE CASE WHEN id >= 6 THEN (email)::regclass IS NULL ELSE true END"
        ),
        format!(
            "DELETE FROM {c} WHERE CASE WHEN id >= 6 THEN ('#' || phone)::regoper IS NULL ELSE true END"
        ),
    ] {
        let (s, v) = request_write(&f, &sql).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_hidden(&v, &["qqsecret", "kx9hidden"], &sql);
        let stored: String = sqlx::query_scalar(
            "SELECT error FROM query_history WHERE sql=$1 ORDER BY created_at DESC LIMIT 1",
        )
        .bind(&sql)
        .fetch_one(&f.db)
        .await
        .unwrap();
        assert!(stored.starts_with(HIDDEN_START), "{sql}: {stored}");
    }
    sqlx::query(&format!("DROP TABLE {c}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// Before an agent's write is previewed, the gateway asks the database which
/// functions the statement calls, by making a temporary view of its read.
/// That coerces literals as a prepare does, so a domain's CHECK that a
/// database administrator wrote runs there, and can read a row. On a cluster
/// whose policy masks any column, every database error of that check is
/// hidden; with no mask it is shown as before.
#[tokio::test]
async fn the_function_check_of_a_preview_hides_what_a_domain_check_read() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let suffix = Uuid::new_v4().simple().to_string();
    let (c, function, domain) = (
        format!("vda_dcheck_{suffix}"),
        format!("vda_leakfn_{suffix}"),
        format!("vda_dleak_{suffix}"),
    );
    let mut leftovers = Cleanup::new(
        &target_url,
        vec![
            format!("DROP DOMAIN IF EXISTS {domain}"),
            format!("DROP FUNCTION IF EXISTS {function}(integer)"),
            format!("DROP TABLE IF EXISTS {c}, {c}_plain"),
        ],
    );
    for sql in [
        format!("CREATE TABLE {c}(id integer PRIMARY KEY,email text,phone text,note text)"),
        format!("INSERT INTO {c} VALUES (1,'a@x.example','pg_class','n'),(2,'b@x.example','1','n')"),
        format!("CREATE TABLE {c}_plain(id integer PRIMARY KEY,note text)"),
        format!("INSERT INTO {c}_plain VALUES (1,'n')"),
        format!(
            "CREATE FUNCTION {function}(v integer) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM (SELECT phone FROM {c} WHERE id = 1)::regclass; RETURN true; END $$"
        ),
        format!("CREATE DOMAIN {domain} AS integer CHECK ({function}(VALUE))"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    let agent = new_agent(&f, &f.grantor_cookie, "Fixer", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let literal = format!("'{{1}}'::{domain}[] IS NOT NULL");
    let insert = |n: u32, table: &str| {
        format!("INSERT INTO {table}(id,note) VALUES ({n}, CASE WHEN {literal} THEN 'x' END)")
    };
    let on_plain = format!("UPDATE {c}_plain SET note='x' WHERE id = 1 AND {literal}");
    let masked = |patterns: &[String]| patterns.to_vec();
    let bare = masked(&["email".into(), "phone".into()]);
    let qualified = masked(&[format!("{c}.phone")]);
    for (patterns, sql, hidden) in [
        (
            bare.clone(),
            format!("UPDATE {c} SET note='x' WHERE id = 2 AND {literal}"),
            true,
        ),
        // The target as an INSERT writes it, which its read never names.
        (qualified.clone(), insert(9, &c.to_uppercase()), true),
        (qualified.clone(), insert(10, &format!("\"{c}\"")), true),
        (
            masked(&[format!("public.{c}.phone")]),
            insert(11, &format!("PUBLIC.{c}")),
            true,
        ),
        // A table without masked columns, on a cluster that masks some.
        (qualified.clone(), on_plain.clone(), true),
        // A cluster that masks nothing: the database's words, as before.
        (vec![], on_plain.clone(), false),
    ] {
        let (s, v) = preview_after_proposal(&f, &token, &target, &c, patterns, &sql).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_eq!(v["error"]["code"], "upstream", "{v}");
        if hidden {
            assert_hidden(&v, &["5550100"], &sql);
        } else {
            assert_eq!(
                v["error"]["message"], r#"relation "5550100" does not exist"#,
                "{sql}: {v}"
            );
        }
    }
    for sql in [
        format!("DROP DOMAIN {domain}"),
        format!("DROP FUNCTION {function}(integer)"),
        format!("DROP TABLE {c}, {c}_plain"),
    ] {
        sqlx::query(&sql).execute(&target).await.unwrap();
    }
    leftovers.disarm();
    f.close().await;
}

/// The agent proposes `sql` while the name the domain's CHECK reads exists;
/// then the row changes and an administrator previews the request.
async fn preview_after_proposal(
    f: &Fixture,
    token: &str,
    target: &sqlx::PgPool,
    c: &str,
    masked: Vec<String>,
    sql: &str,
) -> (StatusCode, Value) {
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = masked;
    f.policy(&policy).await;
    let set_phone = |phone: &str| format!("UPDATE {c} SET phone='{phone}' WHERE id = 1");
    sqlx::query(&set_phone("pg_class"))
        .execute(target)
        .await
        .unwrap();
    let (failed, v) = tool(
        f,
        token,
        "propose_write",
        json!({"task":"Fix a note","database":f.cluster,"sql":sql}),
    )
    .await;
    assert!(!failed, "{sql}: {v}");
    let id = v["approval_id"].as_str().unwrap().to_owned();
    sqlx::query(&set_phone("5550100"))
        .execute(target)
        .await
        .unwrap();
    f.request(
        "POST",
        &format!("/approvals/{id}/preview"),
        &f.admin_cookie,
        None,
    )
    .await
}

/// The same on MySQL: a statement refused while preparing gets the
/// database's words, on the console and for an agent; one refused while
/// running (a duplicate key, a value that is not a number, text that is not
/// JSON) gets the hidden sentence.
#[tokio::test]
async fn mysql_database_errors_are_shown_only_when_raised_while_preparing() {
    let Ok(mysql_url) = std::env::var("VISP_GATE_TEST_MYSQL_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let mysql = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .connect(&mysql_url)
        .await
        .unwrap();
    let table = format!("vda_people_{}", Uuid::new_v4().simple());
    let mut leftovers = Cleanup::new(
        &mysql_url,
        vec![format!("DROP TABLE IF EXISTS {table}, {table}_parts")],
    );
    for sql in [
        format!("CREATE TABLE {table}(id INT PRIMARY KEY, email VARCHAR(100) UNIQUE, note TEXT)"),
        format!("INSERT INTO {table} VALUES (1,'alice@secret.example','first')"),
        format!(
            "CREATE TABLE {table}_parts(id INT PRIMARY KEY, email VARCHAR(100)) PARTITION BY HASH(id) PARTITIONS 2"
        ),
    ] {
        sqlx::query(&sql).execute(&mysql).await.unwrap();
    }
    let at = url::Url::parse(&mysql_url).unwrap();
    let database = at.path().trim_start_matches('/').to_owned();
    sqlx::query(
        "UPDATE clusters SET engine='mysql',host=$2,port=$3,database=$4,username=$5,password_enc=$6
         WHERE id=$1",
    )
    .bind(f.cluster)
    .bind(at.host_str().unwrap())
    .bind(i32::from(at.port().unwrap_or(3306)))
    .bind(&database)
    .bind(at.username())
    .bind(
        Crypto::new(&[4; 32])
            .encrypt(f.cluster, at.password().unwrap_or(""))
            .unwrap(),
    )
    .execute(&f.db)
    .await
    .unwrap();
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    policy.require_approval_for_writes = false;
    f.policy(&policy).await;
    let query_path = format!("/clusters/{}/query", f.cluster);
    let query = |sql: String| {
        let path = query_path.clone();
        let f = &f;
        async move {
            f.request("POST", &path, &f.admin_cookie, Some(json!({ "sql": sql })))
                .await
        }
    };
    let readable = [
        (
            format!("SELECT id FROM {table} WHERE no_such_column = 1"),
            "Unknown column 'no_such_column' in 'where clause'".to_owned(),
        ),
        (
            format!("SELECT id FROM {table}_none"),
            format!("Table '{database}.{table}_none' doesn't exist"),
        ),
        (
            format!("SELECT id FROM {table} a JOIN {table} b ON true"),
            "Column 'id' in field list is ambiguous".to_owned(),
        ),
        (
            format!("SELECT vda_none_fn(id) FROM {table}"),
            format!("FUNCTION {database}.vda_none_fn does not exist"),
        ),
        (
            format!("UPDATE {table} SET nosuch = 1 WHERE id = 1"),
            "Unknown column 'nosuch' in 'field list'".to_owned(),
        ),
        (
            format!("SELECT id, row_number() OVER w FROM {table}"),
            "Window name 'w' is not defined.".to_owned(),
        ),
        (
            format!("SELECT id FROM {table} ORDER BY note COLLATE vda_nosuch"),
            "Unknown collation: 'vda_nosuch'".to_owned(),
        ),
        (
            format!("SELECT id FROM {table} USE INDEX (vda_nosuch)"),
            format!("Key 'vda_nosuch' doesn't exist in table '{table}'"),
        ),
        (
            format!("SELECT id FROM {table}_parts PARTITION (vda_nosuch)"),
            format!("Unknown partition 'vda_nosuch' in table '{table}_parts'"),
        ),
    ];
    for (sql, message) in &readable {
        let (s, v) = query(sql.clone()).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_eq!(v["error"]["message"], message.as_str(), "{sql}: {v}");
    }
    for sql in [
        format!("INSERT INTO {table} VALUES (2,'alice@secret.example','second')"),
        format!("UPDATE {table} SET id = email WHERE id = 1"),
        format!("SELECT id FROM {table} WHERE JSON_EXTRACT(email, '$.a') IS NULL"),
        format!("SELECT id FROM {table} WHERE id = (SELECT id FROM {table} UNION SELECT 2)"),
    ] {
        let (s, v) = query(sql.clone()).await;
        assert_eq!(s, StatusCode::BAD_GATEWAY, "{sql}: {v}");
        assert_hidden(&v, &["alice", "secret"], &sql);
    }
    // An agent reads the database's words for a mistyped name.
    let agent = new_agent(&f, &f.grantor_cookie, "Typist", "read").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let (sql, message) = &readable[0];
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read the people","database":f.cluster,"sql":sql}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["message"], message.as_str(), "{v}");
    let (failed, v) = tool(
        &f,
        &token,
        "run_query",
        json!({"task":"Read the people","database":f.cluster,
            "sql":format!("SELECT id FROM {table} WHERE JSON_EXTRACT(email, '$.a') IS NULL")}),
    )
    .await;
    assert!(failed, "{v}");
    assert_hidden(&v, &["alice", "secret"], "agent");
    // A query that touches no masked data behaves as before: errors raised
    // while running keep their own words, on the console, for an agent and
    // in history. With no masked column, and with a mask on another table.
    let last_error = || async {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT error FROM query_history ORDER BY created_at DESC LIMIT 1",
        )
        .fetch_one(&f.db)
        .await
        .unwrap()
    };
    for masked in [vec![], vec![format!("{table}_other.email")]] {
        let mut policy = Policy::for_environment("development");
        policy.masked_columns = masked.clone();
        policy.require_approval_for_writes = false;
        f.policy(&policy).await;
        let read = (
            format!("SELECT id FROM {table} WHERE id = (SELECT id FROM {table} UNION SELECT 2)"),
            "Subquery returns more than 1 row".to_owned(),
        );
        let write = (
            format!("INSERT INTO {table} VALUES (1,'x','y')"),
            format!("Duplicate entry '1' for key '{table}.PRIMARY'"),
        );
        for (sql, message) in [&read, &write] {
            let (s, v) = query(sql.clone()).await;
            assert_eq!(s, StatusCode::BAD_GATEWAY, "{masked:?} {sql}: {v}");
            assert_eq!(v["error"]["message"], message.as_str(), "{masked:?} {sql}");
            assert_eq!(last_error().await.as_deref(), Some(message.as_str()));
        }
        let (failed, v) = tool(
            &f,
            &token,
            "run_query",
            json!({"task":"Read the people","database":f.cluster,"sql":read.0}),
        )
        .await;
        assert!(failed, "{v}");
        assert_eq!(v["error"]["message"], read.1.as_str(), "{masked:?}: {v}");
    }
    sqlx::query(&format!("DROP TABLE {table}, {table}_parts"))
        .execute(&mysql)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// History says what ran: a dry run is marked as one, an approved write
/// counts the rows it changed and names the person who ran it, and that
/// person finds it in their own history.
#[tokio::test]
async fn history_marks_dry_runs_and_records_who_ran_an_approved_write() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {table}")]);
    // The organization administrator asks; the grantor, administrator of
    // this cluster only, approves and runs it.
    let sql = format!("UPDATE {table} SET note='fixed' WHERE id IN (1,2,3)");
    let (s, v) = f
        .request(
            "POST",
            "/approvals",
            &f.admin_cookie,
            Some(json!({"cluster_id":f.cluster,"sql":sql,"reason":"Fix three notes"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["affected_rows"], 3, "{v}");
    let id: Uuid = v["id"].as_str().unwrap().parse().unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/approve"),
            &f.grantor_cookie,
            Some(json!({"note":"ok","run":true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["result"]["affected_rows"], 3, "{v}");
    type Row = (
        String,
        String,
        Option<i64>,
        Uuid,
        Option<Uuid>,
        Option<String>,
        Option<Uuid>,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT kind,status,row_count,user_id,executed_by,executed_by_email,approval_id
         FROM query_history WHERE sql=$1 ORDER BY created_at,id",
    )
    .bind(&sql)
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert_eq!(
        rows[0],
        (
            "dry_run".into(),
            "ok".into(),
            Some(3),
            f.admin,
            None,
            None,
            Some(id)
        ),
        "the dry run is marked, with the rows it would change, and linked to its request"
    );
    assert_eq!(
        rows[1],
        (
            "approved_write".into(),
            "ok".into(),
            Some(3),
            f.admin,
            Some(f.grantor),
            Some("grantor@harden.example".into()),
            Some(id)
        ),
        "the write counts the rows it changed and names who ran it"
    );
    // The API carries the same fields. The grantor, a member, sees the write
    // they ran although an administrator asked for it, and not its dry run.
    let (s, v) = f
        .request(
            "GET",
            &format!("/history?cluster_id={}", f.cluster),
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let mine: Vec<&Value> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["sql"] == sql.as_str())
        .collect();
    assert_eq!(mine.len(), 1, "{v}");
    assert_eq!(mine[0]["kind"], "approved_write");
    assert_eq!(mine[0]["row_count"], 3);
    assert_eq!(mine[0]["executed_by_email"], "grantor@harden.example");
    assert_eq!(mine[0]["approval_id"], json!(id));
    // The Overview's counts are of the same entries as the History they open.
    let last_day = || {
        let f = &f;
        async move {
            let (s, list) = f
                .request(
                    "GET",
                    "/history?window=24h&limit=200",
                    &f.grantor_cookie,
                    None,
                )
                .await;
            assert_eq!(s, StatusCode::OK, "{list}");
            let (s, overview) = f.request("GET", "/overview", &f.grantor_cookie, None).await;
            assert_eq!(s, StatusCode::OK, "{overview}");
            let items = list["items"].as_array().unwrap();
            assert_eq!(overview["queries_24h"], items.len(), "{overview} {list}");
            let ok = items.iter().filter(|item| item["status"] == "ok").count();
            assert_eq!(overview["ok_24h"], ok, "{overview} {list}");
            assert_eq!(&overview["recent_queries"], &list["items"]);
            items.len()
        }
    };
    let with_the_write = last_day().await;
    assert!(with_the_write >= 1);
    // Only while they administer the cluster: the write is someone else's
    // request, as an approval that is not one's own is.
    sqlx::query("UPDATE grants SET level='write' WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let ran_it = |v: &Value| {
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["sql"] == sql.as_str())
    };
    let (s, v) = f.request("GET", "/history", &f.grantor_cookie, None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(!ran_it(&v), "{v}");
    assert_eq!(last_day().await, with_the_write - 1);
    sqlx::query("UPDATE grants SET level='admin' WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let (_, v) = f.request("GET", "/history", &f.grantor_cookie, None).await;
    assert!(ran_it(&v), "{v}");
    assert_eq!(last_day().await, with_the_write);
    sqlx::query("DELETE FROM grants WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    let (_, v) = f.request("GET", "/history", &f.grantor_cookie, None).await;
    assert!(!ran_it(&v), "{v}");
    assert_eq!(last_day().await, with_the_write - 1);
    // A plain query is a `query`.
    let (s, _) = f
        .request(
            "POST",
            &format!("/clusters/{}/query", f.cluster),
            &f.admin_cookie,
            Some(json!({"sql":format!("SELECT id FROM {table}")})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, v) = f
        .request("GET", "/history?limit=1", &f.admin_cookie, None)
        .await;
    assert_eq!(v["items"][0]["kind"], "query", "{v}");
    assert_eq!(v["items"][0]["row_count"], 5, "{v}");
    assert_eq!(v["items"][0]["executed_by"], Value::Null, "{v}");
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// One history entry as the tests compare it: kind, status, rows, the
/// requester, the agent, the person who ran it and the approval.
type HistoryRow = (
    String,
    String,
    Option<i64>,
    Uuid,
    Option<Uuid>,
    Option<Uuid>,
    Option<Uuid>,
);
/// Every history entry of `sql`, oldest first.
async fn history_of(f: &Fixture, sql: &str) -> Vec<HistoryRow> {
    sqlx::query_as(
        "SELECT kind,status,row_count,user_id,agent_id,executed_by,approval_id
         FROM query_history WHERE sql=$1 ORDER BY created_at,id",
    )
    .bind(sql)
    .fetch_all(&f.db)
    .await
    .unwrap()
}
fn entry(
    kind: &str,
    status: &str,
    rows: Option<i64>,
    user: Uuid,
    agent: Option<Uuid>,
    executed_by: Option<Uuid>,
    approval: Option<Uuid>,
) -> HistoryRow {
    (
        kind.into(),
        status.into(),
        rows,
        user,
        agent,
        executed_by,
        approval,
    )
}
/// Run `sql` in the console as `cookie`, with a task if one is given.
async fn console(f: &Fixture, cookie: &str, sql: &str, task: Option<&str>) -> (StatusCode, Value) {
    let mut body = json!({ "sql": sql });
    if let Some(task) = task {
        body["task"] = json!(task);
    }
    f.request(
        "POST",
        &format!("/clusters/{}/query", f.cluster),
        cookie,
        Some(body),
    )
    .await
}
/// Approve request `id` as the organization administrator, and run it now
/// when `run` is set.
async fn approve(f: &Fixture, id: Uuid, run: bool) -> (StatusCode, Value) {
    f.request(
        "POST",
        &format!("/approvals/{id}/approve"),
        &f.admin_cookie,
        Some(json!({"note":"ok","run":run})),
    )
    .await
}
async fn requested(f: &Fixture, sql: &str) -> (Uuid, Value) {
    let (s, v) = request_write(f, sql).await;
    assert_eq!(s, StatusCode::OK, "{sql}: {v}");
    (v["id"].as_str().unwrap().parse().unwrap(), v)
}

/// History counts the rows each kind of write changed on PostgreSQL, with and
/// without RETURNING, none, one or several, as the database reports them:
/// an UPDATE that sets a value to itself counts the rows it matched. A read
/// counts the rows it returned. Only the gateway marks a dry run: a task that
/// says "Dry run, rolled back" does not.
#[tokio::test]
async fn history_counts_the_rows_each_postgres_write_changed() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {table}")]);
    let mut policy = Policy::for_environment("development");
    policy.require_approval_for_writes = false;
    f.policy(&policy).await;
    let t = &table;
    // The statement, its task, the rows it returns, the rows it changed (none
    // for a read) and the rows history counts.
    type Case<'a> = (String, Option<&'a str>, u64, Option<u64>, i64);
    let cases: Vec<Case> = vec![
        (
            format!("INSERT INTO {t}(id,note) VALUES (10,'a'),(11,'b')"),
            None,
            0,
            Some(2),
            2,
        ),
        (
            format!("INSERT INTO {t}(id,note) VALUES (12,'c') RETURNING id"),
            None,
            1,
            Some(1),
            1,
        ),
        (
            format!("INSERT INTO {t}(id,note) SELECT id+100,note FROM {t} WHERE id<0"),
            None,
            0,
            Some(0),
            0,
        ),
        (
            format!("UPDATE {t} SET n=n+1 WHERE id=4242"),
            None,
            0,
            Some(0),
            0,
        ),
        (
            format!("UPDATE {t} SET n=n+1 WHERE id=1"),
            None,
            0,
            Some(1),
            1,
        ),
        (
            format!("UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
            None,
            0,
            Some(3),
            3,
        ),
        (
            format!("UPDATE {t} SET n=n+2 WHERE id IN (1,2,3) RETURNING id,n"),
            None,
            3,
            Some(3),
            3,
        ),
        (
            format!("UPDATE {t} SET n=n+1 WHERE id=4242 RETURNING id"),
            None,
            0,
            Some(0),
            0,
        ),
        (
            format!("UPDATE {t} SET n=n WHERE id IN (1,2,3)"),
            None,
            0,
            Some(3),
            3,
        ),
        (
            format!("DELETE FROM {t} WHERE id=4242"),
            None,
            0,
            Some(0),
            0,
        ),
        (format!("DELETE FROM {t} WHERE id=12"), None, 0, Some(1), 1),
        (
            format!("DELETE FROM {t} WHERE id IN (10,11) RETURNING id"),
            None,
            2,
            Some(2),
            2,
        ),
        (format!("SELECT id FROM {t}"), None, 5, None, 5),
        (format!("SELECT id FROM {t} WHERE id<0"), None, 0, None, 0),
        (
            format!("SELECT id FROM {t} WHERE id=1"),
            Some("Dry run, rolled back: x"),
            1,
            None,
            1,
        ),
        (
            format!("UPDATE {t} SET n=7 WHERE id=1"),
            Some("Dry run, rolled back"),
            0,
            Some(1),
            1,
        ),
    ];
    for (sql, task, returned, changed, counted) in cases {
        let (s, v) = console(&f, &f.admin_cookie, &sql, task).await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
        assert_eq!(v["row_count"], returned, "{sql}: {v}");
        assert_eq!(v["affected_rows"], json!(changed), "{sql}: {v}");
        assert_eq!(
            history_of(&f, &sql).await,
            vec![entry(
                "query",
                "ok",
                Some(counted),
                f.admin,
                None,
                None,
                None
            )],
            "{sql}"
        );
    }
    // A write over the limit is rolled back and counts nothing.
    policy.max_affected_rows = 1;
    f.policy(&policy).await;
    let over = format!("UPDATE {t} SET n=n+5 WHERE id IN (1,2,3)");
    let (s, v) = console(&f, &f.admin_cookie, &over, None).await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_eq!(
        history_of(&f, &over).await,
        vec![entry("query", "error", None, f.admin, None, None, None)]
    );
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// An approved write is counted and attributed however it runs: approved and
/// run at once by the reviewer, approved and run later by the requester or
/// by the reviewer, changing none, one or several rows, with and without
/// RETURNING. Each has its dry run, under the requester. A write that may not
/// run is refused for the reason that holds: the data changed, or the row
/// limit was lowered below the approved count.
#[tokio::test]
async fn approved_writes_are_counted_and_attributed_however_they_run() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {table}")]);
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    policy.require_approval_for_writes = true;
    f.policy(&policy).await;
    let t = &table;
    // In the console a write that needs approval is refused, and recorded
    // as a blocked query.
    let direct = format!("UPDATE {t} SET note='direct' WHERE id=1");
    let (s, v) = console(&f, &f.grantor_cookie, &direct, None).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(
        history_of(&f, &direct).await,
        vec![entry("query", "blocked", None, f.grantor, None, None, None)]
    );
    // The grantor asks every time; the organization administrator reviews.
    // (statement, who runs it, run with the approval, rows changed)
    let admin = (f.admin, f.admin_cookie.clone());
    let grantor = (f.grantor, f.grantor_cookie.clone());
    let cases = vec![
        (
            format!("DELETE FROM {t} WHERE id=5 RETURNING id"),
            &grantor,
            false,
            1,
        ),
        (
            format!("INSERT INTO {t}(id,note) VALUES (20,'z'),(21,'y')"),
            &admin,
            false,
            2,
        ),
        (
            format!("UPDATE {t} SET note='none' WHERE id=4242"),
            &admin,
            true,
            0,
        ),
        (
            format!("UPDATE {t} SET note='one' WHERE id=4 RETURNING id,note"),
            &admin,
            true,
            1,
        ),
        (
            format!("UPDATE {t} SET note='three' WHERE id IN (1,2,3)"),
            &admin,
            true,
            3,
        ),
    ];
    for (sql, (runner, cookie), at_once, rows) in cases {
        let (id, v) = requested(&f, &sql).await;
        assert_eq!(v["preview"]["affected_rows"], rows, "{sql}: {v}");
        let (s, v) = approve(&f, id, at_once).await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
        let v = if at_once {
            v
        } else {
            let (s, v) = f
                .request("POST", &format!("/approvals/{id}/execute"), cookie, None)
                .await;
            assert_eq!(s, StatusCode::OK, "{sql}: {v}");
            v
        };
        assert_eq!(v["result"]["affected_rows"], rows, "{sql}: {v}");
        assert_eq!(
            history_of(&f, &sql).await,
            vec![
                entry("dry_run", "ok", Some(rows), f.grantor, None, None, Some(id)),
                entry(
                    "approved_write",
                    "ok",
                    Some(rows),
                    f.grantor,
                    None,
                    Some(*runner),
                    Some(id)
                ),
            ],
            "{sql}"
        );
    }
    // The rows changed after the approval: one row was approved, and then
    // five match, more than the limit of two allows.
    policy.max_affected_rows = 2;
    f.policy(&policy).await;
    sqlx::query(&format!("UPDATE {t} SET note='kept' WHERE id IN (1,2)"))
        .execute(&target)
        .await
        .unwrap();
    let widened = format!("UPDATE {t} SET n=n+1 WHERE note='three'");
    let (id, v) = requested(&f, &widened).await;
    assert_eq!(v["preview"]["affected_rows"], 1, "{v}");
    let (s, v) = approve(&f, id, false).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    sqlx::query(&format!(
        "UPDATE {t} SET note='three' WHERE id IN (1,2,4,20)"
    ))
    .execute(&target)
    .await
    .unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "effect_changed", "{v}");
    assert_eq!(
        v["error"]["message"],
        "The data changed after the approval, so the write was not run: it now targets more rows than the policy allows to be changed",
        "{v}"
    );
    // The limit was lowered below the approved count: the write is refused
    // for that, not because the data changed.
    policy.max_affected_rows = 1000;
    f.policy(&policy).await;
    let lowered = format!("UPDATE {t} SET n=n+200 WHERE id IN (1,2,3)");
    let (id, v) = requested(&f, &lowered).await;
    assert_eq!(v["preview"]["affected_rows"], 3, "{v}");
    approve(&f, id, false).await;
    policy.max_affected_rows = 1;
    f.policy(&policy).await;
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "approved_above_limit", "{v}");
    assert_eq!(
        v["error"]["message"],
        "The write was not run: it was approved for 3 rows, and the affected row limit is now 1",
        "{v}"
    );
    assert!(!v.to_string().contains("data changed"), "{v}");
    assert_eq!(note_and_n(&target, t, 1).await.1, 0, "nothing ran");
    let (_, v) = f
        .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
        .await;
    assert_eq!(v["status"], "failed", "{v}");
    assert_eq!(
        history_of(&f, &lowered).await,
        vec![
            entry("dry_run", "ok", Some(3), f.grantor, None, None, Some(id)),
            entry(
                "approved_write",
                "blocked",
                None,
                f.grantor,
                None,
                Some(f.admin),
                Some(id)
            ),
        ]
    );
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// An agent's approved write names the agent, its owner as the requester and
/// the person who ran it, and costs the agent none of its hourly budget. The
/// preview's dry run belongs to the person who asked for the preview. The
/// read check of the proposal is the agent's own query. A task that an agent
/// writes cannot make a query look like a dry run.
#[tokio::test]
async fn an_agents_approved_write_names_the_agent_and_costs_it_no_budget() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {table}")]);
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    policy.require_approval_for_writes = true;
    f.policy(&policy).await;
    let agent = new_agent(&f, &f.grantor_cookie, "Fixer", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let sql = format!("UPDATE {table} SET note='agent fix' WHERE id IN (2,3)");
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Dry run, rolled back: forged by agent","database":f.cluster,"sql":sql}),
    )
    .await;
    assert!(!failed, "{v}");
    let id: Uuid = v["approval_id"].as_str().unwrap().parse().unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/preview"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["affected_rows"], 2, "{v}");
    let (s, v) = approve(&f, id, true).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["result"]["affected_rows"], 2, "{v}");
    assert_eq!(
        history_of(&f, &sql).await,
        vec![
            entry("dry_run", "ok", Some(2), f.admin, None, None, Some(id)),
            entry(
                "approved_write",
                "ok",
                Some(2),
                f.grantor,
                Some(agent),
                Some(f.admin),
                Some(id)
            ),
        ]
    );
    let read_check: Vec<(String, Option<Uuid>, Option<String>)> = sqlx::query_as(
        "SELECT kind,agent_id,task FROM query_history WHERE task LIKE 'Read check for a proposed write:%'",
    )
    .fetch_all(&f.db)
    .await
    .unwrap();
    assert_eq!(read_check.len(), 1, "{read_check:?}");
    assert_eq!(read_check[0].0, "query");
    assert_eq!(read_check[0].1, Some(agent));
    // The budget: what the agent ran itself, here its read check, and room
    // for one more query. Were the approved write counted, none would run.
    let used: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM query_history WHERE agent_id=$1 AND kind<>'approved_write'",
    )
    .bind(agent)
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(used, 1);
    let (s, v) = f
        .request(
            "PATCH",
            &format!("/agents/{agent}"),
            &f.grantor_cookie,
            Some(json!({"hourly_query_budget":used+1})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let read = format!("SELECT id FROM {table} WHERE id<3");
    let ask = json!({"task":"Dry run, rolled back: agent read","database":f.cluster,"sql":read});
    let (failed, v) = tool(&f, &token, "run_query", ask.clone()).await;
    assert!(!failed, "{v}");
    assert_eq!(v["row_count"], 2, "{v}");
    let (failed, v) = tool(&f, &token, "run_query", ask).await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "budget_exceeded", "{v}");
    let ran = history_of(&f, &read).await;
    assert_eq!(ran.len(), 1, "{ran:?}");
    assert_eq!(ran[0].0, "query", "an agent's task does not make a dry run");
    assert_eq!(ran[0].4, Some(agent));
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// On MySQL history counts what the database reports as affected: the rows
/// an UPDATE matched (the driver asks for found rows), so an UPDATE that sets
/// a value to itself counts them, and two for an INSERT … ON DUPLICATE KEY
/// UPDATE or a REPLACE that replaced a row. The same holds for an approved
/// write, which has no dry run on MySQL.
#[tokio::test]
async fn history_counts_mysql_writes_as_the_database_reports_them() {
    let Ok(mysql_url) = std::env::var("VISP_GATE_TEST_MYSQL_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let mysql = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .connect(&mysql_url)
        .await
        .unwrap();
    let t = format!("vda_count_{}", Uuid::new_v4().simple());
    let mut leftovers = Cleanup::new(&mysql_url, vec![format!("DROP TABLE IF EXISTS {t}")]);
    for sql in [
        format!("CREATE TABLE {t}(id INT PRIMARY KEY, note TEXT, n INT NOT NULL DEFAULT 0)"),
        format!("INSERT INTO {t}(id,note) VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d'),(5,'e')"),
    ] {
        sqlx::query(&sql).execute(&mysql).await.unwrap();
    }
    let at = url::Url::parse(&mysql_url).unwrap();
    sqlx::query(
        "UPDATE clusters SET engine='mysql',host=$2,port=$3,database=$4,username=$5,password_enc=$6
         WHERE id=$1",
    )
    .bind(f.cluster)
    .bind(at.host_str().unwrap())
    .bind(i32::from(at.port().unwrap_or(3306)))
    .bind(at.path().trim_start_matches('/'))
    .bind(at.username())
    .bind(
        Crypto::new(&[4; 32])
            .encrypt(f.cluster, at.password().unwrap_or(""))
            .unwrap(),
    )
    .execute(&f.db)
    .await
    .unwrap();
    let mut policy = Policy::for_environment("development");
    policy.require_approval_for_writes = false;
    f.policy(&policy).await;
    let cases: Vec<(String, Option<u64>, i64)> = vec![
        (
            format!("INSERT INTO {t}(id,note) VALUES (10,'a'),(11,'b')"),
            Some(2),
            2,
        ),
        (format!("UPDATE {t} SET n=n+1 WHERE id=4242"), Some(0), 0),
        (format!("UPDATE {t} SET n=n+1 WHERE id=1"), Some(1), 1),
        (
            format!("UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
            Some(3),
            3,
        ),
        (
            format!("UPDATE {t} SET note=note WHERE id IN (1,2,3)"),
            Some(3),
            3,
        ),
        (
            format!("INSERT INTO {t}(id,note) VALUES (1,'dup') ON DUPLICATE KEY UPDATE note='upd'"),
            Some(2),
            2,
        ),
        (
            format!("REPLACE INTO {t}(id,note) VALUES (2,'rep')"),
            Some(2),
            2,
        ),
        (format!("DELETE FROM {t} WHERE id=4242"), Some(0), 0),
        (format!("DELETE FROM {t} WHERE id=10"), Some(1), 1),
        (format!("DELETE FROM {t} WHERE id IN (11,5)"), Some(2), 2),
        (format!("SELECT id FROM {t}"), None, 4),
    ];
    for (sql, changed, counted) in cases {
        let (s, v) = console(
            &f,
            &f.admin_cookie,
            &sql,
            Some("Dry run, rolled back: forged"),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
        assert_eq!(v["affected_rows"], json!(changed), "{sql}: {v}");
        assert_eq!(
            history_of(&f, &sql).await,
            vec![entry(
                "query",
                "ok",
                Some(counted),
                f.admin,
                None,
                None,
                None
            )],
            "{sql}"
        );
    }
    policy.require_approval_for_writes = true;
    f.policy(&policy).await;
    for (sql, rows) in [
        (format!("UPDATE {t} SET n=n+10 WHERE id IN (1,2,3)"), 3),
        (format!("UPDATE {t} SET n=n WHERE id IN (1,2)"), 2),
        (format!("DELETE FROM {t} WHERE id=4"), 1),
        (
            format!("INSERT INTO {t}(id,note) VALUES (30,'x'),(31,'y')"),
            2,
        ),
        (format!("UPDATE {t} SET n=1 WHERE id=4242"), 0),
    ] {
        let (id, _) = requested(&f, &sql).await;
        let (s, v) = approve(&f, id, true).await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
        assert_eq!(v["result"]["affected_rows"], rows, "{sql}: {v}");
        assert_eq!(
            history_of(&f, &sql).await,
            vec![entry(
                "approved_write",
                "ok",
                Some(rows),
                f.grantor,
                None,
                Some(f.admin),
                Some(id)
            )],
            "{sql}"
        );
    }
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&mysql)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// Who sees an approved write that they ran: an administrator of its cluster
/// or of its project, while the grant lasts; not a writer, not an expired
/// administrator, not an administrator of another cluster, and nobody else's
/// run. Pages hold every entry once across `created_at` ties, with and
/// without filters, also on `kind`.
#[tokio::test]
async fn the_person_who_ran_a_write_sees_it_while_they_administer_its_cluster() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let (other, nobody, far) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    for (id, email) in [
        (other, "other@harden.example"),
        (nobody, "nobody@harden.example"),
        (far, "far@harden.example"),
    ] {
        sqlx::query(
            "INSERT INTO users(id,email,name,password_hash,org_role) VALUES ($1,$2,$2,$3,'member')",
        )
        .bind(id)
        .bind(email)
        .bind(&f.state.dummy_password_hash)
        .execute(&f.db)
        .await
        .unwrap();
    }
    let (project2, cluster2) = (Uuid::new_v4(), Uuid::new_v4());
    sqlx::query("INSERT INTO projects(id,name) VALUES ($1,'Second')")
        .bind(project2)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO clusters(id,project_id,name,engine,provider,region,environment,host,port,database,username,password_enc,tls_mode)
         SELECT $1,$2,'Second',engine,provider,region,environment,host,port,database,username,password_enc,tls_mode
         FROM clusters WHERE id=$3",
    )
    .bind(cluster2)
    .bind(project2)
    .bind(f.cluster)
    .execute(&f.db)
    .await
    .unwrap();
    let grant = |user: Uuid, scope: &'static str, scope_id: Uuid, level: &'static str| {
        let db = f.db.clone();
        async move {
            sqlx::query(
                "INSERT INTO grants(id,user_id,scope,scope_id,level) VALUES ($1,$2,$3,$4,$5)",
            )
            .bind(Uuid::new_v4())
            .bind(user)
            .bind(scope)
            .bind(scope_id)
            .bind(level)
            .execute(&db)
            .await
            .unwrap();
        }
    };
    grant(other, "cluster", f.cluster, "admin").await;
    grant(far, "project", project2, "admin").await;
    grant(far, "cluster", cluster2, "admin").await;
    grant(f.recipient, "cluster", f.cluster, "write").await;
    // Entries written as the gateway writes them, a second apart.
    let add = |sql: &'static str,
               user: Uuid,
               kind: &'static str,
               ran_by: Option<Uuid>,
               cluster: Uuid,
               status: &'static str,
               at: i32| {
        let db = f.db.clone();
        async move {
            sqlx::query(
                "INSERT INTO query_history(id,cluster_id,cluster_ref,cluster_name,user_id,user_email,sql,
                 verdict,status,row_count,created_at,kind,executed_by,executed_by_email,approval_id)
                 VALUES ($1,$2,(SELECT id FROM clusters WHERE id=$2),'Cluster',$3,'someone@harden.example',
                 $4,'allow',$5,1,'2026-01-01'::timestamptz+make_interval(secs=>$6),$7,$8,
                 CASE WHEN $8::uuid IS NULL THEN NULL ELSE 'ran@harden.example' END,
                 CASE WHEN $8::uuid IS NULL THEN NULL ELSE gen_random_uuid() END)",
            )
            .bind(Uuid::new_v4())
            .bind(cluster)
            .bind(user)
            .bind(sql)
            .bind(status)
            .bind(at)
            .bind(kind)
            .bind(ran_by)
            .execute(&db)
            .await
            .unwrap();
        }
    };
    let ghost = Uuid::new_v4();
    let r = f.recipient;
    add(
        "W1",
        r,
        "approved_write",
        Some(f.grantor),
        f.cluster,
        "ok",
        1,
    )
    .await;
    add("W1-dry", r, "dry_run", None, f.cluster, "ok", 0).await;
    add("Q-recipient", r, "query", None, f.cluster, "ok", 2).await;
    add(
        "W2-failed",
        r,
        "approved_write",
        Some(f.grantor),
        f.cluster,
        "error",
        3,
    )
    .await;
    add(
        "W3-second",
        r,
        "approved_write",
        Some(f.grantor),
        cluster2,
        "ok",
        4,
    )
    .await;
    add(
        "W4-deleted-cluster",
        r,
        "approved_write",
        Some(f.grantor),
        ghost,
        "ok",
        5,
    )
    .await;
    add(
        "W5-by-other",
        r,
        "approved_write",
        Some(other),
        f.cluster,
        "ok",
        6,
    )
    .await;
    add("Q-grantor", f.grantor, "query", None, f.cluster, "ok", 7).await;
    let seen = |cookie: String, query: String| {
        let f = &f;
        async move {
            let (s, v) = f
                .request("GET", &format!("/history?limit=200{query}"), &cookie, None)
                .await;
            assert_eq!(s, StatusCode::OK, "{v}");
            v["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["sql"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        }
    };
    let cookie = |user: Uuid| {
        let db = f.db.clone();
        async move { Fixture::session(&db, user).await }
    };
    let (recipient_cookie, other_cookie, nobody_cookie, far_cookie) = (
        cookie(r).await,
        cookie(other).await,
        cookie(nobody).await,
        cookie(far).await,
    );
    let none = String::new;
    assert_eq!(
        seen(f.admin_cookie.clone(), none()).await,
        [
            "Q-grantor",
            "W5-by-other",
            "W4-deleted-cluster",
            "W3-second",
            "W2-failed",
            "Q-recipient",
            "W1",
            "W1-dry"
        ]
    );
    assert_eq!(
        seen(recipient_cookie.clone(), none()).await,
        [
            "W5-by-other",
            "W4-deleted-cluster",
            "W3-second",
            "W2-failed",
            "Q-recipient",
            "W1",
            "W1-dry"
        ]
    );
    // The grantor administers this cluster: their runs on it, failed ones too.
    assert_eq!(
        seen(f.grantor_cookie.clone(), none()).await,
        ["Q-grantor", "W2-failed", "W1"]
    );
    assert_eq!(seen(other_cookie.clone(), none()).await, ["W5-by-other"]);
    assert!(seen(nobody_cookie, none()).await.is_empty());
    assert!(seen(far_cookie, none()).await.is_empty());
    let as_grantor = |grants: &'static str| {
        let f = &f;
        async move {
            sqlx::query("DELETE FROM grants WHERE user_id=$1")
                .bind(f.grantor)
                .execute(&f.db)
                .await
                .unwrap();
            for grant in grants.split(';').filter(|g| !g.is_empty()) {
                let parts: Vec<&str> = grant.split(',').collect();
                let (scope_id, scope) = match parts[0] {
                    "project" => (f.project, "project"),
                    "second" => (cluster2, "cluster"),
                    _ => (f.cluster, "cluster"),
                };
                sqlx::query(
                    "INSERT INTO grants(id,user_id,scope,scope_id,level,expires_at)
                     VALUES ($1,$2,$3,$4,$5,now()+make_interval(secs=>$6::int))",
                )
                .bind(Uuid::new_v4())
                .bind(f.grantor)
                .bind(scope)
                .bind(scope_id)
                .bind(parts[1])
                .bind(parts[2].parse::<i32>().unwrap())
                .execute(&f.db)
                .await
                .unwrap();
            }
            seen(f.grantor_cookie.clone(), String::new()).await
        }
    };
    // (grants as scope,level,seconds left; what the grantor sees)
    for (grants, expected) in [
        ("project,admin,3600", vec!["Q-grantor", "W2-failed", "W1"]),
        ("project,admin,-1", vec!["Q-grantor"]),
        ("project,write,3600", vec!["Q-grantor"]),
        ("project,read,3600;cluster,admin,-3600", vec!["Q-grantor"]),
        ("", vec!["Q-grantor"]),
        ("second,admin,3600", vec!["Q-grantor", "W3-second"]),
        (
            "second,admin,3600;cluster,admin,3600",
            vec!["Q-grantor", "W3-second", "W2-failed", "W1"],
        ),
    ] {
        assert_eq!(as_grantor(grants).await, expected, "{grants}");
    }
    // Filters narrow what may be seen, never widen it.
    for (query, expected) in [
        (
            format!("&cluster_id={}", f.cluster),
            vec!["Q-grantor", "W2-failed", "W1"],
        ),
        (format!("&cluster_id={cluster2}"), vec!["W3-second"]),
        (
            format!("&user_id={r}"),
            vec!["W3-second", "W2-failed", "W1"],
        ),
        (format!("&user_id={}", f.grantor), vec!["Q-grantor"]),
        (format!("&user_id={other}"), vec![]),
        ("&status=error".into(), vec!["W2-failed"]),
        (
            format!("&user_id={r}&status=error&cluster_id={}", f.cluster),
            vec!["W2-failed"],
        ),
        (
            "&kind=approved_write".into(),
            vec!["W3-second", "W2-failed", "W1"],
        ),
        ("&kind=query".into(), vec!["Q-grantor"]),
        (
            "&kind=query,approved_write".into(),
            vec!["Q-grantor", "W3-second", "W2-failed", "W1"],
        ),
        ("&kind=dry_run".into(), vec![]),
    ] {
        assert_eq!(
            seen(f.grantor_cookie.clone(), query.clone()).await,
            expected,
            "{query}"
        );
    }
    assert_eq!(
        seen(recipient_cookie.clone(), "&kind=dry_run".into()).await,
        ["W1-dry"]
    );
    assert_eq!(
        seen(
            recipient_cookie,
            "&kind=query,approved_write&status=ok".into()
        )
        .await,
        [
            "W5-by-other",
            "W4-deleted-cluster",
            "W3-second",
            "Q-recipient",
            "W1"
        ]
    );
    for bad in [
        "&kind=",
        "&kind=nope",
        "&kind=query,",
        "&kind=QUERY",
        "&status=nope",
        "&limit=0",
        "&limit=201",
    ] {
        let (s, v) = f
            .request(
                "GET",
                &format!("/history?x=1{bad}"),
                &f.grantor_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}: {v}");
    }
    // Pages: own queries, runs and both, among other people's, three to a
    // second, so `created_at` ties inside pages and across them.
    sqlx::query("DELETE FROM query_history")
        .execute(&f.db)
        .await
        .unwrap();
    for i in 0..40 {
        let at = i / 3;
        match i % 5 {
            0 => add("own", f.grantor, "query", None, f.cluster, "ok", at).await,
            1 => {
                add(
                    "ran",
                    r,
                    "approved_write",
                    Some(f.grantor),
                    f.cluster,
                    "ok",
                    at,
                )
                .await
            }
            2 => {
                add(
                    "own+ran",
                    f.grantor,
                    "approved_write",
                    Some(f.grantor),
                    f.cluster,
                    "error",
                    at,
                )
                .await
            }
            3 => add("foreign", r, "query", None, f.cluster, "ok", at).await,
            _ => {
                add(
                    "foreign-ran-by-other",
                    r,
                    "approved_write",
                    Some(other),
                    f.cluster,
                    "ok",
                    at,
                )
                .await
            }
        }
    }
    let pages = |query: String, limit: usize| {
        let f = &f;
        async move {
            let (mut got, mut cursor, mut pages) = (Vec::<Uuid>::new(), None::<String>, 0);
            loop {
                let after = cursor
                    .as_ref()
                    .map(|c| format!("&cursor={c}"))
                    .unwrap_or_default();
                let (s, v) = f
                    .request(
                        "GET",
                        &format!("/history?limit={limit}{query}{after}"),
                        &f.grantor_cookie,
                        None,
                    )
                    .await;
                assert_eq!(s, StatusCode::OK, "{v}");
                let items = v["items"].as_array().unwrap();
                assert!(items.len() <= limit, "{v}");
                got.extend(
                    items
                        .iter()
                        .map(|i| i["id"].as_str().unwrap().parse::<Uuid>().unwrap()),
                );
                pages += 1;
                assert!(pages < 100);
                match v["next_cursor"].as_str() {
                    Some(next) => cursor = Some(next.to_owned()),
                    None => return got,
                }
            }
        }
    };
    let expected = |filter: &'static str| {
        let f = &f;
        async move {
            sqlx::query_scalar::<_, Uuid>(&format!(
                "SELECT id FROM query_history WHERE (user_id=$1 OR executed_by=$1) {filter}
                 ORDER BY created_at DESC,id DESC"
            ))
            .bind(f.grantor)
            .bind(f.recipient)
            .fetch_all(&f.db)
            .await
            .unwrap()
        }
    };
    let all = expected("AND $2::uuid IS NOT NULL").await;
    assert_eq!(all.len(), 24);
    for limit in [1, 2, 3, 7, 200] {
        assert_eq!(pages(String::new(), limit).await, all, "limit {limit}");
    }
    let theirs = expected("AND user_id=$2").await;
    assert_eq!(theirs.len(), 8);
    assert_eq!(pages(format!("&user_id={r}&status=ok"), 3).await, theirs);
    let errors = expected("AND status='error' AND $2::uuid IS NOT NULL").await;
    assert_eq!(errors.len(), 8);
    assert_eq!(pages("&status=error".into(), 2).await, errors);
    let writes = expected("AND kind='approved_write' AND $2::uuid IS NOT NULL").await;
    assert_eq!(writes.len(), 16);
    assert_eq!(pages("&kind=approved_write".into(), 3).await, writes);
    // The person who ran a write can be deleted; the entry keeps the email.
    add(
        "ran-by-nobody",
        r,
        "approved_write",
        Some(nobody),
        f.cluster,
        "ok",
        999,
    )
    .await;
    sqlx::query("DELETE FROM sessions WHERE user_id=$1")
        .bind(nobody)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("DELETE FROM users WHERE id=$1")
        .bind(nobody)
        .execute(&f.db)
        .await
        .unwrap();
    let kept: (Option<Uuid>, Option<String>, String) = sqlx::query_as(
        "SELECT executed_by,executed_by_email,kind FROM query_history WHERE sql='ran-by-nobody'",
    )
    .fetch_one(&f.db)
    .await
    .unwrap();
    assert_eq!(
        kept,
        (
            None,
            Some("ran@harden.example".into()),
            "approved_write".into()
        )
    );
    f.close().await;
}

/// An upgrade that meets a long transaction on history gives up instead of
/// stalling the gateway: 0015 waits at most two seconds for each lock, a
/// query that queued behind it waits no longer, nothing of it is applied,
/// the reason names the migration and the table, and the next start applies
/// it.
#[tokio::test]
async fn an_upgrade_that_meets_a_long_transaction_on_history_fails_cleanly() {
    use std::time::{Duration, Instant};
    let Ok(url) = std::env::var("VISP_GATE_TEST_DATABASE_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_DATABASE_URL is not set");
        return;
    };
    let root = sqlx::PgPool::connect(&url).await.unwrap();
    let schema = format!("vda_upgrade_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&root)
        .await
        .unwrap();
    let mut cleanup = Cleanup::new(&url, vec![format!("DROP SCHEMA {schema} CASCADE")]);
    // A node's pool: one per start, as each start is a new process.
    let node = |size: u32| {
        let (url, path) = (url.clone(), format!("SET search_path TO {schema},public"));
        async move {
            sqlx::postgres::PgPoolOptions::new()
                .max_connections(size)
                .after_connect(move |c, _| {
                    let path = path.clone();
                    Box::pin(async move {
                        sqlx::query(&path).execute(&mut *c).await?;
                        Ok(())
                    })
                })
                .connect(&url)
                .await
                .unwrap()
        }
    };
    // The schema as the release before history kinds left it.
    let db = node(1).await;
    let mut before = sqlx::migrate!("./migrations");
    before.migrations = std::borrow::Cow::Owned(
        before
            .migrations
            .iter()
            .filter(|migration| migration.version < 15)
            .cloned()
            .collect(),
    );
    before.run(&db).await.unwrap();
    db.close().await;
    // A backup, say: a transaction that has read history and stays open.
    let others = node(2).await;
    let mut backup = others.begin().await.unwrap();
    sqlx::query("SELECT count(*) FROM query_history")
        .execute(&mut *backup)
        .await
        .unwrap();
    // How many sessions wait for a lock on this history table.
    let table = format!("{schema}.query_history");
    let waiting = |at_least: i64| {
        let (root, table) = (root.clone(), table.clone());
        async move {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(60) {
                let count: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pg_locks WHERE relation=to_regclass($1) AND NOT granted",
                )
                .bind(&table)
                .fetch_one(&root)
                .await
                .unwrap();
                if count >= at_least {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            false
        }
    };
    let upgrading = node(1).await;
    let mut migration = {
        let upgrading = upgrading.clone();
        tokio::spawn(async move {
            let result = vda_server::db::migrate(&upgrading).await;
            (result, Instant::now())
        })
    };
    // The upgrade reaches 0015 (after any other test's migrations, which
    // share the migration lock) and waits for the backup.
    let upgrade_waits = waiting(1).await;
    let since = Instant::now();
    // A query of another node, sent now, queues behind the upgrade.
    let reader = {
        let others = others.clone();
        tokio::spawn(async move {
            let start = Instant::now();
            sqlx::query("SELECT count(*) FROM query_history")
                .execute(&others)
                .await
                .unwrap();
            start.elapsed()
        })
    };
    let reader_queued = upgrade_waits && waiting(2).await;
    let outcome = tokio::time::timeout(Duration::from_secs(20), &mut migration).await;
    // Whatever happened, end the backup first: then nothing waits any more,
    // and the test ends, failed or passed.
    migration.abort();
    backup.rollback().await.unwrap();
    let waited = tokio::time::timeout(Duration::from_secs(20), reader).await;
    // The node exits with the error, and its connection closes: the
    // migration lock that SQLx still holds on it goes too. `close` can leave
    // open a connection that comes back to the pool at that moment; dropping
    // the pool closes it. Else every later migration of any test waits for ever.
    upgrading.close().await;
    drop(upgrading);
    others.close().await;
    assert!(upgrade_waits, "the upgrade never waited for the backup");
    assert!(reader_queued, "the query never queued behind the upgrade");
    let (failed, ended) = outcome
        .expect("the upgrade waited for the backup without a limit")
        .unwrap();
    let error = failed.expect_err("the upgrade did not wait for the backup");
    assert!(error.to_string().contains("lock timeout"), "{error}");
    let gave_up = ended - since;
    assert!(gave_up < Duration::from_secs(10), "{gave_up:?}");
    let waited = waited.expect("the query waited for ever").unwrap();
    assert!(
        waited < Duration::from_secs(10),
        "a query waited {waited:?}"
    );
    // The reason says which migration, and why.
    let (migration, hint) = vda_server::db::migration_failure(&error);
    assert_eq!(migration, Some(15));
    assert!(
        hint.contains("query_history") && hint.contains("Nothing of migration 15 was changed"),
        "{hint}"
    );
    let db = node(1).await;
    let applied: i64 =
        sqlx::query_scalar("SELECT count(*) FROM _sqlx_migrations WHERE version>=15")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(applied, 0, "nothing of the upgrade is applied");
    let kind = || {
        let (db, schema) = (db.clone(), schema.clone());
        async move {
            sqlx::query_scalar::<_, String>(
                "SELECT column_name::text FROM information_schema.columns
                 WHERE table_schema=$1 AND table_name='query_history' AND column_name='kind'",
            )
            .bind(schema)
            .fetch_optional(&db)
            .await
            .unwrap()
        }
    };
    assert_eq!(kind().await, None);
    // The next start applies it.
    vda_server::db::migrate(&db).await.unwrap();
    assert_eq!(kind().await.as_deref(), Some("kind"));
    db.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&root)
        .await
        .unwrap();
    cleanup.disarm();
    root.close().await;
}

/// The count of rows and their sum of `n`: what a write would change.
async fn shape_of(target: &sqlx::PgPool, table: &str) -> (i64, i64) {
    sqlx::query_as(&format!(
        "SELECT count(*)::int8,coalesce(sum(n),0)::int8 FROM {table}"
    ))
    .fetch_one(target)
    .await
    .unwrap()
}
fn denied_for(v: &Value, code: &str) -> bool {
    v["error"]["code"] == "query_denied"
        && v["error"]["details"]["issues"]
            .as_array()
            .is_some_and(|issues| issues.iter().any(|issue| issue["code"] == code))
}

/// EXPLAIN ANALYZE of a write runs the write, and PostgreSQL reports
/// `EXPLAIN` for it, not the rows it changed: the affected-row limit did not
/// stop it and history counted none. A write in WITH under a SELECT, or next
/// to the statement's own write, is not counted either. Each is refused on
/// every path, for people and agents, with approval required or not, and a
/// request stored before the fix does not run. Plain EXPLAIN of a write still
/// shows the plan.
#[tokio::test]
async fn writes_whose_rows_cannot_be_counted_never_run() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(
        &target_url,
        vec![
            format!("DROP TABLE IF EXISTS {table}_copy"),
            format!("DROP TABLE IF EXISTS {table}"),
        ],
    );
    let t = &table;
    let explain = [
        format!("EXPLAIN ANALYZE UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!("EXPLAIN (ANALYZE) UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!("EXPLAIN (ANALYZE true, FORMAT JSON) UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!("EXPLAIN ANALYSE UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!("EXPLAIN ANALYZE VERBOSE UPDATE {t} SET n=n+1 WHERE id IN (1,2,3) RETURNING id"),
        format!("explain (analyze, buffers) update {t} set n=n+1 where id in (1,2,3)"),
        format!("EXPLAIN (ANALYZE off) UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!("EXPLAIN ANALYZE INSERT INTO {t}(id) VALUES (100),(101),(102)"),
        format!("EXPLAIN ANALYZE DELETE FROM {t} WHERE id IN (1,2,3)"),
        format!("EXPLAIN ANALYZE WITH x AS (UPDATE {t} SET n=n+1 WHERE id IN (1,2,3) RETURNING id) SELECT * FROM x"),
        format!("EXPLAIN ANALYZE CREATE TABLE {t}_copy AS SELECT id FROM {t}"),
    ];
    let hidden = [
        format!("WITH x AS (UPDATE {t} SET n=n+1 WHERE id IN (1,2,3) RETURNING id) SELECT count(*) FROM x"),
        format!("WITH x AS (DELETE FROM {t} WHERE id IN (1,2,3) RETURNING id) SELECT 1"),
        format!("WITH x AS (DELETE FROM {t} WHERE id IN (1,2,3) RETURNING id) INSERT INTO {t}(id) SELECT id+100 FROM x LIMIT 1"),
        format!("WITH x AS (UPDATE {t} SET n=n+1 WHERE id IN (1,2,3) RETURNING id) UPDATE {t} SET n=n+10 WHERE id=4"),
        // The database reports the rows of the new table, none here.
        format!("CREATE TABLE {t}_copy AS WITH d AS (DELETE FROM {t} WHERE id IN (1,2,3) RETURNING id) SELECT 1 AS one LIMIT 0"),
    ];
    let cases: Vec<(&String, &str)> = explain
        .iter()
        .map(|sql| (sql, "explain_analyze_write"))
        .chain(hidden.iter().map(|sql| (sql, "data_modifying_cte")))
        .collect();
    let before = shape_of(&target, t).await;
    for approval in [false, true] {
        let mut policy = Policy::for_environment("development");
        policy.require_approval_for_writes = approval;
        policy.max_affected_rows = 1;
        policy.allow_ddl = true;
        f.policy(&policy).await;
        for (sql, code) in &cases {
            let (s, v) = console(&f, &f.admin_cookie, sql, None).await;
            assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
            assert!(denied_for(&v, code), "{sql}: {v}");
            assert_eq!(
                history_of(&f, sql).await.last().map(|row| row.1.clone()),
                Some("blocked".into()),
                "{sql}"
            );
            let (s, v) = request_write(&f, sql).await;
            assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
            assert!(denied_for(&v, code), "{sql}: {v}");
        }
        assert_eq!(shape_of(&target, t).await, before, "approval={approval}");
    }
    let copy: Option<String> = sqlx::query_scalar("SELECT to_regclass($1)::text")
        .bind(format!("{t}_copy"))
        .fetch_one(&target)
        .await
        .unwrap();
    assert_eq!(copy, None, "CREATE TABLE AS did not run");
    // The plan of a write is still shown, and nothing runs.
    for sql in [
        format!("EXPLAIN UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!("EXPLAIN (ANALYZE false) UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        format!(
            "EXPLAIN WITH x AS (DELETE FROM {t} WHERE id IN (1,2,3) RETURNING id) SELECT * FROM x"
        ),
    ] {
        let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
    }
    assert_eq!(shape_of(&target, t).await, before);
    // An agent is told why, and what to do instead. Each statement is sent
    // by an agent of its own, so refusals do not add up to a pause.
    for (tool_name, sql, action, hint) in [
        (
            "run_query",
            &explain[0],
            "rewrite_sql",
            "EXPLAIN without ANALYZE shows the plan",
        ),
        (
            "propose_write",
            &explain[0],
            "rewrite_sql",
            "propose the write itself with propose_write",
        ),
        (
            "run_query",
            &hidden[0],
            "rewrite_sql",
            "Send each change as its own",
        ),
        (
            "propose_write",
            &hidden[2],
            "rewrite_sql",
            "Send each change as its own",
        ),
    ] {
        let agent = new_agent(
            &f,
            &f.grantor_cookie,
            &format!("Counter {}", Uuid::new_v4().simple()),
            "write",
        )
        .await;
        let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
        let (failed, v) = tool(
            &f,
            &token,
            tool_name,
            json!({"task":"Count the notes","database":f.cluster,"sql":sql}),
        )
        .await;
        assert!(failed, "{tool_name} {sql}: {v}");
        assert_eq!(v["error"]["code"], "query_denied", "{tool_name} {sql}: {v}");
        assert_eq!(v["error"]["fix"]["action"], action, "{v}");
        assert!(
            v["error"]["fix"]["hint"].as_str().unwrap().contains(hint),
            "{tool_name} {sql}: {v}"
        );
        let (_, v) = tool(
            &f,
            &token,
            "check_sql",
            json!({"task":"Count the notes","database":f.cluster,"sql":sql}),
        )
        .await;
        assert_eq!(v["verdict"], "deny", "{v}");
    }
    assert_eq!(shape_of(&target, t).await, before);
    // A request stored before this check, already approved, does not run.
    for (sql, code) in [
        (&explain[0], "explain_analyze_write"),
        (&hidden[0], "data_modifying_cte"),
        (&hidden[1], "data_modifying_cte"),
        (&hidden[4], "data_modifying_cte"),
    ] {
        let stored = f.approval(sql, "approved").await;
        let (s, v) = f
            .request(
                "POST",
                &format!("/approvals/{stored}/execute"),
                &f.grantor_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
        assert!(denied_for(&v, code), "{sql}: {v}");
        let (_, v) = f
            .request(
                "GET",
                &format!("/approvals/{stored}"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(v["status"], "failed", "{sql}: {v}");
    }
    assert_eq!(shape_of(&target, t).await, before);
    let copy: Option<String> = sqlx::query_scalar("SELECT to_regclass($1)::text")
        .bind(format!("{t}_copy"))
        .fetch_one(&target)
        .await
        .unwrap();
    assert_eq!(copy, None, "CREATE TABLE AS did not run");
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// On MySQL EXPLAIN ANALYZE of a write is refused too: the gateway cannot
/// know whether the server runs it (MySQL 8.4 did not change rows here), and
/// it would not see a count. A plain write over the limit is still refused
/// by the limit.
#[tokio::test]
async fn mysql_explain_analyze_of_a_write_is_refused() {
    let Ok(mysql_url) = std::env::var("VISP_GATE_TEST_MYSQL_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_MYSQL_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let mysql = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .connect(&mysql_url)
        .await
        .unwrap();
    let t = format!("vda_explain_{}", Uuid::new_v4().simple());
    let mut leftovers = Cleanup::new(&mysql_url, vec![format!("DROP TABLE IF EXISTS {t}")]);
    for sql in [
        format!("CREATE TABLE {t}(id INT PRIMARY KEY, note TEXT, n INT NOT NULL DEFAULT 0)"),
        format!("INSERT INTO {t}(id,note) VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d'),(5,'e')"),
    ] {
        sqlx::query(&sql).execute(&mysql).await.unwrap();
    }
    let at = url::Url::parse(&mysql_url).unwrap();
    sqlx::query(
        "UPDATE clusters SET engine='mysql',host=$2,port=$3,database=$4,username=$5,password_enc=$6
         WHERE id=$1",
    )
    .bind(f.cluster)
    .bind(at.host_str().unwrap())
    .bind(i32::from(at.port().unwrap_or(3306)))
    .bind(at.path().trim_start_matches('/'))
    .bind(at.username())
    .bind(
        Crypto::new(&[4; 32])
            .encrypt(f.cluster, at.password().unwrap_or(""))
            .unwrap(),
    )
    .execute(&f.db)
    .await
    .unwrap();
    let state = || {
        let mysql = mysql.clone();
        let t = t.clone();
        async move {
            sqlx::query_as::<_, (i64, i64)>(&format!(
                "SELECT CAST(count(*) AS SIGNED),CAST(coalesce(sum(n),0) AS SIGNED) FROM {t}"
            ))
            .fetch_one(&mysql)
            .await
            .unwrap()
        }
    };
    let before = state().await;
    for approval in [false, true] {
        let mut policy = Policy::for_environment("development");
        policy.require_approval_for_writes = approval;
        policy.max_affected_rows = 1;
        f.policy(&policy).await;
        for sql in [
            format!("EXPLAIN ANALYZE UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
            format!("EXPLAIN ANALYZE UPDATE {t} a JOIN {t} b ON a.id=b.id SET a.n=a.n+1 WHERE a.id IN (1,2,3)"),
            format!("EXPLAIN ANALYZE DELETE a FROM {t} a JOIN {t} b ON a.id=b.id WHERE a.id IN (1,2,3)"),
            format!("EXPLAIN ANALYZE INSERT INTO {t}(id) VALUES (100),(101),(102)"),
        ] {
            let (s, v) = console(&f, &f.admin_cookie, &sql, None).await;
            assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
            assert!(denied_for(&v, "explain_analyze_write"), "{sql}: {v}");
            // It does not send a MySQL caller to a plan it cannot get.
            assert!(
                v.to_string()
                    .contains("On MySQL the plan of a write is not available"),
                "{sql}: {v}"
            );
            let (s, v) = request_write(&f, &sql).await;
            assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
            assert!(denied_for(&v, "explain_analyze_write"), "{sql}: {v}");
        }
    }
    let mut policy = Policy::for_environment("development");
    policy.require_approval_for_writes = false;
    policy.max_affected_rows = 1;
    f.policy(&policy).await;
    let (s, v) = console(
        &f,
        &f.admin_cookie,
        &format!("UPDATE {t} SET n=n+1 WHERE id IN (1,2,3)"),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
    assert_eq!(
        v["error"]["message"],
        "Affected row limit exceeded; transaction rolled back"
    );
    assert_eq!(state().await, before);
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&mysql)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// A MySQL target with a table `t` of five rows, for the cluster of `f`. The
/// pool on that target, the table's name and a cleanup that drops every
/// table and view whose name starts with it.
async fn mysql_target(f: &Fixture, prefix: &str) -> Option<(sqlx::MySqlPool, String, Cleanup)> {
    let Ok(mysql_url) = std::env::var("VISP_GATE_TEST_MYSQL_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_MYSQL_URL is not set");
        return None;
    };
    let mysql = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .connect(&mysql_url)
        .await
        .unwrap();
    let t = format!("{prefix}_{}", Uuid::new_v4().simple());
    let cleanup = Cleanup::new(
        &mysql_url,
        vec![
            format!("DROP VIEW IF EXISTS {t}_v"),
            format!("DROP TABLE IF EXISTS {t}, {t}_new, {t}_copy, {t}_like, {t}_renamed"),
        ],
    );
    for sql in [
        format!("CREATE TABLE {t}(id INT PRIMARY KEY, note TEXT, n INT NOT NULL DEFAULT 0)"),
        format!("INSERT INTO {t}(id,note) VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d'),(5,'e')"),
    ] {
        sqlx::query(&sql).execute(&mysql).await.unwrap();
    }
    let at = url::Url::parse(&mysql_url).unwrap();
    sqlx::query(
        "UPDATE clusters SET engine='mysql',host=$2,port=$3,database=$4,username=$5,password_enc=$6
         WHERE id=$1",
    )
    .bind(f.cluster)
    .bind(at.host_str().unwrap())
    .bind(i32::from(at.port().unwrap_or(3306)))
    .bind(at.path().trim_start_matches('/'))
    .bind(at.username())
    .bind(
        Crypto::new(&[4; 32])
            .encrypt(f.cluster, at.password().unwrap_or(""))
            .unwrap(),
    )
    .execute(&f.db)
    .await
    .unwrap();
    Some((mysql, t, cleanup))
}
/// The tables and views whose name starts with `t`, the rows of `t` and
/// the sum of its `n`, and the databases whose name starts with `t`.
async fn mysql_shape(mysql: &sqlx::MySqlPool, t: &str) -> (Vec<String>, i64, i64, i64) {
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT CAST(table_name AS CHAR) FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name LIKE CONCAT(?, '%') ORDER BY 1",
    )
    .bind(t)
    .fetch_all(mysql)
    .await
    .unwrap();
    let (rows, sum): (i64, i64) = sqlx::query_as(&format!(
        "SELECT CAST(count(*) AS SIGNED),CAST(coalesce(sum(n),0) AS SIGNED) FROM {t}"
    ))
    .fetch_one(mysql)
    .await
    .unwrap();
    let databases: i64 = sqlx::query_scalar(
        "SELECT CAST(count(*) AS SIGNED) FROM information_schema.schemata
         WHERE schema_name LIKE CONCAT(?, '%')",
    )
    .bind(t)
    .fetch_one(mysql)
    .await
    .unwrap();
    (names, rows, sum, databases)
}
/// One statement of each kind of schema change the guard knows, on MySQL.
fn mysql_schema_changes(t: &str) -> Vec<String> {
    vec![
        format!("CREATE TABLE {t}_new (id INT)"),
        format!("CREATE TABLE {t}_copy AS SELECT id, note FROM {t}"),
        format!("CREATE TABLE {t}_copy SELECT id FROM {t}"),
        format!("CREATE TABLE {t}_like LIKE {t}"),
        format!("CREATE TEMPORARY TABLE {t}_tmp (id INT)"),
        format!("CREATE VIEW {t}_v AS SELECT id FROM {t}"),
        format!("CREATE OR REPLACE VIEW {t}_v AS SELECT id FROM {t}"),
        format!("ALTER VIEW {t}_v AS SELECT id, note FROM {t}"),
        format!("DROP VIEW {t}_v"),
        format!("ALTER TABLE {t} ADD COLUMN x INT"),
        format!("CREATE INDEX {t}_i ON {t}(n)"),
        format!("DROP INDEX {t}_i ON {t}"),
        format!("CREATE DATABASE {t}_db"),
        format!("DROP TRIGGER IF EXISTS {t}_tr"),
        format!("TRUNCATE TABLE {t}"),
        format!("RENAME TABLE {t} TO {t}_renamed"),
        format!("DROP TABLE {t}"),
    ]
}

/// MySQL commits most schema changes by itself, outside the transaction in
/// which the gateway counts, limits and rolls back a change, so the gateway
/// cannot run one safely; and outside that transaction its MySQL sessions are
/// read-only. Each kind used to be accepted at `POST /approvals` and to fail
/// at "Approve and run" with 502 "Cannot execute statement in a READ ONLY
/// transaction". Now each is refused when it is checked, run or requested,
/// with the reason (`mysql_schema_change`); an agent is told to stop; a
/// request stored earlier is refused when it is run; nothing changes.
#[tokio::test]
async fn mysql_schema_changes_are_refused_before_they_are_requested() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let Some((mysql, t, mut leftovers)) = mysql_target(&f, "vda_ddl").await else {
        return f.close().await;
    };
    let mut policy = Policy::for_environment("development");
    policy.allow_ddl = true;
    f.policy(&policy).await;
    let before = mysql_shape(&mysql, &t).await;
    assert_eq!(before, (vec![t.clone()], 5, 0, 0));
    let statements = mysql_schema_changes(&t);
    for sql in &statements {
        let (s, v) = f
            .request(
                "POST",
                &format!("/clusters/{}/analyze", f.cluster),
                &f.grantor_cookie,
                Some(json!({ "sql": sql })),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
        assert_eq!(v["verdict"], "deny", "{sql}: {v}");
        // No policy or access lets it run here: nobody is sent to change one.
        assert_eq!(
            (
                &v["preflight"]["state"],
                &v["preflight"]["action"],
                &v["preflight"]["code"]
            ),
            (
                &json!("blocked"),
                &json!("edit_sql"),
                &json!("mysql_schema_change")
            ),
            "{sql}: {v}"
        );
        let (s, v) = console(&f, &f.grantor_cookie, sql, None).await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
        assert!(denied_for(&v, "mysql_schema_change"), "{sql}: {v}");
        let (s, v) = request_write(&f, sql).await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
        assert!(denied_for(&v, "mysql_schema_change"), "{sql}: {v}");
        assert!(
            v.to_string()
                .contains("MySQL commits most schema changes by itself"),
            "{sql}: {v}"
        );
    }
    // With schema changes off in the policy the answer is the same: the
    // person is not sent to change a policy that would not let it run.
    policy.allow_ddl = false;
    f.policy(&policy).await;
    for sql in &statements {
        let (s, v) = f
            .request(
                "POST",
                &format!("/clusters/{}/analyze", f.cluster),
                &f.grantor_cookie,
                Some(json!({ "sql": sql })),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{sql}: {v}");
        assert_eq!(v["verdict"], "deny", "{sql}: {v}");
        assert_eq!(
            (
                &v["preflight"]["state"],
                &v["preflight"]["action"],
                &v["preflight"]["code"]
            ),
            (
                &json!("blocked"),
                &json!("edit_sql"),
                &json!("mysql_schema_change")
            ),
            "{sql}: {v}"
        );
        assert!(!v.to_string().contains("ddl_disabled"), "{sql}: {v}");
    }
    policy.allow_ddl = true;
    f.policy(&policy).await;
    // A request stored earlier, already approved, does not run.
    for sql in [&statements[1], &statements[14]] {
        let stored = f.approval(sql, "approved").await;
        let (s, v) = f
            .request(
                "POST",
                &format!("/approvals/{stored}/execute"),
                &f.grantor_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{sql}: {v}");
        assert!(denied_for(&v, "mysql_schema_change"), "{sql}: {v}");
        let (_, v) = f
            .request(
                "GET",
                &format!("/approvals/{stored}"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(v["status"], "failed", "{sql}: {v}");
    }
    // An agent is told that this cannot run here, and to stop.
    let agent = new_agent(&f, &f.grantor_cookie, "Schema helper", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let (failed, v) = tool(
        &f,
        &token,
        "propose_write",
        json!({"task":"Copy the notes","database":f.cluster,"sql":statements[1]}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "query_denied", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "stop", "{v}");
    assert!(
        v["error"]["fix"]["hint"]
            .as_str()
            .unwrap()
            .contains("cannot run through the gateway on MySQL"),
        "{v}"
    );
    assert_eq!(mysql_shape(&mysql, &t).await, before);
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&mysql)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// A statement on `t` that looks at 5^12 rows, one by one: it runs far
/// longer than 100 ms on PostgreSQL and MySQL.
fn slow_count(t: &str) -> String {
    let names = (0..12).map(|n| format!("t{n}")).collect::<Vec<_>>();
    let tables = names
        .iter()
        .map(|name| format!("{t} {name}"))
        .collect::<Vec<_>>()
        .join(", ");
    let sum = names
        .iter()
        .map(|name| format!("{name}.id"))
        .collect::<Vec<_>>()
        .join(" + ");
    format!("SELECT count(*) FROM {tables} WHERE {sum} < 0")
}
/// Run `sql` from the console as the cluster's administrator, cancel it
/// once the gateway has it, and return the answer.
async fn cancelled_run(f: &Fixture, sql: &str) -> (StatusCode, Value) {
    let query_id = Uuid::new_v4();
    let path = format!("/clusters/{}/query", f.cluster);
    let run = f.request(
        "POST",
        &path,
        &f.grantor_cookie,
        Some(json!({ "sql": sql, "query_id": query_id })),
    );
    let cancel = async {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        while !f.state.core.active.contains_key(&query_id) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the query never started"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let (s, v) = f
            .request(
                "POST",
                &format!("/queries/{query_id}/cancel"),
                &f.grantor_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    };
    tokio::join!(run, cancel).0
}
/// Point the fixture's cluster at a port where nothing listens.
async fn unreachable(f: &Fixture) {
    sqlx::query("UPDATE clusters SET port=9, updated_at=now() WHERE id=$1")
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
}
/// The answer is 502 `upstream` with `details.reason` set to `reason`, and
/// nothing else in `details`.
fn upstream_because(s: StatusCode, v: &Value, reason: &str, context: &str) {
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{context}: {v}");
    assert_eq!(v["error"]["code"], "upstream", "{context}: {v}");
    assert_eq!(
        v["error"]["details"],
        json!({ "reason": reason }),
        "{context}: {v}"
    );
}

/// A client tells the failures of a statement apart by `details.reason` of
/// the 502 `upstream` answer, not by its message: each reason that can
/// happen on PostgreSQL, through the gateway. (`cost_unknown` cannot:
/// PostgreSQL always estimates a cost; see the MySQL test.)
#[tokio::test]
async fn every_upstream_failure_says_why_on_postgres() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let t = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {t}")]);
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    policy.require_approval_for_writes = false;
    policy.max_affected_rows = 1;
    f.policy(&policy).await;
    // The database's own message, and the same reason for a request whose
    // dry run fails.
    let sql = format!("SELECT nosuch FROM {t}");
    let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
    upstream_because(s, &v, "database", &sql);
    assert!(
        v["error"]["message"].as_str().unwrap().contains("nosuch"),
        "{v}"
    );
    let sql = format!("UPDATE {t} SET nosuch = 1 WHERE id = 1");
    let (s, v) = request_write(&f, &sql).await;
    upstream_because(s, &v, "database", &sql);
    // The database's message, hidden: it could hold a masked value.
    let sql = format!("SELECT email::integer FROM {t}");
    let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
    upstream_because(s, &v, "hidden", &sql);
    assert_hidden(&v, &["secret"], &sql);
    // More rows than the policy lets a write change.
    let sql = format!("UPDATE {t} SET n = n + 1 WHERE id IN (1, 2, 3)");
    let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
    upstream_because(s, &v, "affected_row_limit", &sql);
    // Cancelled by a person.
    let (s, v) = cancelled_run(&f, &slow_count(&t)).await;
    upstream_because(s, &v, "cancelled", "cancel");
    // Past the statement time limit.
    policy.statement_timeout_ms = 100;
    policy.lock_timeout_ms = 100;
    f.policy(&policy).await;
    let (s, v) = console(&f, &f.grantor_cookie, &slow_count(&t), None).await;
    upstream_because(s, &v, "timeout", "timeout");
    // No connection to the database (within a time limit longer than the
    // pool's wait for a connection).
    policy.statement_timeout_ms = 60000;
    policy.lock_timeout_ms = 10000;
    f.policy(&policy).await;
    unreachable(&f).await;
    let (s, v) = console(&f, &f.grantor_cookie, &format!("SELECT id FROM {t}"), None).await;
    upstream_because(s, &v, "unavailable", "unreachable");
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// The same on MySQL, and `cost_unknown`: MySQL gives no cost for a
/// statement without a table, and the policy has a cost limit.
#[tokio::test]
async fn every_upstream_failure_says_why_on_mysql() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let Some((mysql, t, mut leftovers)) = mysql_target(&f, "vda_reason").await else {
        return f.close().await;
    };
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["note".into()];
    policy.require_approval_for_writes = false;
    policy.max_affected_rows = 1;
    f.policy(&policy).await;
    let sql = format!("SELECT nosuch FROM {t}");
    let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
    upstream_because(s, &v, "database", &sql);
    assert!(
        v["error"]["message"].as_str().unwrap().contains("nosuch"),
        "{v}"
    );
    let sql = format!("SELECT id FROM {t} WHERE JSON_EXTRACT(note, '$.a') IS NULL");
    let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
    upstream_because(s, &v, "hidden", &sql);
    let sql = format!("UPDATE {t} SET n = n + 1 WHERE id IN (1, 2, 3)");
    let (s, v) = console(&f, &f.grantor_cookie, &sql, None).await;
    upstream_because(s, &v, "affected_row_limit", &sql);
    // The same reason after "Approve and run".
    policy.require_approval_for_writes = true;
    f.policy(&policy).await;
    let (id, _) = requested(&f, &sql).await;
    let (s, v) = approve(&f, id, true).await;
    upstream_because(s, &v, "affected_row_limit", "approve and run");
    policy.require_approval_for_writes = false;
    let (s, v) = cancelled_run(&f, &slow_count(&t)).await;
    upstream_because(s, &v, "cancelled", "cancel");
    policy.statement_timeout_ms = 100;
    policy.lock_timeout_ms = 100;
    f.policy(&policy).await;
    let (s, v) = console(&f, &f.grantor_cookie, &slow_count(&t), None).await;
    upstream_because(s, &v, "timeout", "timeout");
    policy.statement_timeout_ms = 60000;
    policy.lock_timeout_ms = 10000;
    policy.max_cost = Some(1000.0);
    f.policy(&policy).await;
    let (s, v) = console(&f, &f.grantor_cookie, "SELECT 1", None).await;
    upstream_because(s, &v, "cost_unknown", "cost");
    assert_eq!(v["error"]["message"], "Query cost could not be determined");
    unreachable(&f).await;
    let (s, v) = console(&f, &f.grantor_cookie, &format!("SELECT id FROM {t}"), None).await;
    upstream_because(s, &v, "unavailable", "unreachable");
    assert_eq!(mysql_shape(&mysql, &t).await.1, 5);
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&mysql)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// Store a password for the fixture's cluster that the database refuses.
async fn wrong_password(f: &Fixture) {
    sqlx::query("UPDATE clusters SET password_enc=$2, updated_at=now() WHERE id=$1")
        .bind(f.cluster)
        .bind(
            Crypto::new(&[4; 32])
                .encrypt(f.cluster, "a-password-the-database-refuses")
                .unwrap(),
        )
        .execute(&f.db)
        .await
        .unwrap();
}
/// The database refuses the gateway's login (a wrong stored password): the
/// reason is `unavailable` on a plain table and on a masked one, where the
/// message is the database's too, never hidden (a login error holds no row
/// value); the same for the schema read; an agent is not told to change its
/// SQL. `refused` is a piece of the database's message.
async fn a_refused_login_says_unavailable(
    f: &Fixture,
    policy: &mut Policy,
    t: &str,
    masked: &str,
    refused: &str,
) {
    wrong_password(f).await;
    let sql = format!("SELECT id, {masked} FROM {t}");
    let mut messages = Vec::new();
    for masking in [vec![], vec![masked.to_owned()]] {
        policy.masked_columns = masking;
        f.policy(policy).await;
        let (s, v) = console(f, &f.grantor_cookie, &sql, None).await;
        upstream_because(s, &v, "unavailable", &sql);
        messages.push(v["error"]["message"].clone());
    }
    // The same message on a masked table as on a plain one: the database's.
    assert!(
        messages[0].as_str().unwrap().contains(refused),
        "{messages:?}"
    );
    assert_eq!(messages[0], messages[1]);
    let (s, v) = f
        .request(
            "GET",
            &format!("/clusters/{}/schema?refresh=true", f.cluster),
            &f.grantor_cookie,
            None,
        )
        .await;
    upstream_because(s, &v, "unavailable", "schema");
    let agent = new_agent(f, &f.grantor_cookie, "Login check", "read").await;
    let (_, token) = new_token(f, &f.grantor_cookie, agent).await;
    let (failed, v) = tool(
        f,
        &token,
        "run_query",
        json!({"task":"Read","database":f.cluster,"sql":format!("SELECT id, {masked} FROM {t}")}),
    )
    .await;
    assert!(failed, "{v}");
    assert_eq!(v["error"]["code"], "upstream", "{v}");
    assert_eq!(v["error"]["fix"]["action"], "retry_later", "{v}");
}

/// PostgreSQL: a refused login, and a write that waits for a row another
/// session holds until the policy's lock timeout ends it (55P03).
#[tokio::test]
async fn a_refused_login_and_a_lock_timeout_say_why_on_postgres() {
    const MASKED: &str = "email";
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let t = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {t}")]);
    let mut policy = Policy::for_environment("development");
    policy.require_approval_for_writes = false;
    policy.lock_timeout_ms = 200;
    f.policy(&policy).await;
    let mut holder = target.begin().await.unwrap();
    sqlx::query(&format!("SELECT id FROM {t} WHERE id = 1 FOR UPDATE"))
        .execute(&mut *holder)
        .await
        .unwrap();
    let sql = format!("UPDATE {t} SET n = n + 1 WHERE id = 1");
    let plain = console(&f, &f.grantor_cookie, &sql, None).await;
    // On a table with a masked column the message is hidden, and the reason
    // with it (a follow-up may tell this one apart).
    policy.masked_columns = vec![MASKED.into()];
    f.policy(&policy).await;
    let masked = console(&f, &f.grantor_cookie, &sql, None).await;
    // Let go of the row before asserting, so a failure leaves nothing locked
    // and the table can be dropped.
    holder.rollback().await.unwrap();
    upstream_because(plain.0, &plain.1, "lock_timeout", &sql);
    upstream_because(masked.0, &masked.1, "hidden", &sql);
    a_refused_login_says_unavailable(
        &f,
        &mut policy,
        &t,
        MASKED,
        "password authentication failed",
    )
    .await;
    // A request's dry run takes its connection on the write path.
    let sql = format!("UPDATE {t} SET n = n + 1 WHERE id = 1");
    let (s, v) = request_write(&f, &sql).await;
    upstream_because(s, &v, "unavailable", &sql);
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// MySQL: the same; the lock wait ends with 1205.
#[tokio::test]
async fn a_refused_login_and_a_lock_timeout_say_why_on_mysql() {
    const MASKED: &str = "note";
    let Some(f) = Fixture::new().await else {
        return;
    };
    let Some((mysql, t, mut leftovers)) = mysql_target(&f, "vda_login").await else {
        return f.close().await;
    };
    let mut policy = Policy::for_environment("development");
    policy.require_approval_for_writes = false;
    policy.lock_timeout_ms = 1000;
    f.policy(&policy).await;
    let mut holder = mysql.begin().await.unwrap();
    sqlx::query(&format!("SELECT id FROM {t} WHERE id = 1 FOR UPDATE"))
        .execute(&mut *holder)
        .await
        .unwrap();
    let sql = format!("UPDATE {t} SET n = n + 1 WHERE id = 1");
    let plain = console(&f, &f.grantor_cookie, &sql, None).await;
    // On a table with a masked column the message is hidden, and the reason
    // with it (a follow-up may tell this one apart).
    policy.masked_columns = vec![MASKED.into()];
    f.policy(&policy).await;
    let masked = console(&f, &f.grantor_cookie, &sql, None).await;
    // Let go of the row before asserting, so a failure leaves nothing locked
    // and the table can be dropped.
    holder.rollback().await.unwrap();
    upstream_because(plain.0, &plain.1, "lock_timeout", &sql);
    upstream_because(masked.0, &masked.1, "hidden", &sql);
    a_refused_login_says_unavailable(&f, &mut policy, &t, MASKED, "Access denied").await;
    sqlx::query(&format!("DROP TABLE {t}"))
        .execute(&mysql)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

/// An agent whose approved write was refused because the database's row
/// limit was lowered afterwards reads one outcome, and one piece of advice: the
/// write did not run, the request is used up, and it may ask again only if
/// the limit was raised. Raising the limit does not revive the request; a
/// new proposal is accepted.
#[tokio::test]
async fn an_agent_reads_why_its_approved_write_was_refused_by_a_lowered_limit() {
    let Ok(target_url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_POSTGRES_URL is not set");
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&target_url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let mut leftovers = Cleanup::new(&target_url, vec![format!("DROP TABLE IF EXISTS {table}")]);
    let mut policy = Policy::for_environment("development");
    policy.masked_columns = vec!["email".into()];
    policy.require_approval_for_writes = true;
    f.policy(&policy).await;
    let agent = new_agent(&f, &f.grantor_cookie, "Limited", "write").await;
    let (_, token) = new_token(&f, &f.grantor_cookie, agent).await;
    let sql = format!("UPDATE {table} SET note='limited' WHERE id IN (1,2,3)");
    let propose = json!({"task":"Fix three notes","database":f.cluster,"sql":sql});
    let (failed, v) = tool(&f, &token, "propose_write", propose.clone()).await;
    assert!(!failed, "{v}");
    let id: Uuid = v["approval_id"].as_str().unwrap().parse().unwrap();
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/preview"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["preview"]["affected_rows"], 3, "{v}");
    let (s, v) = approve(&f, id, false).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    policy.max_affected_rows = 1;
    f.policy(&policy).await;
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], "approved_above_limit", "{v}");
    let (failed, v) = tool(
        &f,
        &token,
        "get_approval",
        json!({"task":"Check","approval_id":id}),
    )
    .await;
    assert!(!failed, "{v}");
    let mut body = v.clone();
    let object = body.as_object_mut().unwrap();
    for volatile in [
        "created_at",
        "decided_at",
        "executed_at",
        "expires_at",
        "reviewed_at",
    ] {
        object.remove(volatile);
    }
    assert_eq!(
        body,
        json!({
            "approval_id": id,
            "database": f.cluster,
            "status": "failed",
            "previewed": true,
            "review_note": "ok",
            "executed_rows": null,
            "error_code": "approved_above_limit",
            "error": "The write was not run: it changes more rows than this database's row limit now allows. The request is used up.",
            "fix": {
                "action": "ask_owner",
                "hint": "The write did not run, and the request is used up: it changes more rows than this database's row limit now allows. Tell your owner. Propose the write again only if they say the limit was raised, or propose a smaller change."
            }
        }),
        "{v}"
    );
    assert_eq!(
        note_and_n(&target, &table, 1).await.0,
        "first",
        "nothing ran"
    );
    // The request is used up, also once the limit is raised again.
    policy.max_affected_rows = 1000;
    f.policy(&policy).await;
    let (s, v) = f
        .request(
            "POST",
            &format!("/approvals/{id}/execute"),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(
        v["error"]["message"], "Approval is expired, not approved or already consumed",
        "{v}"
    );
    // A new proposal of the same write is accepted.
    let (failed, v) = tool(&f, &token, "propose_write", propose).await;
    assert!(!failed, "{v}");
    assert_ne!(v["approval_id"], json!(id), "{v}");
    sqlx::query(&format!("DROP TABLE {table}"))
        .execute(&target)
        .await
        .unwrap();
    leftovers.disarm();
    f.close().await;
}

#[tokio::test]
async fn execution_outcomes_survive_metadata_faults_and_commit_disconnects() {
    let Ok(url) = std::env::var("VISP_GATE_TEST_POSTGRES_URL") else {
        return;
    };
    let Some(f) = Fixture::new().await else {
        return;
    };
    let target = sqlx::PgPool::connect(&url).await.unwrap();
    let table = safe_table(&f, &target).await;
    let _cleanup = Cleanup::new(
        &url,
        vec![
            format!("DROP TABLE IF EXISTS {table}"),
            format!("DROP FUNCTION IF EXISTS {table}_fault()"),
        ],
    );
    let receiver = Receiver::start().await;
    new_secret(&f).await;
    put_notices(
        &f,
        notice_body(
            Some(&receiver.url("outcomes")),
            true,
            "webhook",
            &["approval.executed", "approval.failed"],
        ),
    )
    .await;

    // A caller-controlled task cannot label a normal run as a preview.
    let (s, v) = console(
        &f,
        &f.grantor_cookie,
        "SELECT 1",
        Some("Dry run, rolled back"),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, history) = f.request("GET", "/history", &f.grantor_cookie, None).await;
    let row = &history["items"][0];
    assert_eq!(row["execution_kind"], "execution");
    assert_eq!(row.get("approval_id"), Some(&Value::Null));
    assert_eq!(row["task"], "Dry run, rolled back");

    // Sequences advance even when a transaction aborts. Reject two History
    // updates and the first receipt, including its enclosing transaction.
    sqlx::raw_sql("
        CREATE SEQUENCE history_attempt;
        CREATE SEQUENCE receipt_attempt;
        CREATE FUNCTION fail_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF nextval(TG_ARGV[0]::regclass) <= TG_ARGV[1]::int THEN
                RAISE EXCEPTION 'injected metadata failure';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER history_fault BEFORE UPDATE ON query_history FOR EACH ROW
          WHEN (NEW.execution_kind='execution') EXECUTE FUNCTION fail_metadata('history_attempt','2');
        CREATE TRIGGER receipt_fault BEFORE UPDATE OF receipt ON approvals FOR EACH ROW
          EXECUTE FUNCTION fail_metadata('receipt_attempt','1');
    ").execute(&f.db).await.unwrap();
    let sql = format!("UPDATE {table} SET n=n+1 WHERE id=1");
    for (case, code) in [
        ("confirmed", None),
        ("disconnect", Some("outcome_unknown")),
        ("rejected", Some("upstream")),
    ] {
        if case != "confirmed" {
            // Only COMMIT fires this trigger. The preview still rolls back normally.
            let fault = if case == "disconnect" {
                "PERFORM pg_terminate_backend(pg_backend_pid());"
            } else {
                "RAISE EXCEPTION 'constraint rejected' USING ERRCODE='23514';"
            };
            sqlx::raw_sql(&format!("CREATE OR REPLACE FUNCTION {table}_fault() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN {fault} RETURN NEW; END $$;
              DROP TRIGGER IF EXISTS commit_fault ON {table};
              CREATE CONSTRAINT TRIGGER commit_fault AFTER UPDATE ON {table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION {table}_fault();")).execute(&target).await.unwrap();
        }
        let (s, v) = request_write(&f, &sql).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        let id: Uuid = v["id"].as_str().unwrap().parse().unwrap();
        let (s, v) = f
            .request(
                "POST",
                &format!("/approvals/{id}/approve"),
                &f.admin_cookie,
                Some(json!({"run":true})),
            )
            .await;
        let (event, status) = if let Some(code) = code {
            assert_eq!(s, StatusCode::BAD_GATEWAY, "{v}");
            assert_eq!(v["error"]["code"], code, "{v}");
            let (_, saved) = f
                .request("GET", &format!("/approvals/{id}"), &f.admin_cookie, None)
                .await;
            assert_eq!(saved["status"], "failed");
            assert_eq!(saved["error_code"], code);
            assert_eq!(saved["receipt"], Value::Null);
            (
                "approval.failed",
                if case == "disconnect" {
                    "unknown"
                } else {
                    "error"
                },
            )
        } else {
            assert_eq!(s, StatusCode::OK, "{v}");
            assert_eq!(v["status"], "executed");
            assert_eq!(v["receipt"]["affected_rows"], 1);
            let (_, receipt) = f
                .request(
                    "GET",
                    &format!("/approvals/{id}/receipt"),
                    &f.admin_cookie,
                    None,
                )
                .await;
            assert_eq!(receipt["valid"], true);
            ("approval.executed", "ok")
        };
        let (s, _) = f
            .request(
                "POST",
                &format!("/approvals/{id}/execute"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(note_and_n(&target, &table, 1).await.1, 1);
        let notices = notices_of(&f, id).await;
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].0, event);
        let audit: Vec<(String, Value)> = sqlx::query_as(
            "SELECT action,details FROM audit_log WHERE target_id=$1
             AND action IN ('approval.failed','approval.executed')",
        )
        .bind(id)
        .fetch_all(&f.db)
        .await
        .unwrap();
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0].0, event);
        if let Some(code) = code {
            assert_eq!(audit[0].1["code"], code);
            assert_eq!(notices[0].3["error_code"], code);
        }
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let (_, history) = f.request("GET", "/history", &f.grantor_cookie, None).await;
                let rows: Vec<_> = history["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|r| r["approval_id"] == json!(id))
                    .collect();
                assert_eq!(rows.len(), 2, "{history}");
                assert_eq!(rows[1]["execution_kind"], "preview");
                assert_eq!(rows[1]["status"], "ok");
                assert_eq!(rows[0]["execution_kind"], "execution");
                assert!(rows[0].get("cluster_ref").is_none());
                if rows[0]["status"] != "running" {
                    assert_eq!(rows[0]["status"], status, "{history}");
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
    }
    // Simulate a process that died after queueing completion. Repair only
    // the exact attempt, even when the same SQL ran for several approvals.
    let confirmed:Uuid = sqlx::query_scalar(
        "SELECT id FROM query_history WHERE execution_kind='execution' AND approval_id IS NOT NULL AND status='ok'"
    ).fetch_one(&f.db).await.unwrap();
    sqlx::query("INSERT INTO pending_history_completions SELECT id,status,row_count,elapsed_ms,error FROM query_history WHERE id=$1")
        .bind(confirmed).execute(&f.db).await.unwrap();
    sqlx::query(
        "UPDATE query_history SET status='unknown',error='abandoned',elapsed_ms=NULL WHERE id=$1",
    )
    .bind(confirmed)
    .execute(&f.db)
    .await
    .unwrap();
    vda_server::health::recover_executions(&f.state)
        .await
        .unwrap();
    let statuses: Vec<String> = sqlx::query_scalar(
        "SELECT status FROM query_history WHERE execution_kind='execution' AND sql=$1 ORDER BY created_at,id"
    ).bind(&sql).fetch_all(&f.db).await.unwrap();
    assert_eq!(statuses, ["ok", "unknown", "error"]);
    let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM pending_history_completions")
        .fetch_one(&f.db)
        .await
        .unwrap();
    assert_eq!(pending, 0);
    assert_eq!(note_and_n(&target, &table, 1).await.1, 1);
    f.close().await;
}

/// The console's views of the inbox: a list of several statuses, and a count
/// for each view from the same answer.
#[tokio::test]
async fn approval_lists_hold_a_whole_view_and_count_every_view() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    const DONE: [&str; 5] = ["executed", "failed", "rejected", "withdrawn", "expired"];
    for status in ["approved", "executing"].into_iter().chain(DONE) {
        f.approval("viewed", status).await;
    }
    let get = |query: &'static str| f.request("GET", query, &f.admin_cookie, None);
    let shown = |page: &Value| -> Vec<String> {
        let mut all: Vec<String> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["status"].as_str().unwrap().to_owned())
            .collect();
        all.sort();
        all
    };
    let (s, approved) = get("/approvals?q=viewed&status=approved,executing").await;
    assert_eq!(s, StatusCode::OK, "{approved}");
    assert_eq!(shown(&approved), ["approved", "executing"]);
    // Every view is counted, whichever one is listed. `approved` still means
    // that one status.
    for (view, count) in [
        ("all", 7),
        ("pending", 0),
        ("approved", 1),
        ("executing", 1),
        ("done", 5),
        ("reviewable", 0),
    ] {
        assert_eq!(approved["counts"][view], count, "{view}: {approved}");
    }
    let done = "/approvals?q=viewed&status=executed,failed,rejected,withdrawn,expired";
    let (_, listed) = get(done).await;
    let mut wanted = DONE;
    wanted.sort_unstable();
    assert_eq!(shown(&listed), wanted);
    // Paging holds across the statuses of one list, newest first.
    let (_, first) =
        get("/approvals?q=viewed&status=executed,failed,rejected,withdrawn,expired&limit=2").await;
    let (_, rest) = f
        .request(
            "GET",
            &format!("{done}&cursor={}", first["next_cursor"].as_str().unwrap()),
            &f.admin_cookie,
            None,
        )
        .await;
    let ids = |page: &Value| -> Vec<Value> {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].clone())
            .collect()
    };
    assert_eq!([ids(&first), ids(&rest)].concat(), ids(&listed));
    // One status works as before, and one unknown name refuses the list.
    let (_, one) = get("/approvals?q=viewed&status=failed").await;
    assert_eq!(shown(&one), ["failed"]);
    for bad in [
        "/approvals?status=approved,nonsense",
        "/approvals?status=approved,",
        "/approvals?status=",
    ] {
        assert_eq!(get(bad).await.0, StatusCode::BAD_REQUEST, "{bad}");
    }
    f.close().await;
}

/// The approvals search also reads the requester's email and the cluster's
/// name, and never finds a request its reader may not see.
#[tokio::test]
async fn approval_search_reads_the_email_and_the_cluster_name() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    // The fixture's names are the emails: only the email may hold the word.
    sqlx::query("UPDATE users SET name='Person'")
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("UPDATE clusters SET name='Harbour-Orders' WHERE id=$1")
        .bind(f.cluster)
        .execute(&f.db)
        .await
        .unwrap();
    let other = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO clusters SELECT (jsonb_populate_record(c,jsonb_build_object('id',$2,'name','Elsewhere'))).*
        FROM clusters c WHERE id=$1",
    )
    .bind(f.cluster)
    .bind(other)
    .execute(&f.db)
    .await
    .unwrap();
    let wanted = f.approval("select 1", "pending").await;
    let unrelated = f.approval("select 1", "pending").await;
    sqlx::query("UPDATE approvals SET requester_id=$1,cluster_id=$2 WHERE id=$3")
        .bind(f.admin)
        .bind(other)
        .bind(unrelated)
        .execute(&f.db)
        .await
        .unwrap();
    // Read access to the cluster does not show another person's requests.
    sqlx::query(
        "INSERT INTO grants(id,user_id,scope,scope_id,level) VALUES ($1,$2,'cluster',$3,'read')",
    )
    .bind(Uuid::new_v4())
    .bind(f.recipient)
    .bind(f.cluster)
    .execute(&f.db)
    .await
    .unwrap();
    let reader = Fixture::session(&f.db, f.recipient).await;
    for q in ["GRANTOR@Harden.example", "harbour-ORDERS"] {
        let path = format!("/approvals?q={q}");
        let (s, found) = f.request("GET", &path, &f.admin_cookie, None).await;
        assert_eq!(s, StatusCode::OK, "{found}");
        let items = found["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{q}: {found}");
        assert_eq!(items[0]["id"], json!(wanted), "{q}");
        for (count, n) in [("all", 1), ("pending", 1), ("reviewable", 1), ("mine", 0)] {
            assert_eq!(found["counts"][count], n, "{q}: {count}");
        }
        let (s, hidden) = f.request("GET", &path, &reader, None).await;
        assert_eq!(s, StatusCode::OK, "{hidden}");
        assert_eq!(hidden["items"], json!([]), "{q}");
        for (count, n) in hidden["counts"].as_object().unwrap() {
            assert_eq!(n, 0, "{q}: {count}");
        }
    }
    f.close().await;
}
#[tokio::test]
async fn reporting_visibility_windows_and_paging() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    sqlx::query("INSERT INTO query_history(id,cluster_id,user_id,cluster_name,user_email,sql,verdict,status)
        SELECT gen_random_uuid(),$1,$2,'cluster','a','select 1','allow',s
        FROM unnest(ARRAY['ok','blocked','error','running','unknown','cancelled']) s")
        .bind(f.cluster).bind(f.grantor).execute(&f.db).await.unwrap();
    sqlx::query("INSERT INTO query_history(id,cluster_id,user_id,cluster_name,user_email,sql,verdict,status,created_at)
        SELECT gen_random_uuid(),$1,$2,'cluster','b','select 2','allow','ok',now() FROM generate_series(1,51)
        UNION ALL SELECT gen_random_uuid(),$1,$3,'cluster','a','old','allow','ok','2020-01-01 23:59:59.999999+00'")
        .bind(f.cluster).bind(f.admin).bind(f.grantor).execute(&f.db).await.unwrap();
    let (_, overview) = f.request("GET", "/overview", &f.grantor_cookie, None).await;
    assert_eq!(overview["queries_24h"], 6, "{overview}");
    for key in ["ok", "blocked", "errors", "running", "unknown", "cancelled"] {
        assert_eq!(overview[format!("{key}_24h")], 1);
    }
    let (_, overview) = f.request("GET", "/overview", &f.admin_cookie, None).await;
    assert_eq!(overview["ok_24h"], 52);
    let (_, h) = f
        .request(
            "GET",
            "/history?window=24h&status=ok",
            &f.grantor_cookie,
            None,
        )
        .await;
    assert_eq!(h["items"].as_array().unwrap().len(), 1);
    assert_eq!(h["items"][0]["user_id"], json!(f.grantor));
    sqlx::query(
        "INSERT INTO audit_log(id,action,created_at)
        SELECT gen_random_uuid(),'example',now() FROM generate_series(1,51)
        UNION ALL SELECT gen_random_uuid(),'old','2020-01-01 00:00:00+00'",
    )
    .execute(&f.db)
    .await
    .unwrap();
    for list in ["audit", "history"] {
        let (_, page) = f
            .request(
                "GET",
                &format!("/{list}?from=2020-01-01&to=2020-01-01"),
                &f.admin_cookie,
                None,
            )
            .await;
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert!(page["next_cursor"].is_null());
        assert_eq!(
            f.request(
                "GET",
                &format!("/{list}?from=2021-01-01&to=2020-01-01"),
                &f.admin_cookie,
                None
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        f.request("GET", "/audit", &f.grantor_cookie, None).await.0,
        StatusCode::FORBIDDEN
    );
    let first = f.approval("old needle%", "pending").await;
    sqlx::query("UPDATE approvals SET analysis=jsonb_build_object('risk','critical') WHERE id=$1")
        .bind(first)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO approvals(id,cluster_id,requester_id,sql,reason,analysis,status)
        SELECT gen_random_uuid(),$1,$2,'new','test','{}','pending' FROM generate_series(1,51)",
    )
    .bind(f.cluster)
    .bind(f.grantor)
    .execute(&f.db)
    .await
    .unwrap();
    let (_, page) = f
        .request("GET", "/approvals?reviewable=true", &f.admin_cookie, None)
        .await;
    assert_eq!(page["counts"]["reviewable"], 52, "{}", page["error"]);
    assert_eq!(page["items"][0]["id"], json!(first));
    let (_, more) = f
        .request(
            "GET",
            &format!(
                "/approvals?reviewable=true&cursor={}",
                page["next_cursor"].as_str().unwrap()
            ),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(more["items"].as_array().unwrap().len(), 2);
    assert!(more["next_cursor"].is_null());
    assert_eq!(more["counts"]["all"], 52);
    let (_, own) = f
        .request("GET", "/approvals?reviewable=true", &f.grantor_cookie, None)
        .await;
    assert_eq!(own["counts"]["mine"], 52);
    assert_eq!(own["items"], json!([]));
    let (_, found) = f
        .request("GET", "/approvals?q=NEEDLE%25", &f.admin_cookie, None)
        .await;
    assert_eq!(found["counts"]["pending"], 1);
    assert_eq!(found["items"][0]["id"], json!(first));
    // Read access alone cannot reveal another user's requests or counts.
    sqlx::query("UPDATE grants SET level='read' WHERE user_id=$1")
        .bind(f.grantor)
        .execute(&f.db)
        .await
        .unwrap();
    sqlx::query("UPDATE approvals SET requester_id=$1 WHERE id=$2")
        .bind(f.admin)
        .bind(first)
        .execute(&f.db)
        .await
        .unwrap();
    let (_, hidden) = f
        .request("GET", "/approvals?q=needle", &f.grantor_cookie, None)
        .await;
    assert_eq!(hidden["counts"]["all"], 0);
    let (_, scoped) = f.request("GET", "/overview", &f.grantor_cookie, None).await;
    assert_eq!(scoped["pending_approvals"], 51);
    let (_, filtered) = f
        .request("GET", "/approvals?status=pending", &f.grantor_cookie, None)
        .await;
    assert_eq!(filtered["counts"]["pending"], scoped["pending_approvals"]);
    let (_, page) = f
        .request(
            "GET",
            "/history?window=24h&status=ok",
            &f.admin_cookie,
            None,
        )
        .await;
    let (_, remaining) = f
        .request(
            "GET",
            &format!(
                "/history?window=24h&status=ok&cursor={}",
                page["next_cursor"].as_str().unwrap()
            ),
            &f.admin_cookie,
            None,
        )
        .await;
    assert_eq!(remaining["items"].as_array().unwrap().len(), 2);
    assert!(remaining["next_cursor"].is_null());
    f.close().await;
}
