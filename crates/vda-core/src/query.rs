//! Guard, cost gate, concurrency, routing, cancellation, masking and query history.
use crate::{
    access::Actor,
    audit::{Event, History},
    error::ApiError,
    policy::Policy,
    records::ClusterRecord,
    Core,
};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use tracing::Instrument;
use uuid::Uuid;
use vda_guard::{AccessLevel, Analysis, Verdict};

/// SQL input; the optional client-generated query ID enables early cancellation.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueryInput {
    pub sql: String,
    pub query_id: Option<Uuid>,
    /// What this query is for, in the caller's words. Kept in history.
    #[serde(default)]
    pub task: Option<String>,
}
/// Complete guarded query result wire shape.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueryResult {
    pub query_id: Uuid,
    pub columns: Vec<crate::masking::Column>,
    pub rows: Vec<Vec<Value>>,
    pub row_count: usize,
    pub truncated: bool,
    pub affected_rows: Option<u64>,
    pub elapsed_ms: u64,
    pub executed_sql: String,
    pub routed_to: String,
    pub analysis: Analysis,
    /// Set for a dry run: what the write would do. Nothing was changed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<crate::preview::Preview>,
}
/// How the pipeline treats a statement once it passes the checks.
#[derive(Debug, Clone)]
enum Mode {
    /// Run it.
    Run,
    /// Run a write and roll it back, to preview it.
    DryRun,
    /// Run an approved write only if it still has the approved effect.
    Bound(vda_connectors::Expected),
}
fn validate_sql(sql: &str) -> Result<(), ApiError> {
    crate::sanitation::text(sql)?;
    if sql.trim().is_empty() || sql.len() > 1024 * 1024 {
        Err(ApiError::validation("SQL must contain 1..=1048576 bytes"))
    } else {
        Ok(())
    }
}
/// A task note is short plain text.
pub fn validate_task(task: &str) -> Result<(), ApiError> {
    crate::sanitation::text(task)?;
    if task.trim().is_empty() || task.chars().count() > 500 {
        return Err(ApiError::validation("Task must contain 1..=500 characters"));
    }
    // One line of visible text: it is shown to people in history and audit.
    if task.contains(['\n', '\r', '\t']) || !crate::sanitation::shows_all(task.trim()) {
        return Err(ApiError::validation(
            "Task must be one line with no invisible or direction-changing characters",
        ));
    }
    Ok(())
}
fn dialect(c: &ClusterRecord) -> vda_guard::Dialect {
    if c.engine == "mysql" {
        vda_guard::Dialect::MySql
    } else {
        vda_guard::Dialect::Postgres
    }
}
/// The policy as it applies to this actor. Analysis and execution both use it,
/// so what an actor is told always matches what then happens.
fn for_actor(mut policy: Policy, actor: &Actor, approved: bool) -> Policy {
    if approved {
        policy.require_approval_for_writes = false;
    } else if actor.agent.is_some() {
        // An agent never writes on its own word. A person approves each write.
        policy.require_approval_for_writes = true;
    }
    policy
}
/// Guard verdict plus the masking checks, for one statement text.
fn judge(sql: &str, cluster: &ClusterRecord, level: AccessLevel, policy: &Policy) -> Analysis {
    let checked = |sql: &str| {
        let mut analysis = vda_guard::analyze(sql, dialect(cluster), level, &policy.guard());
        crate::masking::harden_analysis(
            &mut analysis,
            &policy.masked_columns,
            sql,
            dialect(cluster),
        );
        analysis
    };
    let mut analysis = checked(sql);
    // A refused statement keeps a suggestion only when it is a fix that
    // resolves the block: its SQL must pass the same two checks.
    if analysis.verdict == Verdict::Deny {
        analysis.suggestions.retain(|suggestion| {
            suggestion
                .fix
                .as_ref()
                .is_some_and(|fix| checked(&fix.sql).verdict != Verdict::Deny)
        });
    }
    analysis
}
/// Analyze without target I/O, under the actor's current access and policy.
pub async fn analyze(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    sql: &str,
    ip: std::net::IpAddr,
) -> Result<Analysis, ApiError> {
    Ok(analyze_as(core, actor, cluster_id, sql, ip).await?.0)
}
/// An analysis with the pre-flight answer made from it: the state of the
/// check, why, and the one next step for the person who asked.
#[derive(Debug, Clone, Serialize)]
pub struct Checked {
    #[serde(flatten)]
    pub analysis: Analysis,
    pub preflight: crate::teach::Preflight,
}
/// Analyze for a person at the console: the analysis, and what they can do
/// next with their access level on this database.
pub async fn check(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    sql: &str,
    ip: std::net::IpAddr,
) -> Result<Checked, ApiError> {
    let (analysis, asker) = analyze_as(core, actor, cluster_id, sql, ip).await?;
    let preflight = crate::teach::preflight(&analysis, asker);
    Ok(Checked {
        analysis,
        preflight,
    })
}
/// The analysis, with who asked and the policy facts it was made under.
async fn analyze_as(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    sql: &str,
    ip: std::net::IpAddr,
) -> Result<(Analysis, crate::teach::Asker), ApiError> {
    validate_sql(sql)?;
    let (access, policy) = tokio::join!(
        crate::access::require_level_effective(&core.db, actor, cluster_id, AccessLevel::Read),
        crate::records::policy(&core.db, cluster_id)
    );
    let (c, level) = access?;
    let policy = policy?;
    if !crate::network::allowed(ip, &crate::network::parse_cidrs(&policy.allowed_cidrs)?) {
        return Err(ApiError::forbidden());
    }
    let policy = for_actor(policy, actor, false);
    let asker = crate::teach::Asker {
        level,
        max_rows: policy.max_rows,
        cost_limit: policy.max_cost.is_some(),
    };
    Ok((judge(sql, &c, level, &policy), asker))
}
struct Registration {
    core: Core,
    id: Uuid,
    token: CancellationToken,
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.token.cancel();
        self.core.active.remove(&self.id);
    }
}
/// Run the pipeline; approved executions still re-check current grants and policy.
pub async fn run(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    body: QueryInput,
    ip: std::net::IpAddr,
    approved: bool,
) -> Result<QueryResult, ApiError> {
    run_inner(
        core,
        actor,
        cluster_id,
        body,
        ip,
        Approval {
            approved,
            ..Default::default()
        },
        Mode::Run,
        None,
        &mut None,
    )
    .await
}

