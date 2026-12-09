//! Run buttons on the shell commands agents show in Orchestrator.
//!
//! A fenced code block tagged `sh`, `bash`, `zsh`, `shell` or `console` gets Copy and Run above
//! it (other languages, untagged fences and inline code get nothing). Run never runs anything in
//! the background: it writes the block to a script in a private temp directory and opens a
//! `.command` file in the user's terminal: whatever app macOS opens `.command` files with (`open
//! <file>`, the default terminal: Terminal.app, or e.g. Rex Launcher), or the app named by
//! `HELM_TERMINAL` (`open -a <app> <file>`, e.g. `iTerm`). That window `cd`s to the agent's project directory (else
//! `$HOME`), shows the command, and waits for Return before it runs it; Ctrl-C cancels. The whole
//! block runs as one script with the interpreter its tag names (`bash` for bash, `sh` for sh,
//! `zsh` otherwise), so multi-line blocks keep their state. Afterwards the window stays on an
//! interactive login shell in that directory. (A launcher such as Rex Launcher, which runs the file
//! with `rex run --keep-open`, keeps the block on screen once that shell exits too, as
//! Terminal.app's "[Process completed]" does; the shell is still what the user gets first.)
//!
//! The UI names the terminal ([`terminal_name`]): `HELM_TERMINAL`, else the app NSWorkspace says
//! opens `.command` files ("Rex Launcher" shown as "Rex"), else "your terminal".
//!
//! The command text is never put into AppleScript or a shell line: it is a file the interpreter
//! reads, so it needs no escaping. Only paths are quoted (POSIX single quotes) in the wrapper.
//!
//! A proposed command the user accepted on its card (`command.rs`) opens the same way, through
//! [`accepted_wrapper_script`]: it shows the command and runs it at once (the click was the
//! consent), writes its exit status into the result directory helmd made for the run, and, when
//! its output is shared, records a transcript there with `script(1)`, which keeps the terminal
//! interactive (prompts, browser logins, 2FA codes all work).

use std::path::{Path, PathBuf};

/// The fence languages that get a Run button (compared case-insensitively).
pub const SHELL_LANGUAGES: &[&str] = &["sh", "bash", "zsh", "shell", "console"];

/// What a Run click opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    /// The script to run: the block, without `$ ` prompts (and a console block's output lines).
    pub script: String,
    /// The interpreter that runs it: `sh`, `bash` or `zsh` (found on the terminal's PATH).
    pub interpreter: &'static str,
}

fn shell_language(language: Option<&str>) -> Option<String> {
    let lang = language?.trim().to_ascii_lowercase();
    SHELL_LANGUAGES.contains(&lang.as_str()).then_some(lang)
}

/// The command a code block runs, when it gets a Run button: a shell-tagged fence with some
/// command in it.
pub fn command_of(language: Option<&str>, source: &str) -> Option<Command> {
    let lang = shell_language(language)?;
    let script = strip_prompts(source, lang == "console");
    if script.trim().is_empty() {
        return None;
    }
    let interpreter = match lang.as_str() {
        "sh" => "sh",
        "bash" => "bash",
        _ => "zsh",
    };
    Some(Command { script, interpreter })
}

fn prompt_line(line: &str) -> Option<&str> {
    let t = line.trim_start();
    if t == "$" { Some("") } else { t.strip_prefix("$ ") }
}

/// Drops the `$ ` prompts. A console transcript keeps only its prompted lines (and the lines
/// that continue one with a trailing `\`), so its output is not run; a console block with no
/// prompts is all command. Other shell blocks lose their prompts only when every line has one.
pub fn strip_prompts(source: &str, console: bool) -> String {
    let lines: Vec<&str> = source.lines().collect();
    let filled = || lines.iter().filter(|l| !l.trim().is_empty());
    let prompted = filled().filter(|l| prompt_line(l).is_some()).count();
    let strip = if console { prompted > 0 } else { prompted > 0 && prompted == filled().count() };
    if !strip {
        return lines.join("\n");
    }
    let mut out = Vec::new();
    let mut continues = false;
    for line in lines {
        if let Some(cmd) = prompt_line(line) {
            out.push(cmd);
            continues = cmd.trim_end().ends_with('\\');
        } else if continues {
            out.push(line);
            continues = line.trim_end().ends_with('\\');
        }
    }
    out.join("\n")
}

