//! A language server's connection over its standard input and output (the LSP base protocol),
//! for every adapter that drives a
//! language server. Each message is framed by its Content-Length header; a request waits for the
//! response of its id, a notification waits for nothing, and a request from the server, such as one
//! for its work-done progress, is answered with nothing. The diagnostics the server publishes are
//! kept by document, the latest standing, and so is each error it shows the user.
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{ChildStdin, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use crate::environment::ProcessEnv;
use crate::running::{RunningTool, mark_short, start};
use crate::spawn::{command_in, spawn_failure};

/// LSP's error code for a request the server dropped as the document changed under it.
const CONTENT_MODIFIED: i64 = -32801;
/// LSP's error code for a request the server cancelled, as when it is busy.
const SERVER_CANCELLED: i64 = -32802;
/// The type of a `window/showMessage` that shows an error.
const MESSAGE_ERROR: u64 = 1;
/// How many times [`LanguageServer::request_all`] sends one request again that the server dropped.
pub const MAX_RESENDS: usize = 3;

/// A running language server and what it has told so far.
pub struct LanguageServer {
    /// How messages name the server, as "clangd".
    name: String,
    child: RunningTool,
    stdin: Option<ChildStdin>,
    incoming: Receiver<Value>,
    next: u64,
    /// The latest diagnostics of each document, by its path: the server may percent-encode a URI's
    /// characters otherwise than the client did.
    diagnostics: HashMap<String, Vec<Value>>,
    /// Each error the server asked to show the user, by its text.
    shown_errors: Vec<String>,
    /// Why the server can answer no more: it stopped, or it never started.
    failed: Option<String>,
    /// What a `workspace/configuration` request is answered with, for each item it asks; None
    /// answers it with nothing, as any other request.
    settings: Option<Value>,
}

/// The name Node gives a signal that stopped a process.
#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        1 => "SIGHUP".to_string(),
        2 => "SIGINT".to_string(),
        3 => "SIGQUIT".to_string(),
        4 => "SIGILL".to_string(),
        5 => "SIGTRAP".to_string(),
        6 => "SIGABRT".to_string(),
        8 => "SIGFPE".to_string(),
        9 => "SIGKILL".to_string(),
        11 => "SIGSEGV".to_string(),
        13 => "SIGPIPE".to_string(),
        14 => "SIGALRM".to_string(),
        15 => "SIGTERM".to_string(),
        other => other.to_string(),
    }
}

/// How a process ended, as Node's `exit` event gives it: its signal's name, else its code.
fn ended(status: std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return signal_name(signal);
        }
    }
    status
        .code()
        .map(|code| code.to_string())
        .unwrap_or_else(|| "null".to_string())
}

/// One message read off the server's output, or None at its end. What else is printed there between
/// two messages is skipped: whole lines, of any bytes, and text a header's line starts with.
fn read_message(reader: &mut impl BufRead) -> Option<Value> {
    loop {
        let mut length: Option<usize> = None;
        loop {
            let mut line = Vec::new();
            if reader.read_until(b'\n', &mut line).ok()? == 0 {
                return None;
            }
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                break;
            }
            if let Some((key, value)) = line.rsplit_once(':')
                && key.trim().to_ascii_lowercase().ends_with("content-length")
            {
                length = value.trim().parse().ok();
            }
        }
        let Some(length) = length else { continue };
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body).ok()?;
        if let Ok(message) = serde_json::from_slice(&body) {
            return Some(message);
        }
    }
}