/// Run the pipeline, and also say which history row records the attempt.
/// The id is `None` when the attempt was refused before it was recorded.
pub async fn run_traced(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    body: QueryInput,
    ip: std::net::IpAddr,
) -> (Option<Uuid>, Result<QueryResult, ApiError>) {
    let mut recorded = None;
    let result = run_inner(
        core,
        actor,
        cluster_id,
        body,
        ip,
        Approval::default(),
        Mode::Run,
        None,
        &mut recorded,
    )
    .await;
    (recorded, result)
}

/// Preview a write: run it in a transaction that is always rolled back.
/// The actor needs the access the write itself needs; a write that the guard
/// would refuse is refused here too. MySQL writes are not previewed.
pub async fn dry_run(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    body: QueryInput,
    ip: std::net::IpAddr,
) -> Result<crate::preview::Preview, ApiError> {
    dry_run_for_approval(core, actor, cluster_id, body, ip, None).await
}

/// Link a preview to the request being created or reviewed.
pub async fn dry_run_for_approval(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    body: QueryInput,
    ip: std::net::IpAddr,
    approval_id: Option<Uuid>,
) -> Result<crate::preview::Preview, ApiError> {
    let cluster = crate::records::cluster(&core.db, cluster_id).await?;
    if cluster.engine != "postgres" {
        // Checked again with the access level in the pipeline; here only the
        // engine decides that there is nothing to run.
        crate::access::require_level_effective(&core.db, actor, cluster_id, AccessLevel::Write)
            .await?;
        return Ok(crate::preview::Preview::unsupported(
            "Writes on MySQL are not previewed, so this review cannot show which rows will change. If approved, the statement runs exactly as written, on the rows that match when it runs.",
        ));
    }
    let result = run_inner(
        core,
        actor,
        cluster_id,
        body,
        ip,
        Approval {
            id: approval_id,
            ..Default::default()
        },
        Mode::DryRun,
        None,
        &mut None,
    )
    .await?;
    result.preview.ok_or_else(ApiError::internal)
}