/// `s` in POSIX single quotes.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `path` for display, with `$HOME` as `~`.
pub fn tilde(path: &Path, home: Option<&Path>) -> String {
    match home.and_then(|h| path.strip_prefix(h).ok()) {
        Some(rest) if rest.as_os_str().is_empty() => "~".into(),
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    }
}

/// The `.command` file the terminal opens: in `dir`, show the script at `body`, wait for Return,
/// run it with `interpreter`, report its status, remove `scratch`, then hand the window to an
/// interactive login shell in `dir`.
pub fn wrapper_script(dir: &Path, shown_dir: &str, body: &Path, scratch: &Path, interpreter: &str, from: &str) -> String {
    let (dir, body, scratch) =
        (sh_quote(&dir.display().to_string()), sh_quote(&body.display().to_string()), sh_quote(&scratch.display().to_string()));
    let title = sh_quote(&format!("Helm: a command from {from}, to run in {shown_dir}:"));
    format!(
        "#!/bin/sh\n\
         # Written by the Helm app for a Run button in Orchestrator; removed when it ends.\n\
         trap 'rm -rf {scratch}' EXIT\n\
         trap 'rm -rf {scratch}; exit 130' INT HUP TERM\n\
         cd {dir} || exit 1\n\
         clear 2>/dev/null\n\
         printf '\\033[1m%s\\033[0m\\n\\n' {title}\n\
         cat {body}\n\
         printf '\\n\\n\\033[1mPress Return to run it, or Ctrl-C to cancel.\\033[0m '\n\
         read -r _ || exit 1\n\
         printf '\\n'\n\
         {interpreter} {body}\n\
         rc=$?\n\
         printf '\\n\\033[2m[Helm: exited with status %s]\\033[0m\\n' \"$rc\"\n\
         rm -rf {scratch}\n\
         trap - EXIT INT HUP TERM\n\
         exec \"${{SHELL:-/bin/zsh}}\" -l\n"
    )
}

/// Where an accepted proposed command reports: the result directory helmd made for the run, and
/// whether a transcript goes there too.
#[derive(Clone, Copy, Debug)]
pub struct Report<'a> {
    pub result: &'a Path,
    pub share_output: bool,
}

/// The `.command` file for a proposed command the user accepted: in `dir`, show the script at
/// `body`, run it with `interpreter` straight away (through `script -q <result>/output.log` when
/// `share_output`, so the end of the transcript can go back), and write its exit status to
/// `<result>/exit` (atomically: `exit.tmp`, then a rename). An interrupted run or a closed window
/// writes 130, 129 or 143. Then the window stays on an interactive login shell in `dir`.
pub fn accepted_wrapper_script(dir: &Path, shown_dir: &str, body: &Path, scratch: &Path, interpreter: &str, from: &str, to: &Report<'_>) -> String {
    let (dir, body, scratch, result) = (
        sh_quote(&dir.display().to_string()),
        sh_quote(&body.display().to_string()),
        sh_quote(&scratch.display().to_string()),
        sh_quote(&to.result.display().to_string()),
    );
    let title = sh_quote(&format!("Helm: running the command {from} proposed, in {shown_dir}:"));
    let run = if to.share_output { format!("script -q \"$result/output.log\" {interpreter} {body}") } else { format!("{interpreter} {body}") };
    format!(
        "#!/bin/sh\n\
         # Written by the Helm app for a proposed command you accepted; removed when it ends.\n\
         result={result}\n\
         helm_exit() {{ printf '%s\\n' \"$1\" > \"$result/exit.tmp\" 2>/dev/null && mv -f \"$result/exit.tmp\" \"$result/exit\" 2>/dev/null; }}\n\
         trap 'rm -rf {scratch}' EXIT\n\
         trap 'helm_exit 130; rm -rf {scratch}; exit 130' INT\n\
         trap 'helm_exit 129; rm -rf {scratch}; exit 129' HUP\n\
         trap 'helm_exit 143; rm -rf {scratch}; exit 143' TERM\n\
         cd {dir} || {{ helm_exit 1; exit 1; }}\n\
         clear 2>/dev/null\n\
         printf '\\033[1m%s\\033[0m\\n\\n' {title}\n\
         cat {body}\n\
         printf '\\n\\n'\n\
         {run}\n\
         rc=$?\n\
         helm_exit \"$rc\"\n\
         printf '\\n\\033[2m[Helm: exited with status %s; %s gets the result]\\033[0m\\n' \"$rc\" {who}\n\
         rm -rf {scratch}\n\
         trap - EXIT INT HUP TERM\n\
         exec \"${{SHELL:-/bin/zsh}}\" -l\n",
        who = sh_quote(from),
    )
}

