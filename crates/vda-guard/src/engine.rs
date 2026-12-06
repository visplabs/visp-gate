//! Assemble parsing, structural analysis, policy, and executable SQL.
use crate::{
    classify, hints, parse, policy, rewrite, syntax, walk, AccessLevel, Analysis, Dialect, Fix,
    FixAction, GuardPolicy, Issue, Risk, Severity, StatementAnalysis, StatementKind, Suggestion,
    Verdict,
};
use sqlparser::ast::{SetExpr, Statement};

const MAX_QUERY_BYTES: usize = 1024 * 1024;

pub(crate) fn analyze(
    sql: &str,
    dialect: Dialect,
    level: AccessLevel,
    policy: &GuardPolicy,
) -> Analysis {
    if sql.len() > MAX_QUERY_BYTES {
        return denied(
            "query_too_large",
            "SQL exceeds the 1 MiB input limit. Submit a smaller query.",
        );
    }
    let parsed = match parse::parse(sql, dialect) {
        Ok(parsed) => parsed,
        Err(parse::ParseFailure::ExecutableComment) => {
            return denied(
                "executable_comment",
                "Executable MySQL/MariaDB comments are blocked. Write SQL explicitly.",
            )
        }
        Err(parse::ParseFailure::OptimizerHint) => {
            return denied(
                "optimizer_hint",
                "Optimizer hints can override execution limits and are blocked.",
            )
        }
        Err(parse::ParseFailure::FileWrite(message)) => {
            let mut analysis = denied("parse_error", &format!("SQL could not be parsed: {message}. File destinations are not supported by the gateway."));
            analysis.risk = Risk::Critical;
            analysis.issues.push(Issue::new(Severity::Block, "file_write", "SELECT INTO OUTFILE/DUMPFILE writes files on the database server and is blocked at every access level. Remove the file destination."));
            return analysis;
        }
        Err(error) => {
            return denied(
                "parse_error",
                &format!("SQL could not be parsed: {error}. Correct the syntax before executing."),
            )
        }
    };
    if parsed.statements.is_empty() {
        return denied(
            "empty_query",
            "No SQL statement was provided. Enter a query to analyze.",
        );
    }
    let mut analysis = Analysis {
        verdict: Verdict::Allow,
        risk: Risk::Low,
        statements: vec![],
        rewritten_sql: None,
        issues: vec![],
        suggestions: vec![],
        row_cap: None,
    };
    let mut locks = parsed.lock_syntax.iter().copied();
    for statement in &parsed.statements {
        let (mut detail, verdict) = statement_analysis(statement, dialect, level, policy);
        detail.sql = syntax::restore(&detail.sql, dialect, &mut locks);
        analysis.verdict = policy::worst(analysis.verdict, verdict);
        analysis.risk = analysis.risk.max(detail.risk);
        analysis.issues.extend(detail.issues.iter().cloned());
        analysis.statements.push(detail);
    }
    if parsed.statements.len() > 1 {
        let alone = analysis.verdict != Verdict::Deny;
        analysis.verdict = Verdict::Deny;
        analysis.issues.push(Issue::new(Severity::Block, "multiple_statements", "The gateway executes exactly one statement at a time. Submit each statement separately."));
        // Every statement passes on its own, so the only block is that there
        // are several. Keeping the first one resolves it.
        if alone && parsed.lock_syntax.is_empty() {
            analysis.suggestions = first_statement(&parsed.statements, dialect)
                .into_iter()
                .collect();
        }
    }
    if analysis.verdict != Verdict::Deny {
        if let Some(statement) = parsed.statements.first() {
            let select = analysis
                .statements
                .first()
                .is_some_and(|s| s.kind == StatementKind::Select);
            analysis.rewritten_sql = Some(if select && matches!(statement, Statement::Query(_)) {
                let (capped, change) = rewrite::cap(statement, policy.max_rows);
                analysis.row_cap = change;
                syntax::restore(&capped, dialect, &mut parsed.lock_syntax.iter().copied())
            } else {
                sql.trim().trim_end_matches(';').trim_end().to_owned()
            });
        }
    }
    if analysis.verdict != Verdict::Deny {
        if let [statement] = parsed.statements.as_slice() {
            analysis.suggestions =
                hints::collect(statement, dialect, policy, parsed.lock_syntax.is_empty());
        }
    }
    if dialect == Dialect::MySql {
        if let Some(sql) = &mut analysis.rewritten_sql {
            if analysis
                .statements
                .first()
                .is_some_and(|s| s.kind == StatementKind::Select)
            {
                *sql = crate::mysql::escape_rendered(sql);
            }
        }
    }
    analysis
}