/// Functions defined in the database (not built in) that `select` would
/// call, as the cluster's PostgreSQL resolves them; none on MySQL. Nothing
/// in `select` runs.
pub async fn database_functions(
    core: &Core,
    cluster_id: Uuid,
    select: &str,
    target: Option<(&str, Option<&[String]>)>,
) -> Result<Vec<String>, ApiError> {
    let cluster = crate::records::cluster(&core.db, cluster_id).await?;
    if cluster.engine != "postgres" {
        return Ok(vec![]);
    }
    let policy = crate::records::policy(&core.db, cluster_id).await?;
    let pools = core.pools.get(core, &cluster, &policy).await?;
    // The check makes a temporary view of `select`. That coerces literals as
    // a prepare does, so code a database administrator attached to a type (a
    // domain's CHECK) runs, and can read rows. Its errors are not a prepare
    // of the caller's statement and are rarely of use: on a cluster whose
    // policy masks any column they are all hidden, whatever their code.
    let masked = !policy.masked_columns.is_empty();
    pools
        .primary
        .database_functions(select, target, &policy.limits(), CancellationToken::new())
        .await
        .map_err(|error| {
            let mut error = ApiError::from(error);
            if masked {
                crate::diagnostics::hide(&mut error);
            }
            error
        })
}

/// The person who runs an approved write, and the approval. History records
/// the write as the requester's, run by this person, and names the agent
/// whose request it was, if any.
#[derive(Debug, Clone)]
pub struct Executor {
    pub approval_id: Uuid,
    pub user_id: Uuid,
    pub email: String,
    /// The agent that asked for the write. Its hourly budget is not used: a
    /// person approved and ran the write.
    pub agent_id: Option<Uuid>,
}

/// Run an approved write as the requester `actor`, and with `expected` only
/// if it still has the effect that was approved: the same rows and the same
/// count. The claim's timeout is the ceiling even if the policy changes while
/// approval work starts. The attempt is linked to its request, including
/// unbound writes.
#[allow(clippy::too_many_arguments)]
pub async fn run_approved_for_request(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    body: QueryInput,
    ip: std::net::IpAddr,
    timeout_ms: u64,
    expected: Option<vda_connectors::Expected>,
    executor: Executor,
) -> Result<QueryResult, ApiError> {
    let mode = expected.map_or(Mode::Run, Mode::Bound);
    run_inner(
        core,
        actor,
        cluster_id,
        body,
        ip,
        Approval {
            approved: true,
            timeout_ms: Some(timeout_ms),
            id: Some(executor.approval_id),
        },
        mode,
        Some(executor),
        &mut None,
    )
    .await
}

#[derive(Default)]
struct Approval {
    approved: bool,
    timeout_ms: Option<u64>,
    id: Option<Uuid>,
}