/// How Run opens a `.command` file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Opener {
    /// The system's default app for `.command` files (`open <file>`): the user's default terminal.
    Default,
    /// An app named by `HELM_TERMINAL` (`open -a <app> <file>`).
    App(String),
}

/// The [`Opener`] for a `HELM_TERMINAL` value: a non-blank one names the app, else the default.
pub fn opener_from(helm_terminal: Option<&str>) -> Opener {
    match helm_terminal.map(str::trim).filter(|v| !v.is_empty()) {
        Some(app) => Opener::App(app.to_string()),
        None => Opener::Default,
    }
}

/// The [`Opener`] this process uses (`HELM_TERMINAL`, else the default terminal).
pub fn opener() -> Opener {
    opener_from(std::env::var("HELM_TERMINAL").ok().as_deref())
}

/// The arguments of `/usr/bin/open` that open `path` with `opener`.
pub fn open_args(opener: &Opener, path: &Path) -> Vec<std::ffi::OsString> {
    let mut args = Vec::new();
    if let Opener::App(app) = opener {
        args.push("-a".into());
        args.push(app.into());
    }
    args.push(path.into());
    args
}

/// What the UI calls the terminal when nothing better is known.
pub const FALLBACK_NAME: &str = "your terminal";

/// The name to show for an app bundle at `app`: its file name without `.app`, and without a
/// trailing " Launcher" ("Rex Launcher" is the applet that runs scripts in Rex, so "Rex").
pub fn app_display_name(app: &Path) -> Option<String> {
    let stem = app.file_stem()?.to_str()?.trim();
    let name = stem.strip_suffix(" Launcher").map(str::trim).filter(|n| !n.is_empty()).unwrap_or(stem);
    (!name.is_empty()).then(|| name.to_string())
}

/// The terminal's name for `opener`: the `HELM_TERMINAL` app as written, else the display name of
/// `default_app` (the default handler of `.command` files), else "your terminal".
pub fn name_for(opener: &Opener, default_app: Option<&Path>) -> String {
    match opener {
        Opener::App(app) => app.clone(),
        Opener::Default => default_app.and_then(app_display_name).unwrap_or_else(|| FALLBACK_NAME.into()),
    }
}

/// The app macOS opens `.command` files with (LaunchServices), cached for a few seconds since the
/// UI asks on every frame. None off macOS, when no handler is set, and in headless runs (snaps
/// stay the same on every machine).
fn default_terminal_app() -> Option<PathBuf> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static CACHE: Mutex<Option<(Instant, Option<PathBuf>)>> = Mutex::new(None);
    if cfg!(test) || rune::tooling::is_headless() {
        return None;
    }
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    match &*cache {
        Some((at, app)) if at.elapsed() < Duration::from_secs(5) => app.clone(),
        _ => {
            let app = launch_services::default_app_for(&std::env::temp_dir().join("helm-terminal-probe.command"));
            *cache = Some((Instant::now(), app.clone()));
            app
        }
    }
}