/// The fix for several statements that are each acceptable: run the first.
fn first_statement(statements: &[Statement], dialect: Dialect) -> Option<Suggestion> {
    let first = statements.first()?.to_string();
    let sql = if dialect == Dialect::MySql {
        crate::mysql::escape_rendered(&first)
    } else {
        first
    };
    Some(Suggestion {
        code: "multiple_statements".into(),
        message: "Only one statement runs at a time. Keep the first statement and run the others after it.".into(),
        fix: Some(Fix {
            label: "Keep the first statement".into(),
            sql,
            action: FixAction::Replace,
        }),
    })
}

pub(crate) fn denied(code: &str, message: &str) -> Analysis {
    Analysis {
        verdict: Verdict::Deny,
        risk: Risk::Low,
        statements: vec![],
        rewritten_sql: None,
        issues: vec![Issue::new(Severity::Block, code, message)],
        suggestions: vec![],
        row_cap: None,
    }
}

fn statement_analysis(
    statement: &Statement,
    dialect: Dialect,
    level: AccessLevel,
    policy: &GuardPolicy,
) -> (StatementAnalysis, Verdict) {
    let facts = walk::collect(statement, dialect);
    let mut issues = facts.issues.clone();
    let kind = effective_kind(statement, dialect, &facts, &mut issues);
    let has_limit = original_limit(statement);
    let mut detail = StatementAnalysis {
        kind,
        sql: statement.to_string(),
        tables: facts.tables.iter().cloned().collect(),
        functions: facts.functions.iter().cloned().collect(),
        risk: risk(statement, kind, &facts, has_limit),
        issues,
        has_where: facts.has_where,
        has_limit,
    };
    if facts.cross_join {
        detail.issues.push(Issue::new(Severity::Warning, "cross_join", "This query contains a cross join and may produce a Cartesian product. Add a join condition or tightly bound both inputs."));
    }
    // MySQL commits most schema changes by itself, so they cannot run in the
    // transaction that counts, limits and rolls back a change; and the
    // gateway's MySQL sessions are read-only outside that transaction. No
    // access or policy lets one run, so none is named as the way on.
    let mysql_schema_change = dialect == Dialect::MySql && kind == StatementKind::Ddl;
    // SELECT INTO may coexist with a modifying CTE; both write and DDL gates apply.
    if kind == StatementKind::Ddl && !facts.writes.is_empty() && !mysql_schema_change {
        if level == AccessLevel::Read {
            detail.issues.push(Issue::new(
                Severity::Block,
                "insufficient_access",
                "A nested write requires Write or Admin access. Request a write grant.",
            ));
        }
        if !policy.allow_writes {
            detail.issues.push(Issue::new(
                Severity::Block,
                "writes_disabled",
                "The query contains a nested write, but writes are disabled by cluster policy.",
            ));
        }
    }
    if mysql_schema_change {
        detail.issues.push(Issue::new(
            Severity::Block,
            "mysql_schema_change",
            MYSQL_SCHEMA_CHANGE,
        ));
    }
    let verdict = policy::apply(&mut detail, level, policy, facts.locking);
    (detail, verdict)
}

/// Why a schema change is refused on MySQL, for every caller and policy.
const MYSQL_SCHEMA_CHANGE: &str = "Schema changes cannot run through the gateway on MySQL. MySQL commits most schema changes by itself, outside the transaction in which the gateway counts, limits and rolls back a change, so they could be neither limited nor undone, and a temporary table would end with the gateway's connection. Make schema changes on MySQL with your migration tool or the database's own administration.";

/// SELECT INTO a name on MySQL: taken as a schema change, which never runs there.
const SELECT_INTO_MYSQL: &str = "SELECT INTO with a table name is taken as a schema change, and schema changes cannot run through the gateway on MySQL. To read the rows, remove INTO.";
/// Why EXPLAIN ANALYZE of a write is refused. PostgreSQL runs the write and
/// reports `EXPLAIN` for it, never the rows it changed, so the affected-row
/// limit could not stop it, an approval preview could not show them and
/// history could not count them. Whether MySQL runs it depends on the
/// server; the gateway would see no count either.
const EXPLAIN_ANALYZE_WRITE_PG: &str = "EXPLAIN ANALYZE runs the statement, and this one changes data or the schema: the rows it changes cannot be counted, so the affected-row limit cannot apply. Use EXPLAIN without ANALYZE to see the plan, or run or request the change itself and read its preview.";
const EXPLAIN_ANALYZE_WRITE_MYSQL: &str = "EXPLAIN ANALYZE of a statement that changes data or the schema is not accepted: the rows it changes cannot be counted, so the affected-row limit cannot apply. On MySQL the plan of a write is not available through the gateway. Run or request the change itself.";
/// Why a write that is not the statement itself is refused: the database
/// reports the rows of the outermost statement only.
const UNCOUNTED_WRITE: &str = "This statement makes a write inside another statement (in WITH, a subquery, or the query of a CREATE, INSERT or MERGE), and the database does not count its rows, so the affected-row limit cannot apply to it. Send each change as its own INSERT, UPDATE or DELETE.";
/// The warning for a counted write after a WITH of reads.
const WRITE_AFTER_WITH: &str = "This write comes after a WITH of reads. It runs and is counted as one statement, but an approval request cannot preview or bind it: to request it, write it without WITH.";