#[allow(clippy::too_many_arguments)]
async fn run_inner(
    core: &Core,
    actor: &Actor,
    cluster_id: Uuid,
    body: QueryInput,
    ip: std::net::IpAddr,
    approval: Approval,
    mode: Mode,
    executor: Option<Executor>,
    recorded: &mut Option<Uuid>,
) -> Result<QueryResult, ApiError> {
    let Approval {
        approved,
        timeout_ms,
        id: approval_id,
    } = approval;
    // A dry run changes nothing, so it may preview a write that needs approval.
    let passes = approved || matches!(mode, Mode::DryRun);
    validate_sql(&body.sql)?;
    if let Some(task) = &body.task {
        validate_task(task)?;
    }
    let (access, policy) = tokio::join!(
        crate::access::require_level_effective(&core.db, actor, cluster_id, AccessLevel::Read),
        crate::records::policy(&core.db, cluster_id)
    );
    let (c, level) = access?;
    let mut policy = policy?;
    if !crate::network::allowed(ip, &crate::network::parse_cidrs(&policy.allowed_cidrs)?) {
        return Err(ApiError::forbidden());
    }
    if let Some(timeout_ms) = timeout_ms {
        policy.statement_timeout_ms = policy.statement_timeout_ms.min(timeout_ms);
        policy.lock_timeout_ms = policy.lock_timeout_ms.min(policy.statement_timeout_ms);
    }
    let policy = for_actor(policy, actor, approved);
    let analysis = judge(&body.sql, &c, level, &policy);
    let query_id = body.query_id.unwrap_or_else(Uuid::new_v4);
    let token = CancellationToken::new();
    match core.active.entry(query_id) {
        dashmap::mapref::entry::Entry::Occupied(_) => {
            return Err(ApiError::conflict("Query ID is already active"))
        }
        dashmap::mapref::entry::Entry::Vacant(v) => {
            v.insert(crate::ActiveQuery {
                user_id: actor.user_id,
                agent: actor.agent.as_ref().map(|a| (a.agent_id, a.token_id)),
                cancel: token.clone(),
            });
        }
    }
    let registration = Registration {
        core: core.clone(),
        id: query_id,
        token: token.clone(),
    };
    // The agent may have been paused or its token revoked after this request
    // was authenticated. Now that the query is registered a later stop will
    // cancel it; this check closes the gap before that.
    if let Some(scope) = &actor.agent {
        if !crate::agents::still_valid(&core.db, scope.token_id).await? {
            return Err(ApiError::unauthenticated());
        }
    }
    // A client UUID is only a cancellation handle; every attempt has a fresh audit identity.
    let history_id = Uuid::new_v4();
    let verdict = serde_json::to_value(analysis.verdict)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "deny".into());
    let blocked = analysis.verdict == Verdict::Deny
        || (analysis.verdict == Verdict::RequiresApproval && !passes);
    let history = History {
        id: history_id,
        cluster_id: c.id,
        cluster_name: c.name.clone(),
        user_id: actor.user_id,
        user_email: actor.email.clone(),
        agent_id: actor
            .agent
            .as_ref()
            .map(|a| a.agent_id)
            .or_else(|| executor.as_ref().and_then(|executor| executor.agent_id)),
        execution_kind: if matches!(mode, Mode::DryRun) {
            "preview"
        } else {
            "execution"
        },
        approval_id,
        task: match (&mode, body.task.as_deref()) {
            (Mode::DryRun, Some(task)) => Some(format!("Dry run, rolled back: {}", task.trim())),
            (Mode::DryRun, None) => Some("Dry run, rolled back".into()),
            (_, task) => task.map(|task| task.trim().to_owned()),
        },
        sql: body.sql,
        verdict: verdict.clone(),
        status: if blocked { "blocked" } else { "running" }.into(),
        row_count: None,
        elapsed_ms: blocked.then_some(0),
        error: if analysis.verdict == Verdict::Deny {
            Some("Query denied by policy".into())
        } else if blocked {
            Some("Query requires approval".into())
        } else {
            None
        },
        kind: match (&mode, &executor) {
            (Mode::DryRun, _) => "dry_run",
            (_, Some(_)) => "approved_write",
            (_, None) => "query",
        },
        executed_by: executor.map(|executor| (executor.user_id, executor.email)),
    };
    let intent = Event {
        id: Uuid::new_v4(),
        actor_id: Some(actor.user_id),
        action: "query.execute".into(),
        target_type: Some("cluster".into()),
        target_id: Some(c.id),
        ip: Some(ip),
        details: json!({"query_id":query_id,"history_id":history_id,"status":history.status,"agent_id":history.agent_id,"execution_kind":history.execution_kind,"approval_id":approval_id}),
        created_at: chrono::Utc::now(),
    };
    let unavailable = |error: sqlx::Error| {
        tracing::error!(%error, "query intent persistence failed; refusing target I/O");
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "internal",
            "Audit unavailable",
        )
    };
    let mut tx = core.db.begin().await.map_err(unavailable)?;
    if let Some(scope) = &actor.agent {
        // The budget is taken and the attempt recorded in one transaction.
        crate::agents::reserve_budget(&mut tx, scope.agent_id).await?;
    }
    crate::audit::record_query(&mut tx, &history, &intent)
        .await
        .map_err(unavailable)?;
    tx.commit().await.map_err(unavailable)?;
    *recorded = Some(history_id);
    let agent = actor.agent.is_some();
    let cancel_on_drop = token.clone().drop_guard();
    let core = core.clone();
    let tracker = core.tasks.clone();
    let task = tracker.spawn(
        async move {
            let _registration = registration;
            let start = Instant::now();
            // EXPLAIN and execution share an absolute lifetime. Keep that lifetime
            // below the crash-recovery threshold, with bounded pool/DNS overhead.
            let deadline =
                Duration::from_millis(policy.statement_timeout_ms) + Duration::from_secs(30);
            let commit = vda_connectors::CommitState::default();
            let mut result = tokio::time::timeout(
                deadline,
                pipeline(
                    &core,
                    &c,
                    &policy,
                    analysis.clone(),
                    query_id,
                    token,
                    (passes, agent),
                    &commit,
                    mode,
                ),
            )
            .await
            .unwrap_or_else(|_| {
                Err(commit
                    .interrupted(vda_connectors::ConnectorError::Timeout)
                    .into())
            });
            // A database message can quote a stored value. When the query
            // touches masked data, only a name or syntax error raised while
            // the statement was prepared, which by itself reads no table row, is
            // shown.
            if crate::masking::touches_masked(&analysis, &policy.masked_columns) {
                if let Err(error) = &mut result {
                    crate::diagnostics::guard(error, dialect(&c));
                }
            }
            let status = match &result {
                Ok(_) => "ok",
                Err(e)
                    if matches!(
                        e.code,
                        "query_denied"
                            | "approval_required"
                            | "cost_exceeded"
                            | "approved_above_limit"
                    ) =>
                {
                    "blocked"
                }
                Err(e) if e.code == "outcome_unknown" => "unknown",
                Err(e) if e.kind == crate::error::ErrorKind::Cancelled => "cancelled",
                Err(_) => "error",
            };
            metrics::histogram!(
                "vda_query_duration_seconds",
                "cluster" => c.id.to_string(),
                "verdict" => verdict.clone()
            )
            .record(start.elapsed().as_secs_f64());
            if status == "blocked" {
                metrics::counter!(
                    "vda_blocked_queries_total",
                    "cluster" => c.id.to_string()
                )
                .increment(1);
            }
            // Target I/O is over. Only retry metadata, keyed by the immutable
            // attempt ID (the caller's query_id can be reused).
            if !blocked {
                let completion = Completion {
                    id: history_id,
                    status,
                    rows: result.as_ref().ok().map(recorded_rows),
                    elapsed: start.elapsed().as_millis() as i64,
                    error: result.as_ref().err().map(|e| e.message.clone()),
                };
                if !completion.save(&core.db).await {
                    let queued = completion.queue(&core.db).await;
                    let db = core.db.clone();
                    core.tasks.spawn(async move {
                        for delay in [0, 50, 250, 1000] {
                            tokio::time::sleep(Duration::from_millis(delay)).await;
                            if queued {
                                if reconcile(&db, Some(history_id)).await.is_ok() {
                                    return;
                                }
                            } else if completion.save(&db).await || completion.queue(&db).await {
                                return;
                            }
                        }
                        if !queued {
                            tracing::error!(%history_id, "history completion could not be saved or queued");
                        }
                    });
                }
            }
            result
        }
        .instrument(tracing::Span::current()),
    );
    let result = task.await.map_err(|_| ApiError::internal())?;
    drop(cancel_on_drop);
    result
}

