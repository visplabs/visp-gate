//! HTTP handlers for analysis, execution, cancellation and query history.
use crate::{
    app::AppState,
    auth::User,
    db,
    error::{ApiError, Input},
    network::ClientIp,
};
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Extension, Json,
};
use serde_json::Value;
pub use vda_core::query::{Checked, QueryInput, QueryResult};

/// Analyze without target I/O, under the caller's current access and policy.
/// The answer is the analysis with one more field, `preflight`: the state of
/// the check, why, and the one next step for this caller.
pub async fn analyze(
    State(state): State<AppState>,
    Extension(user): Extension<User>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    Input(body): Input<QueryInput>,
) -> Result<Json<Checked>, ApiError> {
    let cluster_id = db::id(&id)?;
    Ok(Json(
        vda_core::query::check(&state.core, &user.actor(), cluster_id, &body.sql, ip.0).await?,
    ))
}
/// Execute a guarded query for the caller.
pub async fn execute(
    State(state): State<AppState>,
    Extension(user): Extension<User>,
    Extension(ip): Extension<ClientIp>,
    Path(id): Path<String>,
    Input(body): Input<QueryInput>,
) -> Result<Json<QueryResult>, ApiError> {
    let cluster_id = db::id(&id)?;
    Ok(Json(
        vda_core::query::run(&state.core, &user.actor(), cluster_id, body, ip.0, false).await?,
    ))
}
/// Cancel an active local query, with ownership checks.
pub async fn cancel(
    State(state): State<AppState>,
    Extension(user): Extension<User>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    vda_core::query::cancel(&state.core, &user.actor(), db::id(&id)?)?;
    Ok(StatusCode::NO_CONTENT)
}
/// The entries of `query_history h` a caller sees, for every list and count
/// of them; $1: the caller is an organization administrator, $2: the caller.
/// A member sees their own queries, and an approved write of someone else
/// that they ran only while they administer its cluster, as an administrator
/// of the cluster or of its project: the rule for a request that is not
/// one's own in the approvals list.
pub(crate) const HISTORY_VISIBLE: &str = "($1 OR h.user_id=$2 OR (h.executed_by=$2
         AND EXISTS(SELECT 1 FROM clusters c JOIN grants g ON g.user_id=$2 AND g.level='admin'
           AND (g.expires_at IS NULL OR g.expires_at>now())
           AND ((g.scope='cluster' AND g.scope_id=c.id) OR (g.scope='project' AND g.scope_id=c.project_id))
         WHERE c.id=h.cluster_id)))";
/// Fetch scoped history with descending keyset pagination.
pub async fn history_items(
    state: &AppState,
    user: &User,
    page: &db::Page,
) -> Result<Value, ApiError> {
    let (limit, cursor) = page.bounds()?;
    if page.status.as_ref().is_some_and(|s| {
        !matches!(
            s.as_str(),
            "running" | "unknown" | "ok" | "blocked" | "error" | "cancelled"
        )
    }) {
        return Err(ApiError::validation("Invalid history status"));
    }
    if page.window.as_deref().is_some_and(|w| w != "24h") {
        return Err(ApiError::validation("Invalid history window"));
    }
    let kinds = page.kind.as_deref().map(history_kinds).transpose()?;
    let rows: Vec<Value> = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(h)-'cluster_ref' FROM query_history h
         WHERE {HISTORY_VISIBLE}
         AND ($3::uuid IS NULL OR h.cluster_id=$3)
         AND ($4::uuid IS NULL OR h.user_id=$4)
         AND ($5::text IS NULL OR h.status=$5)
         AND ($6::timestamptz IS NULL OR (h.created_at,h.id)<($6,$7))
         AND ($9::date IS NULL OR h.created_at >= ($9::date::timestamp AT TIME ZONE 'UTC'))
         AND ($10::date IS NULL OR h.created_at < (($10::date + 1)::timestamp AT TIME ZONE 'UTC'))
         AND (NOT $11 OR h.created_at > now()-interval '24 hours')
         AND ($12::text[] IS NULL OR h.kind=ANY($12))
         ORDER BY h.created_at DESC,h.id DESC LIMIT $8"
    ))
    .bind(user.org_role == "admin")
    .bind(user.id)
    .bind(page.cluster_id)
    .bind(page.user_id)
    .bind(&page.status)
    .bind(cursor.as_ref().map(|c| c.created_at))
    .bind(cursor.as_ref().map(|c| c.id))
    .bind(limit + 1)
    .bind(page.from)
    .bind(page.to)
    .bind(page.window.is_some())
    .bind(kinds)
    .fetch_all(&state.db)
    .await?;
    db::page(rows, limit)
}
/// The `kind` filter of history: one or more of `query`, `dry_run` and
/// `approved_write`, separated by commas.
fn history_kinds(list: &str) -> Result<Vec<String>, ApiError> {
    list.split(',')
        .map(|kind| match kind {
            "query" | "dry_run" | "approved_write" => Ok(kind.to_owned()),
            _ => Err(ApiError::validation("Invalid history kind")),
        })
        .collect()
}
/// History list endpoint.
pub async fn history(
    State(state): State<AppState>,
    Extension(user): Extension<User>,
    Query(page): Query<db::Page>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(history_items(&state, &user, &page).await?))
}