/// The terminal Run opens, for the UI: `HELM_TERMINAL`, else the default terminal's name ("Rex",
/// "Terminal", "iTerm"), else "your terminal".
pub fn terminal_name() -> String {
    let opener = opener();
    match opener {
        Opener::App(_) => name_for(&opener, None),
        Opener::Default => name_for(&opener, default_terminal_app().as_deref()),
    }
}

/// Opens the executable script at `path` (a `.command` file) in the terminal. The error names the
/// terminal, for the user.
pub fn open_script(path: &Path) -> Result<(), String> {
    match std::process::Command::new("/usr/bin/open").args(open_args(&opener(), path)).status() {
        Ok(st) if st.success() => Ok(()),
        Ok(_) | Err(_) => Err(format!("could not open {}", terminal_name())),
    }
}

#[cfg(target_os = "macos")]
mod launch_services {
    //! NSWorkspace's answer to "which app opens this file", through objc2's safe bindings.
    use std::path::{Path, PathBuf};

    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    /// The path of the app `open <file>` would use for `file`. LaunchServices answers only for a
    /// file that exists, so an empty one is created when missing (its extension decides).
    pub fn default_app_for(file: &Path) -> Option<PathBuf> {
        if !file.exists() {
            std::fs::write(file, "").ok()?;
        }
        let url = NSURL::fileURLWithPath(&NSString::from_str(file.to_str()?));
        let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&url)?;
        Some(PathBuf::from(app.path()?.to_string()))
    }
}

#[cfg(not(target_os = "macos"))]
mod launch_services {
    pub fn default_app_for(_file: &std::path::Path) -> Option<std::path::PathBuf> {
        None
    }
}

/// The directory a command runs in: `project_dir` when it is a directory, else `$HOME`.
pub fn working_dir(project_dir: Option<&str>, home: Option<&Path>) -> PathBuf {
    let expand = |p: &str| match (p.strip_prefix("~/"), home) {
        (Some(rest), Some(h)) => h.join(rest),
        _ if p == "~" => home.map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from(p)),
        _ => PathBuf::from(p),
    };
    project_dir.map(expand).filter(|p| p.is_dir()).or_else(|| home.map(Path::to_path_buf)).unwrap_or_else(|| PathBuf::from("/"))
}

pub fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Writes the scripts into a fresh private directory and returns the `.command` file's path.
pub fn prepare(cmd: &Command, project_dir: Option<&str>, from: &str, temp: &Path) -> std::io::Result<PathBuf> {
    prepare_with(cmd, project_dir, temp, |dir, shown, body, scratch| wrapper_script(dir, shown, body, scratch, cmd.interpreter, from))
}

/// [`prepare`] for a proposed command the user accepted: the wrapper runs it at once and reports
/// to `to` (see [`accepted_wrapper_script`]).
pub fn prepare_accepted(cmd: &Command, cwd: &str, from: &str, to: &Report<'_>, temp: &Path) -> std::io::Result<PathBuf> {
    prepare_with(cmd, Some(cwd), temp, |dir, shown, body, scratch| accepted_wrapper_script(dir, shown, body, scratch, cmd.interpreter, from, to))
}

fn prepare_with(
    cmd: &Command,
    project_dir: Option<&str>,
    temp: &Path,
    wrapper: impl FnOnce(&Path, &str, &Path, &Path) -> String,
) -> std::io::Result<PathBuf> {
    let home = home();
    let dir = working_dir(project_dir, home.as_deref());
    let (scratch, body) = write_body(cmd, temp)?;
    let text = wrapper(&dir, &tilde(&dir, home.as_deref()), &body, &scratch);
    write_private(&scratch, "run.command", 0o700, &text)
}

