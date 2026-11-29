//! Run buttons on the shell commands captains show in Dispatch.
//!
//! A fenced code block tagged `sh`, `bash`, `zsh`, `shell` or `console` gets Copy and Run above
//! it (other languages, untagged fences and inline code get nothing). Run never runs anything in
//! the background: it writes the block to a script in a private temp directory and opens a
//! `.command` file in the user's terminal (`open -a Terminal`, or the app named by
//! `HELM_TERMINAL`, e.g. `iTerm`). That window `cd`s to the captain's project directory (else
//! `$HOME`), shows the command, and waits for Return before it runs it; Ctrl-C cancels. The whole
//! block runs as one script with the interpreter its tag names (`bash` for bash, `sh` for sh,
//! `zsh` otherwise), so multi-line blocks keep their state. Afterwards the window stays on an
//! interactive login shell in that directory.
//!
//! The command text is never put into AppleScript or a shell line: it is a file the interpreter
//! reads, so it needs no escaping. Only paths are quoted (POSIX single quotes) in the wrapper.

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
         # Written by the Helm app for a Run button in Dispatch; removed when it ends.\n\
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

/// The terminal app Run opens: `HELM_TERMINAL` (an app name for `open -a`, e.g. `iTerm`), else
/// Terminal.
pub fn terminal_app() -> String {
    std::env::var("HELM_TERMINAL").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).unwrap_or_else(|| "Terminal".into())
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

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Writes the scripts into a fresh private directory and returns the `.command` file's path.
pub fn prepare(cmd: &Command, project_dir: Option<&str>, from: &str, temp: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let home = home();
    let dir = working_dir(project_dir, home.as_deref());
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let scratch = temp.join(format!("helm-run-{}-{stamp}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::DirBuilder::new().mode(0o700).create(&scratch)?;
    let write = |name: &str, mode: u32, text: &str| -> std::io::Result<PathBuf> {
        use std::io::Write;
        let path = scratch.join(name);
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&path)?;
        f.write_all(text.as_bytes())?;
        Ok(path)
    };
    let mut script = cmd.script.clone();
    if !script.ends_with('\n') {
        script.push('\n');
    }
    let body = write("command.sh", 0o600, &script)?;
    let wrapper = wrapper_script(&dir, &tilde(&dir, home.as_deref()), &body, &scratch, cmd.interpreter, from);
    write("run.command", 0o700, &wrapper)
}

/// Opens `cmd` in the terminal (see the module docs). The error is for the user.
pub fn open_in_terminal(cmd: &Command, project_dir: Option<&str>, from: &str) -> Result<(), String> {
    let app = terminal_app();
    let path = prepare(cmd, project_dir, from, &std::env::temp_dir()).map_err(|e| format!("could not write the command's script: {e}"))?;
    match std::process::Command::new("/usr/bin/open").arg("-a").arg(&app).arg(&path).status() {
        Ok(st) if st.success() => Ok(()),
        Ok(_) | Err(_) => {
            let _ = path.parent().map(std::fs::remove_dir_all);
            Err(format!("could not open {app}; use Copy and run the command in a terminal"))
        }
    }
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
