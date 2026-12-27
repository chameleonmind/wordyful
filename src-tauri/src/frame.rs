//! Carries document bytes over IPC as they are, next to the JSON that describes them. In plain
//! JSON each byte would become a number of up to three digits and a comma.
//!
//! | metadata length: u32, little-endian | metadata: JSON | document bytes |
//!
//! `src/adapters/tauri/frame.ts` is the other end. Tests on both sides pin the same example.
//! The metadata is not sent in headers because responses cannot carry any, and because a
//! header cannot hold every path.

use crate::error::{AppError, ErrorCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{borrow::Cow, fmt::Display};
use tauri::ipc::{InvokeBody, Request, Response};

const LENGTH_BYTES: usize = size_of::<u32>();

/// Reads the metadata and the document bytes that a command was sent.
pub fn decode<T: DeserializeOwned>(request: &Request<'_>) -> Result<(T, Vec<u8>), AppError> {
    let frame = match request.body() {
        InvokeBody::Raw(frame) => Cow::Borrowed(frame.as_slice()),
        // Tauri falls back to `postMessage`, which only carries JSON, if the webview blocks its
        // IPC protocol. The frame then arrives as an array of numbers.
        InvokeBody::Json(numbers) => {
            Cow::Owned(Vec::<u8>::deserialize(numbers).map_err(malformed)?)
        }
    };
    let (metadata, bytes) = split(&frame).ok_or_else(|| malformed("The frame is cut short."))?;
    let metadata = serde_json::from_slice(metadata).map_err(malformed)?;
    Ok((metadata, bytes.to_vec()))
}

/// Builds a command's response from its metadata and the document bytes.
pub fn encode(metadata: &impl Serialize, bytes: &[u8]) -> Result<Response, AppError> {
    join(metadata, bytes).map(Response::new)
}

fn join(metadata: &impl Serialize, bytes: &[u8]) -> Result<Vec<u8>, AppError> {
    let metadata = serde_json::to_vec(metadata).map_err(malformed)?;
    let length = u32::try_from(metadata.len()).map_err(malformed)?;
    Ok([&length.to_le_bytes(), metadata.as_slice(), bytes].concat())
}

fn split(frame: &[u8]) -> Option<(&[u8], &[u8])> {
    let (length, rest) = frame.split_first_chunk::<LENGTH_BYTES>()?;
    rest.split_at_checked(usize::try_from(u32::from_le_bytes(*length)).ok()?)
}

fn malformed(error: impl Display) -> AppError {
    AppError::from_code(ErrorCode::WriteFailed).detail(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        filesystem_safety::sha256,
        metadata,
        workspace::{self, WorkspaceManager},
    };
    use serde_json::{json, Value};
    use std::fs;
    use tauri::{
        ipc::{CallbackFn, InvokeResponseBody},
        test::{
            get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY,
        },
        webview::InvokeRequest,
        App, Manager, WebviewWindow, WebviewWindowBuilder,
    };

    /// Not valid UTF-8, and long enough to hold every byte.
    fn every_byte() -> Vec<u8> {
        (0..=u8::MAX).rev().collect()
    }

    /// A window with a workspace open, whose commands are called as the webview calls them.
    struct Webview {
        window: WebviewWindow<MockRuntime>,
        workspace_id: String,
        root: tempfile::TempDir,
        _app: App<MockRuntime>,
    }

    impl Webview {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let app = mock_builder()
                .manage(WorkspaceManager::default())
                .invoke_handler(tauri::generate_handler![
                    workspace::read_document,
                    workspace::create_document,
                    workspace::atomic_write,
                    metadata::get_recovery_draft,
                    metadata::upsert_recovery_draft,
                ])
                .build(mock_context(noop_assets()))
                .unwrap();
            let window = WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            let workspace_id = app
                .state::<WorkspaceManager>()
                .register("main", &fs::canonicalize(root.path()).unwrap())
                .unwrap();
            Self {
                window,
                workspace_id,
                root,
                _app: app,
            }
        }

        fn invoke(
            &self,
            command: &str,
            body: impl Into<InvokeBody>,
        ) -> Result<InvokeResponseBody, Value> {
            let url = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            get_ipc_response(
                &self.window,
                InvokeRequest {
                    cmd: command.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: url.parse().unwrap(),
                    body: body.into(),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
        }

        /// Calls a command that must answer with a frame, and splits it.
        fn frame(&self, command: &str, body: impl Into<InvokeBody>) -> (Value, Vec<u8>) {
            let InvokeResponseBody::Raw(frame) = self.invoke(command, body).unwrap() else {
                panic!("{command} must answer with raw bytes");
            };
            let (metadata, bytes) = split(&frame).unwrap();
            (serde_json::from_slice(metadata).unwrap(), bytes.to_vec())
        }

        fn save_request(&self, base: &[u8], bytes: &[u8]) -> Vec<u8> {
            let metadata = json!({
                "workspaceId": self.workspace_id,
                "path": "Növel 日本.md",
                "expectedHash": sha256(base).to_string(),
                "revision": 1,
            });
            join(&metadata, bytes).unwrap()
        }
    }

    /// `tests/tauri-frame.spec.ts` pins the same frame.
    #[test]
    fn frames_match_the_typescript_adapter() {
        let frame = join(&json!({ "path": "é.md" }), &[0xff, 0x00, 0x0a]).unwrap();

        assert_eq!(frame, b"\x10\0\0\0{\"path\":\"\xc3\xa9.md\"}\xff\x00\x0a");
        assert_eq!(
            split(&frame).unwrap(),
            ("{\"path\":\"é.md\"}".as_bytes(), &[0xff, 0x00, 0x0a][..])
        );
    }

    #[test]
    fn documents_cross_ipc_as_raw_bytes() {
        let webview = Webview::new();
        let (document, bytes) = (webview.root.path().join("Növel 日本.md"), every_byte());
        let named = json!({ "workspaceId": webview.workspace_id, "path": "Növel 日本.md" });

        let (created, empty) = webview.frame("create_document", named.clone());
        assert_eq!(created["sizeBytes"], 0);
        assert_eq!(empty, b"");

        let (saved, echoed) = webview.frame("atomic_write", webview.save_request(b"", &bytes));
        assert_eq!(fs::read(document).unwrap(), bytes);
        assert_eq!(saved["contentHash"], sha256(&bytes).to_string());
        assert_eq!(echoed, bytes);

        let (read, content) = webview.frame("read_document", named);
        assert_eq!(read, saved);
        assert_eq!(content, bytes);
        assert_eq!(read["path"], "Növel 日本.md");
        assert!(read.get("bytes").is_none(), "the bytes are not in the JSON");
    }

    #[test]
    fn recovery_drafts_cross_ipc_as_raw_bytes() {
        let webview = Webview::new();
        let named = json!({ "workspaceId": webview.workspace_id, "path": "A.md" });
        let draft = json!({
            "path": "A.md",
            "baseHash": "b".repeat(64),
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-02T00:00:00Z",
        });

        let missing = webview.frame("get_recovery_draft", named.clone());
        assert_eq!(missing, (Value::Null, vec![]));

        let request = json!({ "workspaceId": webview.workspace_id, "draft": draft });
        webview
            .invoke(
                "upsert_recovery_draft",
                join(&request, &every_byte()).unwrap(),
            )
            .unwrap();

        let kept = webview.frame("get_recovery_draft", named);
        assert_eq!(kept, (draft, every_byte()));
    }

    #[test]
    fn a_frame_sent_through_the_post_message_fallback_is_read() {
        let webview = Webview::new();
        let document = webview.root.path().join("Növel 日本.md");
        fs::write(&document, b"base").unwrap();

        let numbers = json!(webview.save_request(b"base", &every_byte()));
        webview.frame("atomic_write", numbers);

        assert_eq!(fs::read(document).unwrap(), every_byte());
    }

    #[test]
    fn malformed_frames_are_refused_without_writing() {
        let webview = Webview::new();
        let document = webview.root.path().join("Növel 日本.md");
        fs::write(&document, b"base").unwrap();
        let whole = webview.save_request(b"base", b"");
        let json_only = whole[LENGTH_BYTES..].to_vec();

        let malformed: [InvokeBody; 7] = [
            vec![].into(),
            vec![1, 0, 0].into(),
            whole[..whole.len() - 1].to_vec().into(),
            json_only.into(),
            join(&json!({ "path": "Növel 日本.md" }), b"new")
                .unwrap()
                .into(),
            json!([256, 0, 0, 0]).into(),
            json!({ "request": { "path": "Növel 日本.md", "bytes": [1] } }).into(),
        ];
        for body in malformed {
            let sent = format!("{body:?}");
            let error = webview.invoke("atomic_write", body).unwrap_err();
            assert_eq!(error["code"], "WRITE_FAILED", "{sent}");
        }
        assert_eq!(fs::read(document).unwrap(), b"base");
    }
}
