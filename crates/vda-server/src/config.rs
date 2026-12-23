//! Validated CLI and environment configuration.
use clap::{Parser, Subcommand};
use ipnet::IpNet;
use secrecy::SecretString;
use std::net::SocketAddr;

/// Command-line entry point.
#[derive(Debug, Parser)]
#[command(name = "visp-gate", version)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
    #[command(flatten)]
    pub config: Config,
}
/// Operational subcommands.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Start the gateway (default).
    Serve,
    /// Apply metadata migrations.
    Migrate,
    /// Create an organization administrator.
    CreateAdmin {
        #[arg(long)]
        email: String,
        #[arg(long)]
        name: String,
        #[arg(long, env = "VISP_GATE_ADMIN_PASSWORD", hide_env_values = true)]
        password: SecretString,
    },
    /// Generate a base64 master key without connecting to any database.
    GenKey,
    /// Check the audit hash chain and every audit row it seals. Reads only:
    /// it does not migrate and writes nothing. Exits with 0 when the chain
    /// is intact, 3 when something was changed, deleted, put in or cut off,
    /// and 4 when nothing is wrong but some links were sealed with another
    /// master key and could not be verified with this one.
    VerifyAudit {
        /// The position of a checkpoint saved outside the database, from an
        /// `audit_checkpoint` log line or `GET /audit/integrity`.
        #[arg(long, requires = "expect_hash", value_parser = clap::value_parser!(i64).range(1..))]
        expect_position: Option<i64>,
        /// The hash of that checkpoint. The link at that position must
        /// still have this hash.
        #[arg(long, requires = "expect_position")]
        expect_hash: Option<String>,
        /// The `key_id` of that checkpoint, when you have it. The link must
        /// still name this key: its name is not inside its hash, and
        /// relabelling links up to the head is how someone would make
        /// changed rows look as if another master key had sealed them.
        #[arg(long, requires = "expect_position")]
        expect_key_id: Option<String>,
    },
}
/// Gateway configuration. Secrets are redacted by their types.
#[derive(Debug, Clone, clap::Args)]
pub struct Config {
    #[arg(long, env = "VISP_GATE_DATABASE_URL", hide_env_values = true)]
    pub database_url: Option<SecretString>,
    #[arg(long, env = "VISP_GATE_MASTER_KEY", hide_env_values = true)]
    pub master_key: Option<SecretString>,
    #[arg(long, env = "VISP_GATE_BIND", default_value = "0.0.0.0:8080")]
    pub bind: SocketAddr,
    #[arg(long, env = "VISP_GATE_METADATA_POOL_SIZE", default_value = "20")]
    pub metadata_pool_size: u32,
    #[arg(long, env = "VISP_GATE_BOOTSTRAP_ADMIN_EMAIL")]
    pub bootstrap_admin_email: Option<String>,
    #[arg(
        long,
        env = "VISP_GATE_BOOTSTRAP_ADMIN_PASSWORD",
        hide_env_values = true
    )]
    pub bootstrap_admin_password: Option<SecretString>,
    #[arg(long, env="VISP_GATE_COOKIE_SECURE", default_value="true", action=clap::ArgAction::Set)]
    pub cookie_secure: bool,
    #[arg(long, env = "VISP_GATE_ALLOWED_CIDRS", default_value = "")]
    pub allowed_cidrs: Cidrs,
    #[arg(
        long,
        env = "VISP_GATE_TRUSTED_PROXIES",
        alias = "trusted-proxies",
        default_value = ""
    )]
    pub trusted_proxy_cidrs: Cidrs,
    /// Backward-compatible deployment variable; merged with VISP_GATE_TRUSTED_PROXIES.
    #[arg(long, env = "VISP_GATE_TRUSTED_PROXY_CIDRS", default_value = "")]
    pub legacy_trusted_proxy_cidrs: Cidrs,
    #[arg(long, env="VISP_GATE_TRUST_PROXY_HEADERS", default_value="false", action=clap::ArgAction::Set)]
    pub trust_proxy_headers: bool,
    #[arg(long, env="VISP_GATE_ALLOW_PRIVATE_TARGETS", default_value="false", action=clap::ArgAction::Set)]
    pub allow_private_targets: bool,
    #[arg(long, env="VISP_GATE_LOG_FORMAT", default_value="text", value_parser=["text","json"])]
    pub log_format: String,
    #[arg(long, env = "VISP_GATE_METRICS_TOKEN", hide_env_values = true)]
    pub metrics_token: Option<SecretString>,
    /// The address people open the console at, such as
    /// `https://gate.example.com`. Notices link to a request only when this
    /// is set; an empty value counts as not set.
    #[arg(long, env = "VISP_GATE_PUBLIC_URL")]
    pub public_url: Option<String>,
    /// Days the record of agent steps and sessions is kept. Older steps are
    /// deleted by the maintenance cycle.
    #[arg(
        long,
        env = "VISP_GATE_AGENT_STEPS_RETENTION_DAYS",
        default_value = "30"
    )]
    pub agent_steps_retention_days: u32,
    /// Memory, in bytes, that this node may use for rows it holds for
    /// `fetch_rows`, for all agents together. 0 holds nothing: an agent then
    /// gets no cursor and narrows its query instead.
    #[arg(
        long,
        env = "VISP_GATE_HELD_RESULTS_MAX_BYTES",
        default_value = "268435456"
    )]
    pub held_results_max_bytes: u64,
    /// The same bound for the rows held for one agent.
    #[arg(
        long,
        env = "VISP_GATE_HELD_RESULTS_AGENT_MAX_BYTES",
        default_value = "67108864"
    )]
    pub held_results_agent_max_bytes: u64,
}
impl Config {
    /// Validate options before starting services.
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.database_url.is_some(),
            "VISP_GATE_DATABASE_URL is required"
        );
        anyhow::ensure!(
            self.master_key.is_some(),
            "VISP_GATE_MASTER_KEY is required"
        );
        use secrecy::ExposeSecret;
        anyhow::ensure!(
            self.metrics_token
                .as_ref()
                .is_none_or(|token| !token.expose_secret().is_empty()),
            "VISP_GATE_METRICS_TOKEN must not be empty when set"
        );
        anyhow::ensure!(
            (1..=200).contains(&self.metadata_pool_size),
            "metadata pool size must be 1..=200"
        );
        anyhow::ensure!(
            self.bootstrap_admin_email.is_some() == self.bootstrap_admin_password.is_some(),
            "both bootstrap admin options must be supplied together"
        );
        anyhow::ensure!(
            (1..=3650).contains(&self.agent_steps_retention_days),
            "VISP_GATE_AGENT_STEPS_RETENTION_DAYS must be 1..=3650"
        );
        // The bound for one agent is never more than the bound for the node;
        // a larger value is cut to it when the store is made.
        anyhow::ensure!(
            self.held_results_max_bytes <= MAX_HELD_BYTES
                && self.held_results_agent_max_bytes <= MAX_HELD_BYTES,
            "VISP_GATE_HELD_RESULTS_MAX_BYTES and VISP_GATE_HELD_RESULTS_AGENT_MAX_BYTES must be at most 64 GiB"
        );
        if let Some(value) = self.public_url.as_deref().filter(|v| !v.trim().is_empty()) {
            anyhow::ensure!(
                origin(value).is_some(),
                "VISP_GATE_PUBLIC_URL must be an http(s) origin, such as https://gate.example.com"
            );
        }
        Ok(())
    }
    /// The checked public address, without a trailing slash, for links in
    /// notices. `None` when it is not set or not an origin.
    pub fn public_origin(&self) -> Option<String> {
        self.public_url.as_deref().and_then(origin)
    }
}
/// The most memory that can be set aside for rows held for `fetch_rows`.
const MAX_HELD_BYTES: u64 = 64 * 1024 * 1024 * 1024;