impl LanguageServer {
    /// Starts the server `program` with `args` in the folder `cwd`, with the variables `more` over
    /// the environment `env`; its standard error is dropped.
    /// A program that does not start is an error in the words of the TypeScript half's runtime.
    pub fn start(
        name: &str,
        program: &str,
        args: &[String],
        cwd: &Path,
        env: &ProcessEnv,
        more: &[(&str, &str)],
    ) -> Result<Self, String> {
        let mut command = command_in(env, program, cwd);
        command
            .args(args)
            .envs(more.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = start(&mut command).map_err(|error| spawn_failure(program, &error))?;
        let stdout = child.stdout.take().expect("stdout is piped");
        let stdin = child.stdin.take();
        let (sender, incoming) = channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            while let Some(message) = read_message(&mut reader) {
                if sender.send(message).is_err() {
                    return;
                }
            }
        });
        Ok(LanguageServer {
            name: name.to_string(),
            child,
            stdin,
            incoming,
            next: 0,
            diagnostics: HashMap::new(),
            shown_errors: Vec::new(),
            failed: None,
            settings: None,
        })
    }

    /// Why the server can answer no more, once it cannot.
    pub fn stopped_why(&self) -> Option<&str> {
        self.failed.as_deref()
    }

    /// The errors the server asked to show the user so far (`window/showMessage`).
    pub fn shown_errors(&self) -> &[String] {
        &self.shown_errors
    }

    /// Marks the server stopped, with how it ended, and returns why.
    fn stopped(&mut self) -> String {
        if let Some(why) = &self.failed {
            return why.clone();
        }
        self.stdin = None;
        let how = match self.child.wait() {
            Ok(status) => ended(status),
            Err(error) => error.to_string(),
        };
        let why = format!("{} stopped ({how})", self.name);
        self.failed = Some(why.clone());
        why
    }

    fn send(&mut self, message: Value) -> Result<(), String> {
        let mut framed = json!({ "jsonrpc": "2.0" });
        if let (Some(all), Value::Object(fields)) = (framed.as_object_mut(), message) {
            all.extend(fields);
        }
        let body = framed.to_string();
        let written = match self.stdin.as_mut() {
            Some(stdin) => stdin
                .write_all(format!("Content-Length: {}\r\n\r\n{body}", body.len()).as_bytes())
                .and_then(|()| stdin.flush())
                .is_ok(),
            None => false,
        };
        if written { Ok(()) } else { Err(self.stopped()) }
    }

    /// Takes in one message that is no response: diagnostics and errors shown are kept, a request is
    /// answered with nothing, any other notification is dropped.
    fn take_in(&mut self, message: Value) {
        let method = message.get("method").and_then(Value::as_str);
        let id = message.get("id").cloned();
        match (method, id) {
            (Some("textDocument/publishDiagnostics"), _) => {
                let params = message.get("params");
                let uri = params.and_then(|p| p.get("uri")).and_then(Value::as_str);
                let list = params
                    .and_then(|p| p.get("diagnostics"))
                    .and_then(Value::as_array);
                if let (Some(uri), Some(list)) = (uri, list) {
                    self.diagnostics.insert(uri_path(uri), list.clone());
                }
            }
            (Some("window/showMessage"), None) => {
                let kind = message.pointer("/params/type").and_then(Value::as_u64);
                let text = message.pointer("/params/message").and_then(Value::as_str);
                if let (Some(MESSAGE_ERROR), Some(text)) = (kind, text) {
                    self.shown_errors.push(text.to_string());
                }
            }
            (Some("workspace/configuration"), Some(id)) if self.settings.is_some() => {
                let items = message
                    .pointer("/params/items")
                    .and_then(Value::as_array)
                    .map_or(1, Vec::len);
                let result = vec![self.settings.clone().unwrap_or(Value::Null); items];
                let _ = self.send(json!({ "id": id, "result": result }));
            }
            (Some(_), Some(id)) => {
                let _ = self.send(json!({ "id": id, "result": null }));
            }
            _ => {}
        }
    }

    /// The next message, or why there is none: the server stopped, or `deadline` passed.
    fn receive(&mut self, deadline: Option<Instant>) -> Result<Option<Value>, String> {
        if let Some(why) = &self.failed {
            return Err(why.clone());
        }
        let message = match deadline {
            None => self.incoming.recv().ok(),
            Some(deadline) => {
                match self
                    .incoming
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                {
                    Ok(message) => Some(message),
                    Err(RecvTimeoutError::Timeout) => return Ok(None),
                    Err(RecvTimeoutError::Disconnected) => None,
                }
            }
        };
        match message {
            Some(message) => Ok(Some(message)),
            None => Err(self.stopped()),
        }
    }

    /// Sends a request and waits for its response: its result, or the error the server answers
    /// with, by its message.
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        if let Some(why) = &self.failed {
            return Err(why.clone());
        }
        self.next += 1;
        let id = self.next;
        self.send(json!({ "id": id, "method": method, "params": params }))?;
        loop {
            let Some(message) = self.receive(None)? else {
                continue;
            };
            let is_response = message.get("method").is_none();
            if is_response && message.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(error) = message.get("error") {
                    let text = error.get("message").and_then(Value::as_str).unwrap_or("");
                    return Err(text.to_string());
                }
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
            if !is_response {
                self.take_in(message);
            }
        }
    }

    /// Answers each `workspace/configuration` request from now on with `settings`, once per item.
    pub fn answer_configuration(&mut self, settings: Value) {
        self.settings = Some(settings);
    }

    /// Sends requests with at most `in_flight` unanswered at a time, and gives each one's result or
    /// the error the server answers with, by its message, in the order sent. One the server
    /// cancels as it is busy (LSP's `ContentModified` or `ServerCancelled`) is sent again, up to
    /// [`MAX_RESENDS`] times. A server that stops before it answered them all is an error.
    pub fn request_all(
        &mut self,
        requests: &[(&str, Value)],
        in_flight: usize,
    ) -> Result<Vec<Result<Value, String>>, String> {
        self.request_each(requests, in_flight)
            .into_iter()
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| self.stopped())
    }

    /// As [`LanguageServer::request_all`], but a server that stops midway leaves the answers it had
    /// given: None for each request it did not answer.
    pub fn request_each(
        &mut self,
        requests: &[(&str, Value)],
        in_flight: usize,
    ) -> Vec<Option<Result<Value, String>>> {
        let mut out: Vec<Option<Result<Value, String>>> = vec![None; requests.len()];
        if self.failed.is_some() {
            return out;
        }
        let mut sent: HashMap<u64, usize> = HashMap::new();
        let mut resends = vec![0usize; requests.len()];
        let mut waiting: std::collections::VecDeque<usize> = (0..requests.len()).collect();
        while !waiting.is_empty() || !sent.is_empty() {
            while self.failed.is_none()
                && sent.len() < in_flight.max(1)
                && let Some(i) = waiting.pop_front()
            {
                self.next += 1;
                let (method, params) = &requests[i];
                let request = json!({ "id": self.next, "method": method, "params": params });
                if self.send(request).is_ok() {
                    sent.insert(self.next, i);
                }
            }
            // What a stopped server had written is still read, to its end.
            let message = if self.failed.is_some() {
                self.incoming.recv().ok()
            } else {
                self.receive(None).ok().flatten()
            };
            let Some(message) = message else {
                break;
            };
            if message.get("method").is_some() {
                self.take_in(message);
                continue;
            }
            let Some(i) = message
                .get("id")
                .and_then(Value::as_u64)
                .and_then(|id| sent.remove(&id))
            else {
                continue;
            };
            out[i] = match message.get("error") {
                Some(error) => {
                    let code = error.get("code").and_then(Value::as_i64);
                    if matches!(code, Some(CONTENT_MODIFIED | SERVER_CANCELLED))
                        && resends[i] < MAX_RESENDS
                    {
                        resends[i] += 1;
                        waiting.push_back(i);
                        continue;
                    }
                    let text = error.get("message").and_then(Value::as_str).unwrap_or("");
                    Some(Err(text.to_string()))
                }
                None => Some(Ok(message.get("result").cloned().unwrap_or(Value::Null))),
            };
        }
        out
    }

    /// Sends a notification.
    pub fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        self.send(json!({ "method": method, "params": params }))
    }

    /// Opens a document with its text, and waits for the server's diagnostics for it, which come
    /// once its syntax tree is built; `timeout` passed first is an error naming `file`.
    pub fn open(
        &mut self,
        uri: &str,
        language_id: &str,
        text: &str,
        timeout: Duration,
        file: &str,
    ) -> Result<Vec<Value>, String> {
        let document = uri_path(uri);
        self.diagnostics.remove(&document);
        self.notify(
            "textDocument/didOpen",
            json!({ "textDocument": { "uri": uri, "languageId": language_id, "version": 1, "text": text } }),
        )?;
        let deadline = Instant::now() + timeout;
        while !self.diagnostics.contains_key(&document) {
            match self.receive(Some(deadline))? {
                Some(message) => {
                    if message.get("method").is_some() {
                        self.take_in(message);
                    }
                }
                None => {
                    mark_short();
                    return Err(format!(
                        "{} gave no answer for {file} in {}s",
                        self.name,
                        timeout.as_secs()
                    ));
                }
            }
        }
        Ok(self.diagnostics.get(&document).cloned().unwrap_or_default())
    }

    /// Shuts the server down, asking first when it still runs, and stops it.
    pub fn close(mut self) {
        if self.failed.is_none() && self.request("shutdown", json!({})).is_ok() {
            let _ = self.notify("exit", json!({}));
        }
        self.stdin = None;
        self.child.kill();
    }
}

