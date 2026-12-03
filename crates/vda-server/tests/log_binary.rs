#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! The real `visp-gate` binary writes one `request completed` line per
//! request, inside its `http` span, and its startup lines, at the default log
//! level, at `RUST_LOG=info` and under a span directive, and never a
//! PostgreSQL notice.
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

/// A metadata schema of its own; it is dropped with this.
struct Schema {
    url: String,
    name: String,
}
impl Drop for Schema {
    fn drop(&mut self) {
        let (url, name) = (self.url.clone(), self.name.clone());
        let _ = std::thread::spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            runtime.block_on(async {
                if let Ok(pool) = sqlx::PgPool::connect(&url).await {
                    let _ = sqlx::query(&format!("DROP SCHEMA IF EXISTS {name} CASCADE"))
                        .execute(&pool)
                        .await;
                    pool.close().await;
                }
            });
        })
        .join();
    }
}

/// A running server and the file its output goes to; the process is
/// stopped and the file removed when this is dropped.
struct Server {
    child: Child,
    log: PathBuf,
    port: u16,
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.log);
    }
}
impl Server {
    fn output(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }
}

fn request(port: u16, method: &str, path: &str, body: &str) -> Option<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .ok()?;
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nx-requested-with: vda\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    Some(response)
}

/// Start the binary under `rust_log` on a free port, with no setting
/// inherited from the environment, and wait until this process, not another
/// one, listens there. `None` when it exited first (the port was taken).
fn start(database_url: &str, key: &str, rust_log: Option<&str>) -> Option<Server> {
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let log = std::env::temp_dir().join(format!("vda_log_{}.log", uuid::Uuid::new_v4().simple()));
    let file = std::fs::File::create(&log).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_visp-gate"));
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("VISP_GATE_") {
            command.env_remove(name);
        }
    }
    command
        .env("VISP_GATE_DATABASE_URL", database_url)
        .env("VISP_GATE_MASTER_KEY", key)
        .env("VISP_GATE_BIND", format!("127.0.0.1:{port}"))
        .env("VISP_GATE_COOKIE_SECURE", "false")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(file.try_clone().unwrap()))
        .stderr(Stdio::from(file));
    match rust_log {
        Some(directives) => command.env("RUST_LOG", directives),
        None => command.env_remove("RUST_LOG"),
    };
    let mut server = Server {
        child: command.spawn().unwrap(),
        log,
        port,
    };
    let listening = format!("bind=127.0.0.1:{port}");
    let start = Instant::now();
    loop {
        if server.child.try_wait().unwrap().is_some() {
            eprintln!("the server exited before listening: {}", server.output());
            return None;
        }
        let output = server.output();
        if output
            .lines()
            .any(|line| line.contains("gateway listening") && line.contains(&listening))
        {
            return Some(server);
        }
        assert!(
            start.elapsed() < Duration::from_secs(60),
            "the server did not start: {output}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Run the binary under `rust_log`, send `n` failed logins and `n` session
/// checks, and return what it wrote once every request line is there, or
/// after ten seconds.
fn run(database_url: &str, key: &str, rust_log: Option<&str>, n: usize) -> String {
    let server = (0..5)
        .find_map(|_| start(database_url, key, rust_log))
        .expect("the server could not start on a free port");
    for i in 0..n {
        let body =
            format!(r#"{{"email":"nobody{i}@example.test","password":"not-a-real-password"}}"#);
        request(server.port, "POST", "/api/v1/auth/login", &body).unwrap();
    }
    for _ in 0..n {
        request(server.port, "GET", "/api/v1/auth/me", "").unwrap();
    }
    let start = Instant::now();
    while server.output().matches("request completed").count() < 2 * n
        && start.elapsed() < Duration::from_secs(10)
    {
        std::thread::sleep(Duration::from_millis(100));
    }
    server.output()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_binary_writes_every_request_line_in_its_span_and_no_notice() {
    let Ok(url) = std::env::var("VISP_GATE_TEST_DATABASE_URL") else {
        eprintln!("skipped: VISP_GATE_TEST_DATABASE_URL is not set");
        return;
    };
    let schema = Schema {
        url: url.clone(),
        name: format!("vda_log_{}", uuid::Uuid::new_v4().simple()),
    };
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {}", schema.name))
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    let separator = if url.contains('?') { '&' } else { '?' };
    let database_url = format!(
        "{url}{separator}options=-c%20search_path%3D{},public",
        schema.name
    );
    let key = Command::new(env!("CARGO_BIN_EXE_visp-gate"))
        .arg("gen-key")
        .output()
        .unwrap();
    let key = String::from_utf8(key.stdout).unwrap().trim().to_owned();
    const N: usize = 8;
    // The first start migrates the new schema. Every later start finds the
    // migrations table, and PostgreSQL answers its `CREATE TABLE IF NOT
    // EXISTS` with a notice, which the driver logs at INFO.
    for rust_log in [None, Some("info"), Some("info,[http]=trace")] {
        let text = tokio::task::block_in_place(|| run(&database_url, &key, rust_log, N));
        let completed: Vec<&str> = text
            .lines()
            .filter(|line| line.contains("request completed"))
            .collect();
        for path in ["/api/v1/auth/login", "/api/v1/auth/me"] {
            let lines = completed.iter().filter(|line| line.contains(path)).count();
            assert_eq!(lines, N, "{rust_log:?} {path}: {text}");
        }
        for line in &completed {
            assert!(
                line.contains("http{request_id="),
                "{rust_log:?}: a request line without its span: {line}"
            );
        }
        assert!(
            text.contains("VISP_GATE_COOKIE_SECURE"),
            "{rust_log:?}: the startup warning is missing: {text}"
        );
        assert!(
            !text.contains("sqlx::postgres::notice") && !text.contains("already exists"),
            "{rust_log:?}: a notice was logged: {text}"
        );
    }
}