/// An `http` or `https` origin: a scheme, a host and an optional port, with
/// no user name, password, path, query or fragment. A link is built by
/// adding a path to it, so anything more could change where the link goes.
fn origin(value: &str) -> Option<String> {
    let value = value.trim();
    if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    let plain = matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|host| !host.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    plain.then(|| url.origin().ascii_serialization())
}

/// A comma-separated list of CIDRs; an explicitly empty environment value allows all.
#[derive(Debug, Clone, Default)]
pub struct Cidrs(pub Vec<IpNet>);
impl std::str::FromStr for Cidrs {
    type Err = String;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        if value.len() > 8192 {
            return Err("CIDR list is too large".into());
        }
        let networks = value
            .split(',')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(|part| part.parse().map_err(|_| "Invalid CIDR".to_owned()))
            .collect::<Result<Vec<IpNet>, String>>()?;
        if networks.len() > 128 {
            return Err("Too many CIDRs".into());
        }
        Ok(Self(networks))
    }
}
impl std::ops::Deref for Cidrs {
    type Target = [IpNet];
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// The tracing target under which the PostgreSQL driver logs a notice.
const NOTICE_TARGET: &str = "sqlx::postgres::notice";

/// What the server logs: `RUST_LOG` when it is set and valid, else `info`.
pub fn log_filter(from_env: Option<&str>) -> tracing_subscriber::EnvFilter {
    from_env
        .and_then(|directives| tracing_subscriber::EnvFilter::try_new(directives).ok())
        .unwrap_or_else(|| "info".into())
}

/// The server's log, as text or JSON lines, written to `writer`.
///
/// A PostgreSQL notice is never written, whatever `RUST_LOG` says: it is the
/// database's own message, and a function or a trigger can print a row's
/// value in one (`RAISE NOTICE`); the driver logs it at INFO or WARN. Its
/// target is dropped by a filter of its own, next to the `RUST_LOG` filter,
/// and an event is written only when both let it through. A directive in
/// `RUST_LOG` cannot override it, not even one on a span or a field, such as
/// `[http]=trace`, which enables every event of a request. This drops the
/// notices of the metadata database too.
///
/// Both are global filters, layers of the subscriber, not filters of the
/// writing layer. A per-layer filter records its answer in a per-thread
/// state that the next event consumes; a check with no event after it (the
/// driver asks `log::log_enabled!` after every statement, through the `log`
/// bridge that `init` installs) left that answer behind, and the next INFO
/// line was dropped. The combined level hint stays the one of `RUST_LOG`
/// (`info` by default): the notice filter has none, and a missing hint never
/// widens it, so the `log` bridge drops records below it at once.
pub fn logger<W>(
    json: bool,
    from_env: Option<&str>,
    writer: W,
) -> Box<dyn tracing::Subscriber + Send + Sync>
where
    W: for<'w> tracing_subscriber::fmt::MakeWriter<'w> + Send + Sync + 'static,
{
    use tracing_subscriber::{filter::filter_fn, layer::SubscriberExt};
    let no_notices = || filter_fn(|metadata| metadata.target() != NOTICE_TARGET);
    let registry = tracing_subscriber::registry();
    if json {
        Box::new(
            registry
                .with(tracing_subscriber::fmt::layer().json().with_writer(writer))
                .with(log_filter(from_env))
                .with(no_notices()),
        )
    } else {
        Box::new(
            registry
                .with(tracing_subscriber::fmt::layer().with_writer(writer))
                .with(log_filter(from_env))
                .with(no_notices()),
        )
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::panic, clippy::unwrap_used)]
    use super::{logger, origin, Cli, MAX_HELD_BYTES};

