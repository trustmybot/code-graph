//! What the commands that build a layer share: the resolution strategy they are asked for, the
//! TypeScript compiler's process script, the install of the tools a type-based build misses, and
//! the graph folder that ignores itself.
use crate::commands::Fail;
use code_graph_build::git_source::list_tree;
use code_graph_build::languages::LANGUAGES;
use code_graph_build::tool_edges::tool_in;
use code_graph_tools::{CopyPlaces, Fetched, InstallResult, ProcessEnv, install_missing};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The environment variable that names the TypeScript compiler's process script, as the addon's
/// caller names it with the `typescriptScript` option.
pub const TYPESCRIPT_SCRIPT_ENV: &str = "CODE_GRAPH_TYPESCRIPT_SCRIPT";

/// The process script's path inside a package: src/languages/typescript/process.ts.
const PROCESS_SCRIPT: [&str; 4] = ["src", "languages", "typescript", "process.ts"];

/// The script a package ships beside the binary.
const SHIPPED_SCRIPT: &str = "typescript-process.js";

/// The TypeScript compiler's process script: the one `CODE_GRAPH_TYPESCRIPT_SCRIPT` names, else
/// the one beside the binary (`typescript-process.js` in its folder, or process.ts of the package
/// the binary was built in); `None` when there is none.
pub fn typescript_script(env: &ProcessEnv) -> Option<String> {
    if let Some(script) = env.get(TYPESCRIPT_SCRIPT_ENV).filter(|s| !s.is_empty()) {
        return Some(script.to_string());
    }
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let shipped = exe.parent()?.join(SHIPPED_SCRIPT);
    if shipped.is_file() {
        return Some(shipped.to_string_lossy().into_owned());
    }
    exe.ancestors().find_map(|dir| {
        let script: PathBuf = PROCESS_SCRIPT
            .iter()
            .fold(dir.to_path_buf(), |p, part| p.join(part));
        (script.is_file() && dir.join("package.json").is_file())
            .then(|| script.to_string_lossy().into_owned())
    })
}

pub const NAME_BASED: &str = "name-based";
pub const TYPE_BASED: &str = "type-based";

/// `strategyOf`: the strategy --strategy names, type-based when absent.
pub fn strategy_of(value: Option<&str>) -> Result<String, Fail> {
    match value {
        None => Ok(TYPE_BASED.to_string()),
        Some(name) if name == NAME_BASED || name == TYPE_BASED => Ok(name.to_string()),
        Some(name) => Err(Fail::Usage(format!(
            "--strategy must be {NAME_BASED} or {TYPE_BASED}, got {name}"
        ))),
    }
}

/// Writes the graph folder's own .gitignore when it has none, so `git add .` never stages the graph
/// and the repo's own .gitignore is left alone; `file` is the graph file in that folder.
pub fn ignore_graph_folder(file: &str) -> Result<(), String> {
    let ignore = Path::new(file).with_file_name(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, "*\n").map_err(|error| format!("{}: {error}", ignore.display()))?;
    }
    Ok(())
}

/// How long a download without a proxy may take to connect, the TLS handshake included.
const CONNECT_LIMIT: Duration = Duration::from_secs(30);

/// How long a download may go without a byte from the server or the proxy, from the moment a
/// connection is open to the end of the answer.
const NO_PROGRESS_LIMIT: Duration = Duration::from_secs(60);

/// Downloads the addresses an install asks for, as `code-graph tools install` and a build do. A
/// server or proxy that stops answering fails the download; one that is slow but still sends does
/// not.
pub struct Downloads {
    config: ureq::config::Config,
    connect: Duration,
    no_progress: Duration,
}

impl Downloads {
    /// Downloads through the proxy the process's environment names now: ureq reads the proxy's
    /// variables from there alone, so a call makes this as it starts, where it copies its
    /// environment (`ProcessEnv::now`), and no download reads them again.
    pub fn now() -> Downloads {
        Downloads::within(CONNECT_LIMIT, NO_PROGRESS_LIMIT)
    }