/// How a system writes its absolute paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PathStyle {
    /// `/a/b`.
    Posix,
    /// `C:\a\b` or `\\server\share\a`, with either slash.
    Windows,
}

/// The style of the running system's paths.
pub(crate) const HERE: PathStyle = if cfg!(windows) {
    PathStyle::Windows
} else {
    PathStyle::Posix
};

/// Whether a text starts with a drive, as `C:`, and nothing else before the next separator.
fn starts_with_drive(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
        && matches!(bytes.get(2), None | Some(b'/'))
}

impl PathStyle {
    /// Whether a character separates the parts of a path.
    pub(crate) fn separates(self, c: char) -> bool {
        c == '/' || (self == PathStyle::Windows && c == '\\')
    }

    /// A path with forward slashes, as the graph names the repo's files.
    pub(crate) fn slashed(self, path: &str) -> String {
        match self {
            PathStyle::Posix => path.to_string(),
            PathStyle::Windows => path.replace('\\', "/"),
        }
    }

    /// A real path as programs write it: on Windows, without the `\\?\` that `canonicalize` puts
    /// before it, which many programs do not read.
    pub(crate) fn plain(self, path: &str) -> String {
        if self == PathStyle::Windows {
            if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
                return format!(r"\\{share}");
            }
            if let Some(rest) = path.strip_prefix(r"\\?\")
                && starts_with_drive(&self.slashed(rest))
            {
                return rest.to_string();
            }
        }
        path.to_string()
    }