    /// What the server logs while `emit` runs, under `RUST_LOG=env`, built
    /// the way `main` builds its log.
    fn logged(env: Option<&str>, emit: impl Fn()) -> String {
        use std::sync::{Arc, Mutex};
        #[derive(Clone, Default)]
        struct Capture(Arc<Mutex<Vec<u8>>>);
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
        let capture = Capture::default();
        for json in [false, true] {
            tracing::subscriber::with_default(logger(json, env, capture.clone()), || {
                tracing::callsite::rebuild_interest_cache();
                emit();
            });
        }
        let text = String::from_utf8_lossy(&capture.0.lock().unwrap()).into_owned();
        text
    }

    /// The log's level hint is the one of `RUST_LOG`: the `log` bridge and
    /// tracing's own check drop what is below it before any filter runs.
    #[test]
    fn the_log_keeps_the_level_of_rust_log() {
        use tracing::level_filters::LevelFilter;
        for (env, level) in [
            (None, LevelFilter::INFO),
            (Some("info"), LevelFilter::INFO),
            (Some("warn"), LevelFilter::WARN),
            (Some("debug"), LevelFilter::DEBUG),
        ] {
            for json in [false, true] {
                let log = logger(json, env, std::io::sink);
                assert_eq!(log.max_level_hint(), Some(level), "{env:?} json={json}");
            }
        }
    }