/// The statement's own write, if it is one: an INSERT, UPDATE, DELETE or
/// MERGE as the outermost statement, or as the body of a WITH.
fn own_write(statement: &Statement, base: StatementKind) -> bool {
    match statement {
        Statement::Query(query) => matches!(
            query.body.as_ref(),
            SetExpr::Insert(_) | SetExpr::Update(_) | SetExpr::Delete(_) | SetExpr::Merge(_)
        ),
        _ => classify::is_write(base),
    }
}

fn effective_kind(
    statement: &Statement,
    dialect: Dialect,
    facts: &walk::Facts,
    issues: &mut Vec<Issue>,
) -> StatementKind {
    let base = classify::base(statement);
    if let Statement::Explain {
        statement: inner, ..
    } = statement
    {
        if classify::explain_executes(statement) {
            let kind = effective_kind(inner, dialect, facts, issues);
            if classify::is_write(kind) || kind == StatementKind::Ddl || !facts.writes.is_empty() {
                issues.push(Issue::new(
                    Severity::Block,
                    "explain_analyze_write",
                    match dialect {
                        Dialect::MySql => EXPLAIN_ANALYZE_WRITE_MYSQL,
                        _ => EXPLAIN_ANALYZE_WRITE_PG,
                    },
                ));
                return kind;
            }
            issues.push(Issue::new(Severity::Warning, "explain_analyze_executes", "EXPLAIN ANALYZE executes the query and can consume production resources. Use EXPLAIN without ANALYZE when only a plan is needed."));
            if !matches!(
                kind,
                StatementKind::Select | StatementKind::Explain | StatementKind::Show
            ) {
                return kind;
            }
        }
        return base;
    }
    // The database counts the rows of the outermost statement only. So the
    // one write a statement may make is its own; a write anywhere else (in
    // WITH under a SELECT, in a subquery, in the query of a CREATE TABLE AS,
    // a view, an INSERT, a MERGE, a COPY or a cursor) changes rows that
    // nobody counts. The walk finds writes wherever they are nested.
    let own = own_write(statement, base);
    if facts.writes.len() > usize::from(own) {
        issues.push(Issue::new(
            Severity::Block,
            "data_modifying_cte",
            UNCOUNTED_WRITE,
        ));
    }
    if let Statement::Query(query) = statement {
        if own && facts.writes.len() == 1 && query.with.is_some() {
            issues.push(Issue::new(
                Severity::Warning,
                "write_after_with",
                WRITE_AFTER_WITH,
            ));
        }
        if facts.select_into {
            issues.push(Issue::new(
                Severity::Warning,
                "select_into",
                match dialect {
                    Dialect::MySql => SELECT_INTO_MYSQL,
                    _ => "SELECT INTO creates a destination table. It is a schema change requiring Admin access and approval.",
                },
            ));
            return StatementKind::Ddl;
        }
        if let Some(kind) = facts.writes.first() {
            return *kind;
        }
    }
    base
}

fn original_limit(statement: &Statement) -> bool {
    match statement {
        Statement::Query(query) => rewrite::has_limit(query),
        Statement::Explain { statement, .. } => original_limit(statement),
        Statement::Update(update) => update.limit.is_some(),
        Statement::Delete(delete) => delete.limit.is_some(),
        _ => false,
    }
}

fn risk(statement: &Statement, kind: StatementKind, facts: &walk::Facts, has_limit: bool) -> Risk {
    if kind == StatementKind::Ddl {
        return Risk::Critical;
    }
    if classify::is_write(kind) || facts.locking {
        return Risk::High;
    }
    if !matches!(
        kind,
        StatementKind::Select | StatementKind::Explain | StatementKind::Show
    ) {
        return Risk::High;
    }
    let aggregate = match statement {
        Statement::Query(query) => walk::aggregate_read(&query.body),
        Statement::Explain { statement, .. } => match statement.as_ref() {
            Statement::Query(query) => walk::aggregate_read(&query.body),
            _ => false,
        },
        _ => false,
    };
    if kind == StatementKind::Show
        || (!facts.broad_read && !facts.cross_join && (has_limit || aggregate))
    {
        Risk::Low
    } else {
        Risk::Medium
    }
}