/// The rows history counts: those a read returned, those a write changed (or,
/// in a dry run, would change).
fn recorded_rows(result: &QueryResult) -> i64 {
    match result.affected_rows {
        Some(affected) => i64::try_from(affected).unwrap_or(i64::MAX),
        None => i64::try_from(result.row_count).unwrap_or(i64::MAX),
    }
}

struct Completion {
    id: Uuid,
    status: &'static str,
    rows: Option<i64>,
    elapsed: i64,
    error: Option<String>,
}

impl Completion {
    async fn queue(&self, db: &sqlx::PgPool) -> bool {
        let insert = sqlx::query(
            "INSERT INTO pending_history_completions(history_id,status,row_count,elapsed_ms,error)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (history_id) DO NOTHING",
        )
        .bind(self.id)
        .bind(self.status)
        .bind(self.rows)
        .bind(self.elapsed)
        .bind(&self.error)
        .execute(db);
        matches!(
            tokio::time::timeout(Duration::from_secs(2), insert).await,
            Ok(Ok(_))
        )
    }

    async fn save(&self, db: &sqlx::PgPool) -> bool {
        let update = sqlx::query(
            "UPDATE query_history SET status=$2,row_count=$3,elapsed_ms=$4,error=$5
             WHERE id=$1 AND status IN ('running','unknown',$2)",
        )
        .bind(self.id)
        .bind(self.status)
        .bind(self.rows)
        .bind(self.elapsed)
        .bind(&self.error)
        .execute(db);
        if matches!(tokio::time::timeout(Duration::from_secs(2), update).await, Ok(Ok(done)) if done.rows_affected() == 1)
        {
            return true;
        }
        tracing::warn!(history_id=%self.id, status=self.status, "history finalization unconfirmed");
        false
    }
}