    /// `now` with its limits given. Each request of a chain of redirects has them anew, and ureq
    /// ends the chain at its own number of redirects.
    fn within(connect: Duration, no_progress: Duration) -> Downloads {
        // ureq looks a name up on a thread that may outlive the call when a limit covers the lookup,
        // and the addon lets the environment, which the lookup reads, change after the call. So the
        // server's lookup has no limit, and connecting has none when ureq's own reading of the
        // environment gives a proxy, as that limit covers the lookup of the proxy's name. NO_PROXY
        // is not asked, since a redirect may leave the servers it lists for one behind the proxy,
        // under the same limits.
        let proxy = ureq::Proxy::try_from_env();
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_connect(proxy.is_none().then_some(connect))
            .proxy(proxy)
            // Restarts at each read: of a proxy's answer, of the TLS handshake, of the answer's head
            // and of its body. ureq's limits on the head and on the body are totals, which would end
            // a slow download that still moves.
            .timeout_per_read(Some(no_progress))
            .build();
        Downloads {
            config,
            connect,
            no_progress,
        }
    }

    /// Downloads one address.
    pub fn fetch(&self, url: &str) -> Fetched {
        let agent = self.config.new_agent();
        let failed = |error: ureq::Error| {
            Fetched::Failed(match error {
                ureq::Error::Timeout(ureq::Timeout::Connect) => format!(
                    "the server stopped answering: no connection within {} seconds",
                    self.connect.as_secs_f64()
                ),
                ureq::Error::Timeout(ureq::Timeout::PerRead) => format!(
                    "the server, or a proxy before it, stopped answering: nothing arrived for {} seconds",
                    self.no_progress.as_secs_f64()
                ),
                error => error.to_string(),
            })
        };
        match agent.get(url).call() {
            Ok(mut response) => {
                let status = response.status().as_u16();
                match response
                    .body_mut()
                    .with_config()
                    .limit(u64::MAX)
                    .read_to_vec()
                {
                    Ok(body) => Fetched::Response { status, body },
                    Err(error) => failed(error),
                }
            }
            Err(error) => failed(error),
        }
    }
}

/// The languages of the commit's files, by the endings each language module names as its own, in
/// the order LANGUAGES lists them; none when git cannot list the tree.
pub fn commit_languages(env: &ProcessEnv, repo: &str, commit: &str) -> Vec<String> {
    let paths: Vec<String> = list_tree(env, repo, commit)
        .unwrap_or_default()
        .into_iter()
        .map(|entry| entry.path.to_lowercase())
        .collect();
    LANGUAGES
        .iter()
        .filter(|module| {
            paths
                .iter()
                .any(|path| module.endings.iter().any(|ending| path.ends_with(ending)))
        })
        .map(|module| module.name.to_string())
        .collect()
}

