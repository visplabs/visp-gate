//! Which database error messages a caller may read when the query touches
//! masked data.
//!
//! A database's message can quote a stored value. Some do it openly: a failed
//! cast quotes the value (`invalid input syntax for type integer: "…"`).
//! Others do it as a name: a value cast to `regclass`, `regproc` or
//! `regoper` comes back as the "name" in an error whose code is a name or
//! syntax error (`operator does not exist: #5550100`). No reading of the
//! message can tell such a value from a name the caller wrote, so the rule is
//! decided by when the database refused the statement, not by what it said:
//!
//! - The connector prepares every statement before it runs it, as its own
//!   step: PostgreSQL parses it, resolves its names and types and rewrites
//!   views (Parse and Describe); MySQL parses it and resolves its names
//!   (COM_STMT_PREPARE). Neither plans it or, by itself, reads a table row;
//!   PostgreSQL may read the type catalog to describe the result. A message
//!   from this step is built from the statement's own text and catalog
//!   names and types. One exception on PostgreSQL: code that a database
//!   administrator attached to a type (a domain's CHECK, a base type's input
//!   function) runs when the statement coerces a literal to that type, for
//!   example `'{1}'::a_domain[]`, and that is while preparing. If such code
//!   reads rows, its error is shown under this rule; it is the residual of
//!   functions defined in the database (THREAT-MODEL I2).
//! - Everything after it (binding, planning, running, fetching) can read
//!   rows, so its messages can quote a value.
//!
//! A message is shown only when the database raised it while preparing *and*
//! its code is a name or syntax error on the lists below. Everything else
//! gets [`HIDDEN`]: errors raised while running, whatever their code; errors
//! without a code; codes not listed. The connector keeps only the primary
//! message: the detail (which holds a unique violation's key), the hint
//! ("Perhaps you meant …") and the position never reach a caller.
use crate::error::{ApiError, DatabaseCode, ErrorKind};
use vda_guard::Dialect;

/// What a caller reads instead of a database message that could hold values
/// of masked columns.
pub const HIDDEN: &str = "Query failed. The database's message is hidden because it could \
contain values from masked columns. Errors about names and syntax are shown, so this one is \
most likely about values: check type conversions, comparisons and constraints.";

/// PostgreSQL SQLSTATEs that may be shown when raised while preparing. Each
/// one names identifiers, types and the statement's own tokens.
#[rustfmt::skip]
const POSTGRES: &[&str] = &[
    "42601", // syntax_error: `syntax error at or near "X"`, `each UNION query must have …`
    "42P01", // undefined_table: `relation "X" does not exist`, `missing FROM-clause entry …`
    "42703", // undefined_column: `column "X" does not exist`, `column "X" of relation "T" …`
    "42883", // undefined_function: `function f(integer) does not exist`, `operator does not exist: integer = text`
    "42725", // ambiguous_function: `function f(unknown) is not unique`
    "42702", // ambiguous_column: `column reference "X" is ambiguous`
    "42803", // grouping_error: `column "o.x" must appear in the GROUP BY clause …`
    "42P20", // windowing_error: `window functions are not allowed in WHERE`
    "42P10", // invalid_column_reference: `for SELECT DISTINCT, ORDER BY expressions must appear …`
    "42804", // datatype_mismatch: `argument of WHERE must be type boolean, not type integer`
    "42846", // cannot_coerce: `cannot cast type integer to date`
    "42704", // undefined_object: `type "X" does not exist`
    "42P18", // indeterminate_datatype: `could not determine data type of parameter $1`
    "42712", // duplicate_alias: `table name "o" specified more than once`
    "42701", // duplicate_column: `column "X" specified more than once`
    "42501", // insufficient_privilege, while preparing: `permission denied for schema X`
    "42809", // wrong_object_type: `op ANY/ALL (array) requires array on right side`, `"X" is not a table`
    "428C9", // generated_always: `column "X" can only be updated to DEFAULT`
    "3F000", // invalid_schema_name: `schema "X" does not exist`
];

/// MySQL error numbers that may be shown when raised while preparing.
/// `ONLY_FULL_GROUP_BY` is off in the connector's `sql_mode`, so its errors
/// (1055, 1140) never occur.
#[rustfmt::skip]
const MYSQL: &[&str] = &[
    "1064", // ER_PARSE_ERROR: `… to use near 'X' at line 1`, X a piece of the statement
    "1054", // ER_BAD_FIELD_ERROR: `Unknown column 'X' in 'where clause'`
    "1146", // ER_NO_SUCH_TABLE: `Table 'db.X' doesn't exist`
    "1049", // ER_BAD_DB_ERROR: `Unknown database 'X'`
    "1052", // ER_NON_UNIQ_ERROR: `Column 'X' in field list is ambiguous`
    "1066", // ER_NONUNIQ_TABLE: `Not unique table/alias: 'X'`
    "1109", // ER_UNKNOWN_TABLE: `Unknown table 'X' in MULTI DELETE`
    "1305", // ER_SP_DOES_NOT_EXIST: `FUNCTION db.f does not exist`
    "1582", // ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT: `Incorrect parameter count in the call to native function 'X'`
    "1111", // ER_INVALID_GROUP_FUNC_USE: `Invalid use of group function`
    "1222", // ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT: `The used SELECT statements have a different number of columns`
    "1248", // ER_DERIVED_MUST_HAVE_ALIAS: `Every derived table must have its own alias`
    "1241", // ER_OPERAND_COLUMNS: `Operand should contain 1 column(s)`
    "3579", // ER_WINDOW_NO_SUCH_WINDOW: `Window name 'w' is not defined.`
    "1176", // ER_KEY_DOES_NOT_EXITS: `Key 'X' doesn't exist in table 'T'` (an index hint)
    "1735", // ER_UNKNOWN_PARTITION: `Unknown partition 'X' in table 'T'`
    "1273", // ER_UNKNOWN_COLLATION: `Unknown collation: 'X'`
];