/// Retry a bounded batch on maintenance, including attempts left by a
/// previous process. Reconciliation never takes a target connection.
pub async fn reconcile_history(db: &sqlx::PgPool) {
    if reconcile(db, None).await.is_err() {
        tracing::warn!("history reconciliation deferred");
    }
}

async fn reconcile(db: &sqlx::PgPool, id: Option<Uuid>) -> Result<(), ()> {
    // Remove the pending record only in the same statement that applied it.
    // A prior UPDATE may have succeeded and lost its acknowledgement.
    let repair = sqlx::query(
        "WITH pending AS (
            SELECT * FROM pending_history_completions
            WHERE $1::uuid IS NULL OR history_id=$1
            ORDER BY history_id LIMIT 100 FOR UPDATE SKIP LOCKED
         ), repaired AS (
            UPDATE query_history h SET status=p.status,row_count=p.row_count,
                elapsed_ms=p.elapsed_ms,error=p.error
            FROM pending p WHERE h.id=p.history_id AND h.status IN ('running','unknown',p.status)
            RETURNING h.id
         )
         DELETE FROM pending_history_completions p USING repaired r WHERE p.history_id=r.id",
    )
    .bind(id)
    .execute(db);
    tokio::time::timeout(Duration::from_secs(2), repair)
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn pipeline(
    core: &Core,
    c: &ClusterRecord,
    policy: &Policy,
    analysis: Analysis,
    query_id: Uuid,
    token: CancellationToken,
    (approved, agent): (bool, bool),
    commit: &vda_connectors::CommitState,
    mode: Mode,
) -> Result<QueryResult, ApiError> {
    match analysis.verdict {
        Verdict::Deny => {
            return Err(ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "query_denied",
                "Query denied by policy",
            )
            .details(&analysis))
        }
        Verdict::RequiresApproval if !approved => {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "approval_required",
                "Query requires approval",
            )
            .details(&analysis))
        }
        _ => {}
    }
    let sql = analysis
        .rewritten_sql
        .clone()
        .ok_or_else(ApiError::internal)?;
    let pools = core.pools.get(core, c, policy).await?;
    if !matches!(mode, Mode::Run) {
        return write_with_effect(c, policy, analysis, query_id, token, &pools, mode, commit).await;
    }
    // An agent's query runs as the cluster's agent login when one is set, and
    // only while the database itself is verified to allow no more than the
    // policy. The guard above is then the first check and the database the last.
    let (primary, standby) = if agent && crate::judge::require(core, c, policy).await? {
        let agent = pools.agent.as_ref().ok_or_else(ApiError::internal)?;
        (&agent.primary, agent.replica.as_ref())
    } else {
        (&pools.primary, pools.replica.as_ref())
    };
    let limits = policy.limits();
    let read = analysis.is_read_only();
    let replica = if read && policy.route_reads_to_replica && standby.is_some() {
        core.replica_health.try_get_with(c.id, async {
            sqlx::query_scalar::<_,bool>(
                "SELECT COALESCE((SELECT status IN ('healthy','degraded') AND checked_at>now()-interval '2 minutes'
         FROM health_checks WHERE cluster_id=$1 AND endpoint='replica' ORDER BY checked_at DESC,id DESC LIMIT
         1),false)",
            )
.bind(c.id)
.fetch_one(&core.db).await.map_err(ApiError::from)
        }).await.map_err(|e| (*e).clone())?
    } else {
        false
    };
    let pool = if replica {
        standby.unwrap_or(primary)
    } else {
        primary
    };
    // EXPLAIN also consumes production resources and must share the concurrency cap.
    let permit = tokio::select! {
        _=token.cancelled()=>return Err(vda_connectors::ConnectorError::Cancelled.into()),
        value = tokio::time::timeout(Duration::from_secs(2), pools.semaphore.clone().acquire_owned()) => {
            value.map_err(|_| ApiError::new(StatusCode::TOO_MANY_REQUESTS, "busy", "Cluster is busy"))?
                .map_err(|_| ApiError::internal())?
        }
    };
    if read {
        if let Some(max_cost) = policy.max_cost {
            let cost = tokio::select! {
                _ = token.cancelled() => return Err(vda_connectors::ConnectorError::Cancelled.into()),
                value = pool.explain_cost(&sql, &limits) => value?,
            };
            let cost = cost.filter(|v| v.is_finite()).ok_or_else(|| {
                ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "upstream",
                    "Query cost could not be determined",
                )
                .details(json!({"reason": "cost_unknown"}))
            })?;
            if cost > max_cost {
                return Err(ApiError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "cost_exceeded",
                    "Estimated query cost exceeds policy",
                )
                .details(json!({"cost":cost,"max_cost":max_cost})));
            }
        }
    }
    let mut result = if read {
        pool.execute_read(&sql, &limits, token).await?
    } else {
        pool.execute_write_tracked(&sql, &limits, policy.max_affected_rows, token, commit)
            .await?
    };
    drop(permit);
    let tables = analysis
        .statements
        .iter()
        .flat_map(|s| s.tables.iter().cloned())
        .collect::<Vec<_>>();
    let columns = crate::masking::apply(&mut result, &policy.masked_columns, &tables);
    Ok(QueryResult {
        query_id,
        columns,
        rows: result.rows,
        row_count: result.row_count,
        truncated: result.truncated,
        affected_rows: result.affected_rows,
        elapsed_ms: result.elapsed_ms,
        executed_sql: sql,
        routed_to: if replica { "replica" } else { "primary" }.into(),
        analysis,
        preview: None,
    })
}