/// A type-based build's install, before it resolves (CODE_GRAPH.md, "Where a language's tool comes
/// from"): the pinned tool of each language of the commit that the find order finds no copy of,
/// downloaded with `fetch`. Answers a line for each tool installed and one for each that was not;
/// a failure never fails the build, whose note then says why and names `tools install`.
pub fn install_build_tools(
    repo: &str,
    commit: &str,
    places: &CopyPlaces,
    fetch: &dyn Fn(&str) -> Fetched,
) -> (Vec<String>, Vec<String>) {
    let languages = commit_languages(&places.env, repo, commit);
    let repo_path = Path::new(repo);
    let tool_of = |language: &str| tool_in(language, places, Some(repo_path));
    let mut installed = Vec::new();
    let mut failed = Vec::new();
    for done in install_missing(&languages, &tool_of, places, fetch) {
        match done.result {
            InstallResult::Installed(path) => installed.push(format!(
                "Installed {} for {} at {path}",
                done.offer.tool,
                done.offer.languages.join(", ")
            )),
            InstallResult::Failed(reason) => failed.push(format!(
                "{} was not installed: {reason}; name-based resolution makes the edges of {}",
                done.offer.tool,
                done.offer.languages.join(", ")
            )),
        }
    }
    (installed, failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::process::Command;
    use std::sync::mpsc;
    use std::thread;

    const CONNECT: Duration = Duration::from_millis(300);
    const NO_PROGRESS: Duration = Duration::from_millis(500);

    /// A server on a free port of this machine: `answer` is given each connection with the head of
    /// its request. No connection is ever closed, so a server that stops answering stays silent.
    fn server(mut answer: impl FnMut(&mut TcpStream, &str) + Send + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        thread::spawn(move || {
            let mut open = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut head = Vec::new();
                let mut byte = [0];
                while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
                    head.push(byte[0]);
                }
                answer(&mut stream, &String::from_utf8_lossy(&head));
                open.push(stream);
            }
        });
        url
    }

    /// What the download gave; a test that waits far past the limits fails instead of hanging.
    fn fetched(url: &str) -> Fetched {
        let (sender, receiver) = mpsc::channel();
        let url = url.to_string();
        thread::spawn(move || sender.send(Downloads::within(CONNECT, NO_PROGRESS).fetch(&url)));
        receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the download still waits for the server")
    }

    fn failure(url: &str) -> String {
        match fetched(url) {
            Fetched::Failed(reason) => reason,
            Fetched::Response { status, .. } => panic!("the server answered {status}"),
        }
    }

    const NOTHING_ARRIVED: &str =
        "the server, or a proxy before it, stopped answering: nothing arrived for 0.5 seconds";

    /// The address `failure_behind` gives the process it starts.
    const CHILD_URL: &str = "CODE_GRAPH_TEST_CHILD_URL";

    /// `failure` in a process of its own whose environment names this proxy, or none: ureq reads
    /// the proxy from the environment, which the tests of one process share.
    fn failure_behind(proxy: Option<&str>, url: &str) -> String {
        let mut child = Command::new(std::env::current_exe().unwrap());
        child
            .args(["--exact", "build_setup::tests::the_download_of_a_child"])
            .args(["--nocapture", "--test-threads=1"])
            .env(CHILD_URL, url);
        for name in ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"] {
            child.env_remove(name).env_remove(name.to_lowercase());
        }
        if let Some(proxy) = proxy {
            child.env("ALL_PROXY", proxy);
        }
        let run = child.output().unwrap();
        let out = String::from_utf8_lossy(&run.stdout);
        assert!(run.status.success(), "{out}");
        let reason = out
            .split_once("reason: ")
            .and_then(|(_, rest)| rest.lines().next());
        reason.expect("the child gives its reason").to_string()
    }

    /// The process `failure_behind` starts; it does nothing in a run of the tests themselves.
    #[test]
    fn the_download_of_a_child() {
        if let Ok(url) = std::env::var(CHILD_URL) {
            println!("reason: {}", failure(&url));
        }
    }

    /// A git repo of one commit holding the files given, in a folder removed when dropped.
    struct Repo(PathBuf);
    impl Repo {
        fn new(name: &str, files: &[(&str, &str)]) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "code-graph-build-setup-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            for (path, text) in files {
                let file = dir.join(path);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, text).unwrap();
            }
            for args in [
                &["init", "-q"][..],
                &["add", "."],
                &["commit", "-qm", "first"],
            ] {
                let status = Command::new("git")
                    .args(["-c", "user.name=test", "-c", "user.email=test@example.com"])
                    .args(args)
                    .current_dir(&dir)
                    .status()
                    .expect("git runs");
                assert!(status.success(), "git {args:?} failed");
            }
            Repo(dir)
        }
        fn path(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
        fn places(&self) -> CopyPlaces {
            CopyPlaces {
                search_path: self.0.join("no-programs").to_string_lossy().into_owned(),
                state_dir: self.0.join(".state").to_string_lossy().into_owned(),
                ..CopyPlaces::default()
            }
        }
    }
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_commit_languages_are_its_files_by_ending() {
        let repo = Repo::new(
            "languages",
            &[
                ("src/a.ts", "export const a = 1;\n"),
                ("b.GO", "package b\n"),
                ("README.md", "#\n"),
            ],
        );
        assert_eq!(
            commit_languages(&ProcessEnv::now(), &repo.path(), "HEAD"),
            ["typescript", "go"]
        );
        assert!(commit_languages(&ProcessEnv::now(), &repo.path(), "no-such-commit").is_empty());
    }

    #[test]
    fn a_build_of_typescript_installs_the_pinned_compiler_and_a_failure_names_tools_install() {
        let repo = Repo::new("typescript", &[("src/a.ts", "export const a = 1;\n")]);
        let places = repo.places();
        let asked = RefCell::new(Vec::new());
        let fetch = |url: &str| {
            asked.borrow_mut().push(url.to_string());
            Fetched::Failed("offline".into())
        };
        let (installed, failed) = install_build_tools(&repo.path(), "HEAD", &places, &fetch);
        assert_eq!(
            asked.borrow().as_slice(),
            ["https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz"]
        );
        assert!(installed.is_empty());
        assert_eq!(failed.len(), 1);
        assert!(failed[0].starts_with("the TypeScript compiler was not installed: "));
        assert!(failed[0].contains("(offline)"));
        assert!(
            !Path::new(&places.state_dir)
                .join("tools")
                .join("typescript")
                .exists()
        );
    }

    #[test]
    fn a_build_never_installs_a_language_and_with_installs_off_installs_nothing() {
        let go = Repo::new("go", &[("main.go", "package main\n")]);
        let fetch = |url: &str| -> Fetched { panic!("{url} was fetched") };
        assert_eq!(
            install_build_tools(&go.path(), "HEAD", &go.places(), &fetch),
            (Vec::new(), Vec::new())
        );
        let ts = Repo::new("installs-off", &[("a.ts", "export const a = 1;\n")]);
        let places = ts.places();
        std::fs::create_dir_all(&places.state_dir).unwrap();
        std::fs::write(
            Path::new(&places.state_dir).join("tools.json"),
            r#"{"install":false}"#,
        )
        .unwrap();
        assert_eq!(
            install_build_tools(&ts.path(), "HEAD", &places, &fetch),
            (Vec::new(), Vec::new())
        );
    }

    #[test]
    fn an_install_from_a_server_that_never_answers_ends_and_names_the_download() {
        let url = server(|_, _| {});
        let repo = Repo::new("stalled", &[("a.ts", "export const a = 1;\n")]);
        let (installed, failed) =
            install_build_tools(&repo.path(), "HEAD", &repo.places(), &|_| fetched(&url));
        assert!(installed.is_empty());
        assert_eq!(
            failed,
            [format!(
                "the TypeScript compiler was not installed: \
                 https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz could not be \
                 downloaded ({NOTHING_ARRIVED}); nothing is installed; \
                 name-based resolution makes the edges of typescript"
            )]
        );
    }

    #[test]
    fn a_download_that_stops_in_its_body_fails() {
        let url = server(|stream, _| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart");
        });
        assert_eq!(failure(&url), NOTHING_ARRIVED);
    }

    #[test]
    fn a_slow_download_that_still_moves_completes() {
        const STEP: Duration = Duration::from_millis(50);
        let head = "HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n";
        let body = "fifteen letters";
        assert!(STEP * body.len() as u32 > NO_PROGRESS);
        let url = server(move |stream, _| {
            let parts = head.as_bytes().chunks(4).chain(body.as_bytes().chunks(1));
            for part in parts {
                let _ = stream.write_all(part);
                thread::sleep(STEP);
            }
        });
        match fetched(&url) {
            Fetched::Response { status, body: got } => {
                assert_eq!((status, got.as_slice()), (200, body.as_bytes()));
            }
            Fetched::Failed(reason) => panic!("{reason}"),
        }
    }

    #[test]
    fn each_request_of_a_redirect_has_the_limits_and_a_chain_of_redirects_ends() {
        let redirect_to = |target: String| {
            server(move |stream, _| {
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: {target}\r\n\
                         Content-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
            })
        };
        let stalled = server(|_, _| {});
        assert_eq!(failure(&redirect_to(stalled)), NOTHING_ARRIVED);
        assert_eq!(failure(&redirect_to("/again".into())), "too many redirects");
    }

    #[test]
    fn a_proxy_that_accepts_and_never_answers_fails_the_download() {
        let (sender, asked) = mpsc::channel();
        let proxy = server(move |_, head| sender.send(head.to_string()).unwrap());
        assert_eq!(
            failure_behind(Some(&proxy), "https://tool.invalid/tool.tgz"),
            NOTHING_ARRIVED
        );
        let head = asked.try_recv().expect("the proxy was asked");
        assert!(head.starts_with("CONNECT tool.invalid:443 "), "{head}");
    }

    #[test]
    fn a_tls_handshake_that_stalls_behind_a_proxy_fails_the_download() {
        let (sender, greeted) = mpsc::channel();
        let proxy = server(move |stream, _| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
            let mut first = [0];
            let _ = stream.read(&mut first);
            sender.send(first[0]).unwrap();
        });
        assert_eq!(
            failure_behind(Some(&proxy), "https://tool.invalid/tool.tgz"),
            NOTHING_ARRIVED
        );
        const TLS_HANDSHAKE: u8 = 22;
        assert_eq!(greeted.try_recv(), Ok(TLS_HANDSHAKE));
    }

    #[test]
    fn a_tls_handshake_that_stalls_without_a_proxy_fails_at_the_limit_on_connecting() {
        // Holds each connection open and reads nothing of the handshake.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("https://{}", listener.local_addr().unwrap());
        assert_eq!(
            failure_behind(None, &url),
            "the server stopped answering: no connection within 0.3 seconds"
        );
    }
}
