//! The error type returned by every IPC command.
//!
//! `ErrorCode` serializes to the exact strings of the TypeScript `AppErrorCode` union in
//! `src/domain/contracts.ts`. A test below fails if the two lists drift apart.

use crate::filesystem_safety::PersistenceError;
use serde::Serialize;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    Cancelled,
    InvalidPath,
    NotFound,
    AlreadyExists,
    PermissionDenied,
    UnsupportedContent,
    ExternalConflict,
    ReadFailed,
    WriteFailed,
    DatabaseFailed,
    PlatformUnavailable,
}

impl ErrorCode {
    pub const ALL: [Self; 11] = [
        Self::Cancelled,
        Self::InvalidPath,
        Self::NotFound,
        Self::AlreadyExists,
        Self::PermissionDenied,
        Self::UnsupportedContent,
        Self::ExternalConflict,
        Self::ReadFailed,
        Self::WriteFailed,
        Self::DatabaseFailed,
        Self::PlatformUnavailable,
    ];

    /// The default user-facing message for this code.
    #[must_use]
    pub fn user_message(self) -> &'static str {
        match self {
            Self::InvalidPath => "The selected path is not safe to use.",
            Self::NotFound => "The file or folder no longer exists.",
            Self::AlreadyExists => "An item with this name already exists.",
            Self::PermissionDenied => "Wordyful no longer has permission to access this item.",
            Self::ExternalConflict => "The document changed outside Wordyful.",
            Self::ReadFailed => "The file or folder could not be read.",
            Self::DatabaseFailed => "Document metadata is temporarily unavailable.",
            Self::PlatformUnavailable => "This operation is unavailable on this system.",
            Self::Cancelled | Self::UnsupportedContent | Self::WriteFailed => {
                "The operation could not be completed."
            }
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
            path: None,
        }
    }

    /// An error carrying the default message for `code`.
    #[must_use]
    pub fn from_code(code: ErrorCode) -> Self {
        Self::new(code, code.user_message())
    }

    #[must_use]
    pub fn path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    #[must_use]
    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }
}

impl From<PersistenceError> for AppError {
    fn from(error: PersistenceError) -> Self {
        Self::from_code(error.code()).detail(error.to_string())
    }
}

/// Maps an I/O error to a stable code, falling back to `fallback` for kinds without one.
pub fn io_error(error: std::io::Error, path: &str, fallback: ErrorCode) -> AppError {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => ErrorCode::NotFound,
        std::io::ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
        std::io::ErrorKind::AlreadyExists => ErrorCode::AlreadyExists,
        _ => fallback,
    };
    AppError::from_code(code)
        .path(path)
        .detail(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn error_codes_match_the_typescript_contract() {
        let contracts = include_str!("../../src/domain/contracts.ts");
        let union = contracts
            .split("export type AppErrorCode =")
            .nth(1)
            .and_then(|rest| rest.split("\n\n").next())
            .expect("contracts.ts declares AppErrorCode");
        let typescript: BTreeSet<String> = union
            .split('\'')
            .skip(1)
            .step_by(2)
            .map(str::to_owned)
            .collect();
        let rust: BTreeSet<String> = ErrorCode::ALL
            .iter()
            .map(|code| {
                serde_json::to_value(code)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect();
        assert_eq!(rust, typescript);
    }

    #[test]
    fn app_errors_serialize_in_the_ipc_shape() {
        let value =
            serde_json::to_value(AppError::from_code(ErrorCode::ExternalConflict).path("a.md"))
                .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "code": "EXTERNAL_CONFLICT",
                "message": "The document changed outside Wordyful.",
                "path": "a.md",
            })
        );
    }
}