/// A dry run or a bound write. Both change data in a transaction on the
/// cluster's own login on the primary: the agent login is read-only, and a
/// replica cannot write.
#[allow(clippy::too_many_arguments)]
async fn write_with_effect(
    c: &ClusterRecord,
    policy: &Policy,
    analysis: Analysis,
    query_id: Uuid,
    token: CancellationToken,
    pools: &crate::pools::ClusterPools,
    mode: Mode,
    commit: &vda_connectors::CommitState,
) -> Result<QueryResult, ApiError> {
    if analysis.is_read_only() {
        return Err(ApiError::validation(
            "Only a statement that changes data can be previewed",
        ));
    }
    let sql = analysis
        .rewritten_sql
        .clone()
        .ok_or_else(ApiError::internal)?;
    let plan = vda_guard::write_plan(&sql, dialect(c));
    let limits = policy.limits();
    let permit = tokio::select! {
        _=token.cancelled()=>return Err(vda_connectors::ConnectorError::Cancelled.into()),
        value = tokio::time::timeout(Duration::from_secs(2), pools.semaphore.clone().acquire_owned()) => {
            value.map_err(|_| ApiError::new(StatusCode::TOO_MANY_REQUESTS, "busy", "Cluster is busy"))?
                .map_err(|_| ApiError::internal())?
        }
    };
    let tables = analysis
        .statements
        .iter()
        .flat_map(|s| s.tables.iter().cloned())
        .collect::<Vec<_>>();
    let (mut result, preview) = match mode {
        Mode::DryRun => {
            let write = plan
                .as_ref()
                .and_then(|plan| plan.returning_all.as_deref())
                .unwrap_or(&sql);
            let run = pools
                .primary
                .dry_run_write(
                    write_sql(write, plan.as_ref()),
                    &limits,
                    policy.max_affected_rows,
                    token,
                )
                .await?;
            let affected = run.written.affected_rows;
            let elapsed = run.written.elapsed_ms;
            let preview =
                crate::preview::build(run, plan.as_ref(), &policy.masked_columns, &tables);
            let empty = vda_connectors::QueryResult {
                columns: vec![],
                rows: vec![],
                row_count: 0,
                truncated: false,
                affected_rows: affected,
                elapsed_ms: elapsed,
            };
            (empty, Some(preview))
        }
        Mode::Bound(expected) => {
            let result = pools
                .primary
                .execute_bound_write_tracked(
                    write_sql(&sql, plan.as_ref()),
                    &expected,
                    &limits,
                    policy.max_affected_rows,
                    token,
                    commit,
                )
                .await?;
            (result, None)
        }
        Mode::Run => return Err(ApiError::internal()),
    };
    drop(permit);
    let columns = crate::masking::apply(&mut result, &policy.masked_columns, &tables);
    Ok(QueryResult {
        query_id,
        columns,
        rows: result.rows,
        row_count: result.row_count,
        truncated: result.truncated,
        affected_rows: result.affected_rows,
        elapsed_ms: result.elapsed_ms,
        executed_sql: sql,
        routed_to: "primary".into(),
        analysis,
        preview,
    })
}
fn write_sql<'a>(
    write: &'a str,
    plan: Option<&'a vda_guard::WritePlan>,
) -> vda_connectors::WriteSql<'a> {
    vda_connectors::WriteSql {
        write,
        target_rows: plan.and_then(|plan| plan.target_rows.as_deref()),
        target_keys: plan.and_then(|plan| plan.target_keys.as_deref()),
        bound_write: plan.and_then(|plan| plan.bound_write.as_deref()),
        table: plan.map(|plan| plan.target.as_str()),
    }
}
/// Cancel an active local query, when [`Actor::may_cancel`] allows it.
pub fn cancel(core: &Core, actor: &Actor, query_id: Uuid) -> Result<(), ApiError> {
    let Some(query) = core.active.get(&query_id) else {
        return Err(ApiError::not_found());
    };
    if !actor.may_cancel(query.value()) {
        return Err(ApiError::forbidden());
    }
    query.cancel.cancel();
    Ok(())
}