/// Replace the message of a database error that may not be shown, on a
/// query that touches masked data. Errors that did not come from the
/// database are left alone.
pub fn guard(error: &mut ApiError, dialect: Dialect) {
    if !shown(dialect, error.database_code) {
        hide(error);
    }
}

/// Replace the message of a database error whatever its code and phase: for
/// a statement the gateway runs on its own account (the function check of a
/// preview) on a cluster whose policy masks any column. Errors that did not
/// come from the database are left alone. The details go with the message;
/// what is left is `details.reason`, `hidden`.
pub fn hide(error: &mut ApiError) {
    if error.kind == ErrorKind::Database {
        error.message = HIDDEN.into();
        error.details = serde_json::json!({ "reason": "hidden" });
    }
}

/// Whether a database error may be shown in full on a query that touches
/// masked data: raised while preparing, with a code on the list of its
/// dialect.
pub fn shown(dialect: Dialect, code: Option<DatabaseCode>) -> bool {
    let allowed = match dialect {
        Dialect::Postgres => POSTGRES,
        Dialect::MySql => MYSQL,
    };
    code.is_some_and(|code| code.while_preparing() && allowed.contains(&code.text().as_str()))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    const PG: Dialect = Dialect::Postgres;
    const MY: Dialect = Dialect::MySql;

    fn code(code: &str, while_preparing: bool) -> Option<DatabaseCode> {
        DatabaseCode::new(code, while_preparing)
    }

    #[test]
    fn a_name_or_syntax_error_is_shown_only_when_raised_while_preparing() {
        for listed in POSTGRES {
            assert!(shown(PG, code(listed, true)), "{listed}");
            // The same code raised while running can name a value: the
            // review's `operator does not exist: #5550100` (42883),
            // `improper qualified name …: a.l.i.c.e…` (42601), `relation "5"
            // does not exist` (42P01), `schema "alice@secret" …` (3F000).
            assert!(!shown(PG, code(listed, false)), "{listed}");
        }
        for listed in MYSQL {
            assert!(shown(MY, code(listed, true)), "{listed}");
            assert!(!shown(MY, code(listed, false)), "{listed}");
        }
    }

    #[test]
    fn other_codes_and_errors_without_a_code_stay_hidden() {
        // A literal that is not a number is refused while preparing, with a
        // data exception; a duplicate key and a division by zero while running.
        for (unlisted, while_preparing) in [
            ("22P02", true),
            ("23505", false),
            ("22012", false),
            ("42602", true),
            ("42P02", true),
        ] {
            assert!(!shown(PG, code(unlisted, while_preparing)), "{unlisted}");
        }
        for unlisted in [
            "1062", "1366", "3141", "1242", "1295", "1093", "1055", "1140", "1630",
        ] {
            assert!(!shown(MY, code(unlisted, true)), "{unlisted}");
        }
        assert!(!shown(PG, None));
        // A code of the other dialect means nothing.
        assert!(!shown(MY, code("42703", true)));
        assert!(!shown(PG, code("1054", true)));
    }

    #[test]
    fn codes_keep_their_text_and_their_phase() {
        for text in ["42P01", "1054", "3F000", "1", "ZZZZZ", "00000", "0"] {
            for while_preparing in [true, false] {
                let packed = DatabaseCode::new(text, while_preparing).unwrap();
                assert_eq!(packed.text(), text);
                assert_eq!(packed.while_preparing(), while_preparing);
            }
        }
        for text in ["", "123456", "42 01", "4270é", "42p01"] {
            assert_eq!(DatabaseCode::new(text, true), None, "{text}");
        }
    }

    #[test]
    fn only_database_errors_are_replaced_and_the_details_go_with_the_message() {
        let mut error = ApiError::new(http::StatusCode::BAD_GATEWAY, "upstream", "Query timed out");
        guard(&mut error, PG);
        assert_eq!(error.message, "Query timed out");
        let database = |message: &str, text: &str, while_preparing: bool| {
            let mut error = ApiError::new(http::StatusCode::BAD_GATEWAY, "upstream", message)
                .details(serde_json::json!({"x": 1}));
            error.kind = ErrorKind::Database;
            error.database_code = DatabaseCode::new(text, while_preparing);
            error
        };
        let mut error = database("operator does not exist: #5550100", "42883", false);
        guard(&mut error, PG);
        assert_eq!(
            (error.message.as_str(), &error.details),
            (HIDDEN, &serde_json::json!({"reason": "hidden"}))
        );
        assert_eq!(error.code, "upstream");
        let mut error = database(r#"column "x" does not exist"#, "42703", true);
        guard(&mut error, PG);
        assert_eq!(error.message, r#"column "x" does not exist"#);
    }
}