    #[test]
    fn database_notices_are_never_logged_whatever_rust_log_says() {
        // A notice is a database's own message: a function can print a row's
        // value with RAISE NOTICE. Directives on spans and fields enable
        // events by where they happen, and every request runs in the `http`
        // span; none of them may bring a notice back.
        for env in [
            None,
            Some("info"),
            Some("trace"),
            Some("sqlx=trace,info"),
            Some("info,sqlx::postgres::notice=trace"),
            Some("info,[http]=trace"),
            Some("info,[{request_id}]=trace"),
            Some("info,sqlx::postgres::notice[{message}]=trace"),
        ] {
            let text = logged(env, || {
                let span = tracing::info_span!(
                    "http",
                    request_id = "r-1",
                    route = "/api/v1/clusters/{id}/query",
                    method = "POST"
                );
                let _entered = span.enter();
                tracing::warn!(target: "sqlx::postgres::notice", message = "notice-5550100");
                tracing::info!(target: "sqlx::postgres::notice", message = "notice-5550101");
                tracing::warn!(target: "vda_server", "kept");
            });
            assert!(!text.contains("notice-555"), "{env:?}: {text}");
            assert_eq!(text.matches("kept").count(), 2, "{env:?}: {text}");
        }
    }
    /// A check with no event after it (the driver asks whether its DEBUG
    /// statement line and its notices are enabled) and a dropped notice lose
    /// no line, and no span, after them, under any `RUST_LOG` shape.
    #[test]
    fn a_check_or_a_dropped_notice_loses_no_line_and_no_span_after_it() {
        for env in [
            None,
            Some("info"),
            Some("info,[http]=trace"),
            Some("info,[{request_id}]=trace"),
            Some("info,[http{route}]=trace"),
        ] {
            const N: usize = 4;
            let text = logged(env, || {
                for n in 0..N {
                    let _ = tracing::enabled!(target: "sqlx::query", tracing::Level::DEBUG);
                    let _ =
                        tracing::enabled!(target: "sqlx::postgres::notice", tracing::Level::INFO);
                    tracing::info!(target: "sqlx::postgres::notice", message = "notice-5550102");
                    let span = tracing::info_span!(
                        "http",
                        request_id = n,
                        route = "/api/v1/auth/me",
                        method = "GET"
                    );
                    let _ = tracing::enabled!(target: "sqlx::query", tracing::Level::DEBUG);
                    tracing::info!(parent: &span, "request completed");
                    let _ =
                        tracing::enabled!(target: "sqlx::postgres::notice", tracing::Level::WARN);
                    tracing::warn!(target: "vda_server", "kept");
                }
            });
            let completed: Vec<&str> = text
                .lines()
                .filter(|line| line.contains("request completed"))
                .collect();
            assert_eq!(completed.len(), 2 * N, "{env:?}: {text}");
            for line in completed {
                assert!(line.contains("request_id"), "{env:?}: no span: {line}");
            }
            assert_eq!(text.matches("kept").count(), 2 * N, "{env:?}: {text}");
            assert!(!text.contains("notice-555"), "{env:?}: {text}");
        }
    }
    use clap::Parser;

    #[test]
    fn the_agent_record_and_held_rows_settings_have_safe_defaults_and_bounds() {
        let parse = |args: &[&str]| {
            let base = [
                "test",
                "--database-url",
                "postgres://x",
                "--master-key",
                "x",
            ];
            Cli::try_parse_from(base.iter().chain(args).copied()).map(|cli| cli.config)
        };
        let defaults = parse(&[]).unwrap_or_else(|error| panic!("{error}"));
        assert_eq!(defaults.agent_steps_retention_days, 30);
        assert_eq!(defaults.held_results_max_bytes, 256 * 1024 * 1024);
        assert_eq!(defaults.held_results_agent_max_bytes, 64 * 1024 * 1024);
        assert!(defaults.validate().is_ok());
        // Holding nothing is one setting: the bound for the node.
        for accepted in [
            &["--held-results-max-bytes", "0"][..],
            &["--agent-steps-retention-days", "1"],
            &["--agent-steps-retention-days", "3650"],
            &["--held-results-agent-max-bytes", "0"],
        ] {
            let config = parse(accepted).unwrap_or_else(|error| panic!("{error}"));
            assert!(config.validate().is_ok(), "{accepted:?}");
        }
        let too_much = (MAX_HELD_BYTES + 1).to_string();
        for refused in [
            &["--agent-steps-retention-days", "0"][..],
            &["--agent-steps-retention-days", "3651"],
            &["--held-results-max-bytes", &too_much],
            &["--held-results-agent-max-bytes", &too_much],
        ] {
            let config = parse(refused).unwrap_or_else(|error| panic!("{error}"));
            assert!(config.validate().is_err(), "{refused:?}");
        }
    }

    #[test]
    fn the_public_address_is_an_origin_and_nothing_more() {
        for (given, expected) in [
            ("https://gate.example.com", "https://gate.example.com"),
            ("https://gate.example.com/", "https://gate.example.com"),
            (
                " https://Gate.Example.com:8443/ ",
                "https://gate.example.com:8443",
            ),
            ("https://gate.example.com:443", "https://gate.example.com"),
            ("http://localhost:3000", "http://localhost:3000"),
            ("https://[2001:db8::1]:8443", "https://[2001:db8::1]:8443"),
        ] {
            assert_eq!(origin(given).as_deref(), Some(expected), "{given}");
        }
        for refused in [
            "",
            "gate.example.com",
            "ftp://gate.example.com",
            "javascript:alert(1)",
            "https://",
            "https://user@gate.example.com",
            "https://user:pass@gate.example.com",
            "https://gate.example.com/console",
            "https://gate.example.com/?next=x",
            "https://gate.example.com/#x",
            "https://gate.example.com/\nSet-Cookie: x",
            "https://gate.exa mple.com",
            "https://gate.exa\nmple.com",
        ] {
            assert_eq!(origin(refused), None, "{refused:?}");
        }
    }
}