/// Writes `cmd`'s script into a fresh private directory under `temp` (`0700`, the script `0600`)
/// and returns (the directory, the script). The caller removes the directory when the run ends.
pub fn write_body(cmd: &Command, temp: &Path) -> std::io::Result<(PathBuf, PathBuf)> {
    use std::os::unix::fs::DirBuilderExt;
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let scratch = temp.join(format!("helm-run-{}-{stamp}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::DirBuilder::new().mode(0o700).create(&scratch)?;
    let mut script = cmd.script.clone();
    if !script.ends_with('\n') {
        script.push('\n');
    }
    let body = write_private(&scratch, "command.sh", 0o600, &script)?;
    Ok((scratch, body))
}

fn write_private(dir: &Path, name: &str, mode: u32, text: &str) -> std::io::Result<PathBuf> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let path = dir.join(name);
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&path)?;
    f.write_all(text.as_bytes())?;
    Ok(path)
}

/// Opens `cmd` in the terminal (see the module docs). The error is for the user.
pub fn open_in_terminal(cmd: &Command, project_dir: Option<&str>, from: &str) -> Result<(), String> {
    let path = prepare(cmd, project_dir, from, &std::env::temp_dir()).map_err(|e| format!("could not write the command's script: {e}"))?;
    open_prepared(&path)
}

/// Opens an accepted proposed command in the terminal, where it runs at once (see the module docs).
pub fn open_accepted_in_terminal(cmd: &Command, cwd: &str, from: &str, to: &Report<'_>) -> Result<(), String> {
    let path = prepare_accepted(cmd, cwd, from, to, &std::env::temp_dir()).map_err(|e| format!("could not write the command's script: {e}"))?;
    open_prepared(&path)
}