    /// The path of a file from the folder `root` it is below, with forward slashes; None for any
    /// other. Both are absolute.
    pub(crate) fn below(self, root: &str, path: &str) -> Option<String> {
        let (root, path) = (self.standard(root), self.standard(path));
        let rel = path.strip_prefix(root.trim_end_matches('/'))?;
        rel.strip_prefix('/').map(str::to_string)
    }

    /// What a tool said, with each path below the folder `root` as its path from there, with
    /// forward slashes.
    pub(crate) fn without_root(self, said: &str, root: &str) -> String {
        if self == PathStyle::Posix {
            return said.replace(&format!("{root}/"), "");
        }
        // Both changes keep the text's length, so a place in one text is the same in the other.
        let root = format!("{}/", self.standard(root).trim_end_matches('/')).to_ascii_lowercase();
        let text = self.slashed(said);
        let lower = text.to_ascii_lowercase();
        let mut out = String::with_capacity(said.len());
        let mut from = 0;
        while let Some(at) = lower[from..].find(&root) {
            let at = from + at;
            let before = &said[from..at];
            out.push_str(before.strip_suffix(r"\\?\").unwrap_or(before));
            let rel = at + root.len();
            // A path ends at a character no name may hold.
            let end = text[rel..]
                .find(['\n', '\r', ':', '"', '\'', '`', '<', '>', '|', '?', '*'])
                .map_or(text.len(), |end| rel + end);
            out.push_str(&text[rel..end]);
            from = end;
        }
        out.push_str(&said[from..]);
        out
    }

    /// An absolute path in the one form code-graph compares paths in. A Windows path has forward
    /// slashes, its drive in upper case or its server in lower case, and no `\\?\` before it.
    pub(crate) fn standard(self, path: &str) -> String {
        if self == PathStyle::Posix {
            return path.to_string();
        }
        let mut path = path.replace('\\', "/");
        if let Some(share) = path.strip_prefix("//?/UNC/") {
            path = format!("//{share}");
        } else if let Some(rest) = path.strip_prefix("//?/")
            && starts_with_drive(rest)
        {
            path = rest.to_string();
        }
        if starts_with_drive(&path) {
            path[..1].make_ascii_uppercase();
        } else if let Some(share) = path.strip_prefix("//") {
            let end = 2 + share.find('/').unwrap_or(share.len());
            path[..end].make_ascii_lowercase();
        }
        path
    }

    /// The `file://` URI of an absolute path (RFC 8089): `file:///a/b`, `file:///C:/a/b`, or
    /// `file://server/share/a`. Each byte that is not unreserved, a separator or one of the
    /// characters a URL's path keeps is percent-encoded.
    fn uri(self, path: &str) -> String {
        let path = self.standard(path);
        let (start, rest) = match self {
            PathStyle::Windows if starts_with_drive(&path) => ("file:///", path.as_str()),
            PathStyle::Windows => match path.strip_prefix("//") {
                Some(share) => ("file://", share),
                None => ("file://", path.as_str()),
            },
            PathStyle::Posix => ("file://", path.as_str()),
        };
        let mut out = String::from(start);
        for byte in rest.bytes() {
            let keep = byte.is_ascii_alphanumeric() || b"/-._~!$&'()*+,;=:@".contains(&byte);
            if keep {
                out.push(byte as char);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
        out
    }

    /// The path of a `file://` URI, its percent-escapes decoded, in the form of
    /// [`PathStyle::standard`].
    fn path(self, uri: &str) -> String {
        let rest = uri.strip_prefix("file://").unwrap_or(uri);
        let (host, path) = rest.split_at(rest.find('/').unwrap_or(0));
        let path = percent_decoded(path);
        if self == PathStyle::Posix {
            // A host before the path, as `file://localhost/…`, names this machine.
            return path;
        }
        if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
            return self.standard(&format!("//{}{path}", percent_decoded(host)));
        }
        match path.strip_prefix('/') {
            Some(drive) if starts_with_drive(&drive.replace('\\', "/")) => self.standard(drive),
            _ => self.standard(&path),
        }
    }
}

/// A text with its percent-escapes decoded.
fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
        if bytes[i] == b'%'
            && let (Some(high), Some(low)) = (hex(i + 1), hex(i + 2))
        {
            out.push((high * 16 + low) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The `file://` URI of an absolute path of this system.
pub fn file_uri(path: &str) -> String {
    HERE.uri(path)
}

/// The path of a `file://` URI, in the form of [`standard_path`].
pub fn uri_path(uri: &str) -> String {
    HERE.path(uri)
}

/// An absolute path of this system in the form [`uri_path`] gives, to compare the two.
pub fn standard_path(path: &str) -> String {
    HERE.standard(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_and_uris_round_trip() {
        for path in ["/a/b.c", "/a b/#c%d/é.h", "/x/y+z@1.cc"] {
            assert_eq!(uri_path(&file_uri(path)), path);
        }
        assert_eq!(file_uri("/a b/c.h"), "file:///a%20b/c.h");
        assert_eq!(uri_path("file://localhost/a/b"), "/a/b");
    }

    #[test]
    fn a_posix_path_keeps_every_character_as_its_own() {
        let posix = PathStyle::Posix;
        for path in ["/a/b.c", "/a b/#c%d/é.h", "/C:/x.c", r"/a\b/c.c", "/c:"] {
            assert_eq!(posix.path(&posix.uri(path)), path);
        }
        assert_eq!(posix.uri(r"/a\b"), "file:///a%5Cb");
        assert_eq!(posix.path("file://localhost/a/b"), "/a/b");
    }

    #[test]
    fn a_windows_path_is_a_standard_uri_and_reads_back_to_one_form() {
        let windows = PathStyle::Windows;
        for (path, uri, back) in [
            (r"C:\r\a.c", "file:///C:/r/a.c", "C:/r/a.c"),
            ("C:/r/a.c", "file:///C:/r/a.c", "C:/r/a.c"),
            (
                r"c:\r/a b\é+.c",
                "file:///C:/r/a%20b/%C3%A9+.c",
                "C:/r/a b/é+.c",
            ),
            (r"C:\", "file:///C:/", "C:/"),
            (r"\\?\C:\r\a.c", "file:///C:/r/a.c", "C:/r/a.c"),
            (
                r"\\Server\Share\a.c",
                "file://server/Share/a.c",
                "//server/Share/a.c",
            ),
            (
                "//server/share/a.c",
                "file://server/share/a.c",
                "//server/share/a.c",
            ),
            (
                r"\\?\UNC\server\share\a.c",
                "file://server/share/a.c",
                "//server/share/a.c",
            ),
        ] {
            assert_eq!(windows.uri(path), uri, "{path}");
            assert_eq!(windows.path(uri), back, "{path}");
            assert_eq!(windows.standard(path), back, "{path}");
        }
    }

    #[test]
    fn a_path_is_read_from_the_folder_it_is_below() {
        let windows = PathStyle::Windows;
        for (root, path) in [
            (r"C:\s\repo", r"C:\s\repo\src\a.rs"),
            (r"C:\s\repo\", r"c:\s\repo/src/a.rs"),
            (r"\\?\C:\s\repo", "C:/s/repo/src/a.rs"),
            (r"C:\s\repo", r"\\?\C:\s\repo\src\a.rs"),
            (
                r"\\server\share\repo",
                r"\\?\UNC\Server\share\repo\src\a.rs",
            ),
        ] {
            assert_eq!(
                windows.below(root, path).as_deref(),
                Some("src/a.rs"),
                "{path}"
            );
        }
        for path in [r"C:\s\repo2\a.rs", r"D:\s\repo\a.rs", r"C:\s\repo", "a.rs"] {
            assert_eq!(windows.below(r"C:\s\repo", path), None, "{path}");
        }
        let posix = PathStyle::Posix;
        assert_eq!(posix.below("/r", r"/r/a\b.py").as_deref(), Some(r"a\b.py"));
        assert_eq!(posix.below("/", "/a.py").as_deref(), Some("a.py"));
        assert_eq!(posix.below("/r", "/r2/a.py"), None);
    }

    #[test]
    fn what_a_tool_said_names_a_file_from_the_root() {
        let windows = PathStyle::Windows;
        for said in [
            r"at C:\s\repo\shop\ty.toml: no \d in `C:\other\x`",
            r"at \\?\C:\s\repo\shop\ty.toml: no \d in `C:\other\x`",
            r"at c:/s/repo/shop/ty.toml: no \d in `C:\other\x`",
        ] {
            assert_eq!(
                windows.without_root(said, r"C:\s\repo"),
                r"at shop/ty.toml: no \d in `C:\other\x`",
                "{said}"
            );
        }
        assert_eq!(windows.without_root("é", r"C:\s\repo"), "é");
        assert_eq!(
            PathStyle::Posix.without_root(r"at /r/a\b: /r2/c", "/r"),
            r"at a\b: /r2/c"
        );
    }

    #[test]
    fn a_real_path_is_written_as_programs_read_it() {
        let windows = PathStyle::Windows;
        assert_eq!(windows.plain(r"\\?\C:\r\a"), r"C:\r\a");
        assert_eq!(
            windows.plain(r"\\?\UNC\server\share\a"),
            r"\\server\share\a"
        );
        assert_eq!(windows.plain(r"\\?\Volume{1}\a"), r"\\?\Volume{1}\a");
        assert_eq!(windows.plain(r"C:\r"), r"C:\r");
        assert_eq!(PathStyle::Posix.plain(r"\\?\C:\r"), r"\\?\C:\r");
    }

    #[test]
    fn a_windows_uri_is_read_however_its_drive_is_written() {
        for uri in [
            "file:///C:/r/a.c",
            "file:///c:/r/a.c",
            "file:///c%3A/r/a.c",
            "file:///C%3a/r/a.c",
            "file://localhost/C:/r/a.c",
        ] {
            assert_eq!(PathStyle::Windows.path(uri), "C:/r/a.c", "{uri}");
        }
        assert_eq!(
            PathStyle::Windows.path("file:////server/share/a.c"),
            "//server/share/a.c"
        );
    }

    #[test]
    fn messages_are_read_by_their_length() {
        let text = "Content-Length: 7\r\n\r\n{\"a\":1}content-length: 2\r\nX: y\r\n\r\n[]";
        let mut reader = BufReader::new(text.as_bytes());
        assert_eq!(read_message(&mut reader), Some(json!({ "a": 1 })));
        assert_eq!(read_message(&mut reader), Some(json!([])));
        assert_eq!(read_message(&mut reader), None);
    }

    #[test]
    fn what_is_printed_between_messages_costs_none() {
        let mut text = b"a warning\nContent-Length: 1\r\n\r\n1".to_vec();
        text.extend(b"\xff\xfe\nnote: x\n\nContent-Length: 1\r\n\r\n2");
        text.extend(b"no line end: Content-Length: 1\r\n\r\n3bye\n");
        let mut reader = BufReader::new(text.as_slice());
        for n in 1..=3 {
            assert_eq!(read_message(&mut reader), Some(json!(n)));
        }
        assert_eq!(read_message(&mut reader), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_ends_midway_fails_the_request_it_leaves_and_says_how() {
        let body = r#"{"jsonrpc":"2.0","id":1,"result":7}"#;
        let script = format!(
            "echo stray; printf 'Content-Length: {}\\r\\n\\r\\n%s' '{body}'; read -r line; exit 3",
            body.len()
        );
        let args = ["-c".to_string(), script];
        let mut server = LanguageServer::start(
            "x",
            "/bin/sh",
            &args,
            Path::new("/"),
            &ProcessEnv::now(),
            &[],
        )
        .unwrap();
        assert_eq!(server.request("first", json!({})), Ok(json!(7)));
        let why = server.request("second", json!({})).unwrap_err();
        assert!(why.starts_with("x stopped ("), "{why}");
        assert_eq!(server.request("third", json!({})), Err(why));
        server.close();
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_ends_midway_leaves_the_answers_it_had_given_and_the_errors_it_showed() {
        let framed = |body: &str| format!("Content-Length: {}\\r\\n\\r\\n{body}", body.len());
        // No newline ends a body, so request 2 is whole only once the header after it, line 5, is read.
        let script = format!(
            "for n in 1 2 3 4 5; do read -r line; done; printf '{}{}{}'; exit 3",
            framed(
                r#"{"method":"window/showMessage","params":{"type":1,"message":"no settings"}}"#
            ),
            framed(r#"{"method":"window/showMessage","params":{"type":3,"message":"hello"}}"#),
            framed(r#"{"id":2,"result":7}"#),
        );
        let args = ["-c".to_string(), script];
        let requests: Vec<(&str, Value)> = (0..500).map(|_| ("ask", json!({}))).collect();
        let start = || {
            LanguageServer::start(
                "x",
                "/bin/sh",
                &args,
                Path::new("/"),
                &ProcessEnv::now(),
                &[],
            )
            .unwrap()
        };
        let mut server = start();
        let answers = server.request_each(&requests, 64);
        assert_eq!(answers[1], Some(Ok(json!(7))));
        assert_eq!(answers.iter().flatten().count(), 1);
        assert_eq!(server.shown_errors(), ["no settings"]);
        assert!(server.stopped_why().is_some());
        assert!(
            server
                .request_each(&requests, 64)
                .iter()
                .all(Option::is_none)
        );
        server.close();
        let why = start().request_all(&requests, 64).unwrap_err();
        assert!(why.starts_with("x stopped ("), "{why}");
    }

    /// A server may percent-encode more or fewer of a URI's characters than the client did (RFC 3986),
    /// as clangd does a `+`, a `(` or an `@`: the document is the same.
    #[cfg(unix)]
    #[test]
    fn a_document_opened_is_known_by_its_path_however_the_server_encodes_its_uri() {
        let path = "/a b/c++ (x)/@y/z,1.cc";
        for uri in [
            "file:///a%20b/c%2B%2B%20%28x%29/%40y/z%2C1.cc",
            "file:///a%20b/c%2b%2b%20%28x%29/%40y/z%2c1.cc",
            "file:///a%20b/c++%20(x)/@y/z,1.cc",
        ] {
            let body = json!({
                "method": "textDocument/publishDiagnostics",
                "params": { "uri": uri, "diagnostics": [7] },
            })
            .to_string();
            let script = format!(
                "read -r line; printf 'Content-Length: {}\\r\\n\\r\\n%s' '{body}'; exec sleep 20",
                body.len()
            );
            let args = ["-c".to_string(), script];
            let mut server = LanguageServer::start(
                "x",
                "/bin/sh",
                &args,
                Path::new("/"),
                &ProcessEnv::now(),
                &[],
            )
            .unwrap();
            let limit = Duration::from_secs(5);
            let told = server.open(&file_uri(path), "cpp", "", limit, path);
            assert_eq!(told, Ok(vec![json!(7)]), "{uri}");
            server.child.kill();
        }
    }

    #[test]
    fn a_server_that_does_not_start_is_worded_as_bun_words_it() {
        let Err(why) = LanguageServer::start(
            "x",
            "/nowhere/server",
            &[],
            Path::new("/"),
            &ProcessEnv::now(),
            &[],
        ) else {
            panic!("no server starts");
        };
        assert_eq!(
            why,
            "ENOENT: no such file or directory, posix_spawn '/nowhere/server'"
        );
    }
}