fn open_prepared(path: &Path) -> Result<(), String> {
    open_script(path).map_err(|e| {
        let _ = path.parent().map(std::fs::remove_dir_all);
        format!("{e}; use Copy and run the command in a terminal")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_shell_fences_get_a_button() {
        for lang in ["sh", "bash", "zsh", "shell", "console", "Bash", " SH "] {
            assert!(command_of(Some(lang), "ls").is_some(), "{lang}");
        }
        for lang in [None, Some(""), Some("ts"), Some("rust"), Some("diff"), Some("fish"), Some("text"), Some("json")] {
            assert_eq!(command_of(lang, "ls"), None, "{lang:?}");
        }
        assert_eq!(command_of(Some("sh"), "  \n\n"), None);
        assert_eq!(command_of(Some("console"), "$ \n"), None);
    }

    #[test]
    fn the_tag_picks_the_interpreter() {
        let i = |lang| command_of(Some(lang), "ls").unwrap().interpreter;
        assert_eq!((i("sh"), i("bash"), i("zsh"), i("shell"), i("console")), ("sh", "bash", "zsh", "zsh", "zsh"));
    }

    #[test]
    fn console_keeps_prompted_lines_and_their_continuations() {
        let src = "$ cd app\n$ cargo test \\\n    --release\nrunning 3 tests\ntest ok\n$ echo done";
        assert_eq!(command_of(Some("console"), src).unwrap().script, "cd app\ncargo test \\\n    --release\necho done");
        // No prompts at all: the whole block is the command.
        assert_eq!(strip_prompts("mise run app:install", true), "mise run app:install");
        assert_eq!(strip_prompts("  $ ls -la", true), "ls -la");
    }

    #[test]
    fn other_shells_strip_prompts_only_when_every_line_has_one() {
        assert_eq!(strip_prompts("$ npm ci\n\n$ npm test", false), "npm ci\nnpm test");
        // A `$` inside a script is not a prompt.
        let script = "for f in *.md; do\n  echo $f\ndone\n$ not-a-prompt";
        assert_eq!(strip_prompts(script, false), script);
        let typical = "CI=true CLOUDFLARE_API_TOKEN=$(security find-generic-password -s x -w) mise run infra:deploy";
        assert_eq!(command_of(Some("sh"), typical).unwrap().script, typical);
    }

    #[test]
    fn quoting_survives_quotes_and_spaces() {
        assert_eq!(sh_quote("plain"), "'plain'");
        assert_eq!(sh_quote("it's a dir"), r"'it'\''s a dir'");
        assert_eq!(sh_quote("$(rm -rf ~) `x` \"y\""), "'$(rm -rf ~) `x` \"y\"'");
    }

    #[test]
    fn the_wrapper_waits_for_return_and_never_inlines_the_command() {
        let w = wrapper_script(Path::new("/p/it's here"), "~/it's here", Path::new("/t/s/command.sh"), Path::new("/t/s"), "bash", "Board");
        assert!(w.starts_with("#!/bin/sh\n"));
        assert!(w.contains(r"cd '/p/it'\''s here' || exit 1"));
        assert!(w.contains(r"'Helm: a command from Board, to run in ~/it'\''s here:'"));
        let read = w.find("read -r _ || exit 1").unwrap();
        let run = w.find("bash '/t/s/command.sh'").unwrap();
        assert!(read < run, "runs only after Return");
        assert!(w.contains("exec \"${SHELL:-/bin/zsh}\" -l\n"));
    }

    #[test]
    fn prepare_writes_the_script_verbatim() {
        let temp = std::env::temp_dir().join(format!("helm-run-test-{}", std::process::id()));
        std::fs::create_dir_all(&temp).unwrap();
        let cmd = command_of(Some("sh"), "echo \"it's $HOME\" 'a'\\''b'\nexit 3").unwrap();
        let wrapper = prepare(&cmd, Some("/definitely/not/here"), "Helm", &temp).unwrap();
        let scratch = wrapper.parent().unwrap();
        assert_eq!(std::fs::read_to_string(scratch.join("command.sh")).unwrap(), format!("{}\n", cmd.script));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&wrapper).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(scratch).unwrap().permissions().mode() & 0o777, 0o700);
        // A missing project directory falls back to $HOME.
        let text = std::fs::read_to_string(&wrapper).unwrap();
        assert!(!text.contains("/definitely/not/here"));
        std::fs::remove_dir_all(&temp).unwrap();
    }

    /// Runs a prepared `.command` with `input` on stdin; returns its output and whether the
    /// scratch directory is gone.
    fn run_wrapper(cmd: &Command, dir: &Path, input: &str) -> (String, bool) {
        use std::io::Write;
        let temp = std::env::temp_dir().join(format!("helm-run-exec-{}-{}", std::process::id(), input.len()));
        std::fs::create_dir_all(&temp).unwrap();
        let wrapper = prepare(cmd, Some(&dir.display().to_string()), "Ops", &temp).unwrap();
        let scratch = wrapper.parent().unwrap().to_path_buf();
        let mut child = std::process::Command::new(&wrapper)
            .env("SHELL", "/usr/bin/true")
            .env_remove("TERM")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        let gone = !scratch.exists();
        std::fs::remove_dir_all(&temp).unwrap();
        (String::from_utf8_lossy(&out.stdout).into_owned(), gone)
    }

    #[test]
    fn the_wrapper_runs_the_block_as_one_script_after_return() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let cmd = command_of(Some("sh"), "X='it'\\''s'\ncd ..\necho \"x=$X pwd=$(pwd)\"\nexit 3").unwrap();
        let (out, gone) = run_wrapper(&cmd, &dir, "\n");
        assert!(out.contains("Press Return to run it"), "{out}");
        assert!(out.contains(&format!("x=it's pwd={}", dir.parent().unwrap().display())), "{out}");
        assert!(out.contains("exited with status 3"), "{out}");
        assert!(gone);
    }

    /// Runs an accepted proposed command's `.command` (stdin closed: nothing to press); returns
    /// its output, the exit status the wrapper wrote, the transcript if any, and whether the
    /// scratch directory is gone.
    fn run_accepted(script: &str, dir: &Path, share_output: bool, tag: &str) -> (String, Option<String>, Option<String>, bool) {
        let temp = std::env::temp_dir().join(format!("helm-run-accepted-{}-{tag}", std::process::id()));
        let result = temp.join("result");
        std::fs::create_dir_all(&result).unwrap();
        let cmd = Command { script: script.to_string(), interpreter: "sh" };
        let wrapper = prepare_accepted(&cmd, &dir.display().to_string(), "Ops", &Report { result: &result, share_output }, &temp).unwrap();
        let scratch = wrapper.parent().unwrap().to_path_buf();
        let out = std::process::Command::new(&wrapper)
            .env("SHELL", "/usr/bin/true")
            .env_remove("TERM")
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        let read = |name: &str| std::fs::read_to_string(result.join(name)).ok();
        let (exit, log) = (read("exit"), read("output.log"));
        let gone = !scratch.exists();
        std::fs::remove_dir_all(&temp).unwrap();
        (String::from_utf8_lossy(&out.stdout).into_owned(), exit, log, gone)
    }

    #[test]
    fn an_accepted_command_runs_at_once_and_writes_its_exit_status() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let (out, exit, log, gone) = run_accepted("echo \"in $(pwd)\"\nexit 3", &dir, false, "plain");
        assert!(!out.contains("Press Return"), "{out}");
        assert!(out.contains(&format!("in {}", dir.display())), "{out}");
        assert!(out.contains("exited with status 3"), "{out}");
        assert_eq!(exit.as_deref(), Some("3\n"));
        // Output not shared: no transcript is written.
        assert_eq!(log, None);
        assert!(gone);
    }

    #[test]
    fn an_accepted_command_with_shared_output_leaves_a_transcript() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let (_, exit, log, gone) = run_accepted("echo HELLO-FROM-RUN\necho oops >&2", &dir, true, "shared");
        assert_eq!(exit.as_deref(), Some("0\n"));
        let log = log.expect("script(1) writes output.log");
        assert!(log.contains("HELLO-FROM-RUN") && log.contains("oops"), "{log}");
        assert!(gone);
        let (_, exit, _, _) = run_accepted("exit 7", &dir, true, "shared-fail");
        assert_eq!(exit.as_deref(), Some("7\n"), "script(1) passes the status through");
    }

    #[test]
    fn the_accepted_wrapper_never_inlines_the_command_and_quotes_paths() {
        let to = Report { result: Path::new("/r/it's"), share_output: true };
        let w = accepted_wrapper_script(
            Path::new("/p/it's here"),
            "~/it's here",
            Path::new("/t/s/command.sh"),
            Path::new("/t/s"),
            "bash",
            "Ops's crew thread",
            &to,
        );
        assert!(w.starts_with("#!/bin/sh\n"));
        assert!(w.contains(r"result='/r/it'\''s'"), "{w}");
        assert!(w.contains(r"cd '/p/it'\''s here'"), "{w}");
        assert!(w.contains("script -q \"$result/output.log\" bash '/t/s/command.sh'\n"), "{w}");
        assert!(!w.lines().any(|l| l.trim_start().starts_with("read ")), "no prompt before running: {w}");
        assert!(w.contains("exec \"${SHELL:-/bin/zsh}\" -l\n"));
    }

    #[test]
    fn the_wrapper_runs_nothing_without_return() {
        let dir = std::env::temp_dir();
        let cmd = command_of(Some("sh"), "echo RAN-IT").unwrap();
        let (out, gone) = run_wrapper(&cmd, &dir, "");
        // The command is shown (cat), never run.
        assert_eq!(out.matches("RAN-IT").count(), 1, "{out}");
        assert!(!out.contains("exited with status"), "{out}");
        assert!(gone);
    }

    #[test]
    fn without_helm_terminal_open_uses_the_default_handler() {
        let path = Path::new("/t/s/run.command");
        for unset in [None, Some(""), Some("  ")] {
            assert_eq!(opener_from(unset), Opener::Default, "{unset:?}");
        }
        assert_eq!(open_args(&Opener::Default, path), vec![std::ffi::OsString::from("/t/s/run.command")]);
        assert_eq!(opener_from(Some(" iTerm ")), Opener::App("iTerm".into()));
        let args: Vec<_> = open_args(&opener_from(Some("iTerm")), path).into_iter().map(|a| a.into_string().unwrap()).collect();
        assert_eq!(args, ["-a", "iTerm", "/t/s/run.command"]);
    }

    #[test]
    fn the_terminal_is_named_after_the_override_or_the_default_app() {
        let rex = Path::new("/Users/me/Applications/Rex Launcher.app");
        let term = Path::new("/System/Applications/Utilities/Terminal.app");
        assert_eq!(name_for(&Opener::Default, Some(rex)), "Rex");
        assert_eq!(name_for(&Opener::Default, Some(term)), "Terminal");
        assert_eq!(name_for(&Opener::Default, Some(Path::new("/Applications/iTerm.app"))), "iTerm");
        assert_eq!(name_for(&Opener::Default, None), "your terminal");
        assert_eq!(name_for(&Opener::Default, Some(Path::new("/"))), "your terminal");
        assert_eq!(app_display_name(Path::new("/Applications/Launcher.app")).as_deref(), Some("Launcher"));
        // HELM_TERMINAL wins, named as written.
        assert_eq!(name_for(&Opener::App("Ghostty".into()), Some(rex)), "Ghostty");
    }

    /// Opens a real terminal (the default one, or `HELM_TERMINAL`) on an accepted command and
    /// waits for the exit status it reports: `cargo test real_terminal -- --ignored`. Close the
    /// window it leaves open afterwards.
    #[test]
    #[ignore = "opens a terminal window"]
    fn real_terminal_runs_an_accepted_command_and_reports() {
        let result = std::env::temp_dir().join(format!("helm-run-real-{}", std::process::id()));
        std::fs::create_dir_all(&result).unwrap();
        let cmd = Command { script: "echo helm-run-test; exit 0".into(), interpreter: "sh" };
        open_accepted_in_terminal(&cmd, "/tmp", "helm-run-test", &Report { result: &result, share_output: true }).unwrap();
        let exit = result.join("exit");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !exit.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        let status = std::fs::read_to_string(&exit).expect("the wrapper wrote its exit status");
        let log = std::fs::read_to_string(result.join("output.log")).unwrap_or_default();
        std::fs::remove_dir_all(&result).unwrap();
        assert_eq!(status, "0\n");
        assert!(log.contains("helm-run-test"), "{log}");
    }

    /// Opens a real terminal on a Run-button command, which waits for Return there:
    /// `cargo test real_terminal -- --ignored`. Close the window afterwards.
    #[test]
    #[ignore = "opens a terminal window"]
    fn real_terminal_shows_a_run_button_command() {
        let cmd = Command { script: "echo helm-run-test; exit 0".into(), interpreter: "sh" };
        open_in_terminal(&cmd, Some("/tmp"), "helm-run-test").unwrap();
    }

    #[test]
    fn the_script_is_an_executable_dot_command_file() {
        let temp = std::env::temp_dir().join(format!("helm-run-kind-{}", std::process::id()));
        std::fs::create_dir_all(&temp).unwrap();
        let wrapper = prepare(&command_of(Some("sh"), "true").unwrap(), None, "Helm", &temp).unwrap();
        // `.command` is what LaunchServices maps to com.apple.terminal.shell-script, the type a
        // default terminal (Terminal.app, Rex Launcher) claims; the handler executes the file.
        assert_eq!(wrapper.extension().and_then(|e| e.to_str()), Some("command"));
        assert!(std::fs::read_to_string(&wrapper).unwrap().starts_with("#!/bin/sh\n"));
        std::fs::remove_dir_all(&temp).unwrap();
    }

    #[test]
    fn working_dir_expands_tilde_and_falls_back_to_home() {
        let tmp = std::env::temp_dir();
        let home = tmp.parent().unwrap();
        assert_eq!(working_dir(Some(&tmp.display().to_string()), Some(home)), tmp);
        assert_eq!(working_dir(None, Some(home)), home);
        assert_eq!(working_dir(Some("/no/such/dir"), Some(home)), home);
        let name = tmp.file_name().unwrap().to_str().unwrap();
        assert_eq!(working_dir(Some(&format!("~/{name}")), Some(home)), tmp);
        assert_eq!(tilde(&home.join("code/x"), Some(home)), "~/code/x");
        assert_eq!(tilde(home, Some(home)), "~");
        assert_eq!(tilde(Path::new("/opt"), Some(home)), "/opt");
    }
}
