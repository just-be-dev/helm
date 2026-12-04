//! Spike (helm-68): run a command on a PTY, feed its output to libghostty-vt 1.0.2 (prebuilt
//! static library, bindgen bindings to the stable C ABI), read back the screen grid (cells,
//! styles, cursor), and send keys back through libghostty-vt's key encoder.
//!
//! cargo run --release -- <colors|password|vim|top|ctrlc|resize|bench>

mod vt;

use std::io::{Read, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use vt::{Cell, Vt};

const COLS: u16 = 60;
const ROWS: u16 = 12;

type Writer = Arc<Mutex<Box<dyn Write + Send>>>;

struct Session {
    vt: Vt,
    writer: Writer,
    rx: mpsc::Receiver<Vec<u8>>,
    master: Box<dyn portable_pty::MasterPty + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    bytes: usize,
}

impl Session {
    fn spawn(script: &str) -> Session {
        let pty = native_pty_system()
            .openpty(PtySize {
                rows: ROWS,
                cols: COLS,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("/bin/zsh");
        cmd.args(["-f", "-c", script]);
        cmd.env("TERM", "xterm-256color");
        cmd.cwd("/tmp");
        let child = pty.slave.spawn_command(cmd).unwrap();
        drop(pty.slave);
        let mut reader = pty.master.try_clone_reader().unwrap();
        let writer: Writer = Arc::new(Mutex::new(pty.master.take_writer().unwrap()));
        let (tx, rx) = mpsc::channel();
        // The reader thread. In the app this hands bytes to the UI thread (AppHandle::update):
        // the terminal handle is used from one thread only.
        std::thread::spawn(move || {
            let mut buf = [0u8; 16384];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        // Replies the terminal owes the program (cursor position reports, DA, DECRQM) go back to the PTY.
        let w = writer.clone();
        let vt = Vt::new(
            COLS,
            ROWS,
            10_000,
            Box::new(move |data: &[u8]| {
                let _ = w.lock().unwrap().write_all(data);
            }),
        );
        Session {
            vt,
            writer,
            rx,
            master: pty.master,
            child,
            bytes: 0,
        }
    }

    /// Feeds whatever arrives for `ms` milliseconds.
    fn pump(&mut self, ms: u64) {
        let end = Instant::now() + Duration::from_millis(ms);
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            match self.rx.recv_timeout(left) {
                Ok(b) => {
                    self.bytes += b.len();
                    self.vt.write(&b);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    std::thread::sleep(left);
                    break;
                }
            }
        }
    }

    fn pump_until(&mut self, needle: &str, ms: u64) -> bool {
        let end = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < end {
            self.pump(50);
            if self.vt.text().contains(needle) {
                return true;
            }
        }
        false
    }

    /// Text input (a Rune `Key::Text`) goes to the PTY as is.
    fn type_text(&mut self, s: &str) {
        self.writer.lock().unwrap().write_all(s.as_bytes()).unwrap();
    }

    /// A special key through libghostty-vt's encoder, which follows the terminal's modes
    /// (application cursor keys, kitty keyboard flags) as Ghostty does.
    fn press(&mut self, key: vt::Key, mods: u16) {
        let out = self.vt.encode_key(key, mods, None);
        println!(
            "  [key {key} mods {mods} -> {:?}]",
            String::from_utf8_lossy(&out)
        );
        self.writer.lock().unwrap().write_all(&out).unwrap();
    }

    /// Whether the program turned echo off on the PTY (a password prompt).
    fn echo_off(&self) -> Option<bool> {
        let t = self.master.get_termios()?;
        Some(!t.local_flags.contains(nix::sys::termios::LocalFlags::ECHO))
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        self.master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        self.vt.resize(cols, rows);
    }

    /// The grid as the app would read it to build Rune `GridRow`s.
    fn dump(&mut self, label: &str) {
        println!("== {label} ==");
        let frame = self.vt.frame();
        println!(
            "  screen={} cursor={:?} visible={} password_input={} title={:?} echo_off={:?} scrollback={} default fg={:?} bg={:?}",
            if self.vt.alternate_screen() {
                "alternate"
            } else {
                "primary"
            },
            frame.cursor,
            frame.cursor_visible,
            frame.password_input,
            self.vt.title(),
            self.echo_off(),
            self.vt.scrollback_rows(),
            frame.fg,
            frame.bg,
        );
        for (y, row) in frame.rows.iter().enumerate() {
            let line: String = row
                .iter()
                .map(|c| {
                    if c.text.is_empty() {
                        " "
                    } else {
                        c.text.as_str()
                    }
                })
                .collect();
            let mut runs = Vec::new();
            let mut last = String::new();
            for (x, c) in row.iter().enumerate() {
                let tag = describe(c);
                if tag != last && !tag.is_empty() {
                    runs.push(format!("{x}:{tag}"));
                }
                last = tag;
            }
            let t = line.trim_end();
            if !t.is_empty() || !runs.is_empty() {
                println!("  {y:2}|{t}");
                if !runs.is_empty() {
                    println!("      runs {}", runs.join(", "));
                }
            }
        }
    }

    fn wait(&mut self) -> u32 {
        for _ in 0..100 {
            self.pump(50);
            if let Ok(Some(s)) = self.child.try_wait() {
                self.pump(100);
                return s.exit_code();
            }
        }
        self.child.kill().ok();
        999
    }
}

fn describe(c: &Cell) -> String {
    let mut tag = Vec::new();
    if let Some(f) = c.fg {
        tag.push(format!("fg#{:02x}{:02x}{:02x}", f.0, f.1, f.2));
    }
    if let Some(b) = c.bg {
        tag.push(format!("bg#{:02x}{:02x}{:02x}", b.0, b.1, b.2));
    }
    for (on, name) in [
        (c.bold, "bold"),
        (c.italic, "italic"),
        (c.inverse, "inverse"),
        (c.underline, "underline"),
    ] {
        if on {
            tag.push(name.into());
        }
    }
    if c.width > 1 {
        tag.push("wide".into());
    }
    tag.join(" ")
}

fn main() {
    let which = std::env::args().nth(1).unwrap_or_else(|| "colors".into());
    match which.as_str() {
        "colors" => {
            let mut s = Session::spawn(
                r#"printf '\e[1;31mred bold\e[0m \e[32mgreen\e[0m \e[38;2;255;128;0mtruecolor\e[0m \e[4munder\e[0m \e[7minverse\e[0m\n'; printf 'wide: 日本語 emoji: 🎉 done\n'; printf 'progress 10%%\rprogress 100%%\n'; printf '\e]0;my title\a'; exit 3"#,
            );
            let code = s.wait();
            s.dump("colors");
            println!("exit={code} bytes={}", s.bytes);
        }
        "password" => {
            let mut s = Session::spawn(
                r#"printf 'Password: '; read -s pw; echo; echo "got ${#pw} chars"; read 'name?Name: '; echo "hi $name""#,
            );
            assert!(s.pump_until("Password:", 3000));
            s.pump(150);
            s.dump("at the password prompt");
            s.type_text("hunter2");
            s.press(vt::KEY_ENTER, 0);
            assert!(s.pump_until("Name:", 3000));
            s.pump(150);
            s.dump("at the echoed prompt");
            s.type_text("Ada");
            s.press(vt::KEY_ENTER, 0);
            let code = s.wait();
            s.dump("done");
            println!(
                "exit={code}; screen contains the password: {}",
                s.vt.text().contains("hunter2")
            );
        }
        "vim" => {
            let mut s = Session::spawn(
                "vim -u NONE -N -c 'normal! ihello from vim' /tmp/helm-spike-vim.txt",
            );
            s.pump(1500);
            s.dump("vim (alternate screen)");
            s.press(vt::KEY_ESCAPE, 0);
            s.press(vt::KEY_ARROW_UP, 0);
            s.type_text(":q!");
            s.press(vt::KEY_ENTER, 0);
            let code = s.wait();
            s.dump("after :q!");
            println!("exit={code}");
        }
        "top" => {
            let mut s = Session::spawn("top -l 1 -n 5 -stats pid,command,cpu | head -14");
            let code = s.wait();
            s.dump("top -l 1");
            println!("exit={code} bytes={}", s.bytes);
        }
        "ctrlc" => {
            let mut s = Session::spawn("echo sleeping; sleep 30; echo never");
            assert!(s.pump_until("sleeping", 3000));
            s.press(vt::KEY_C, vt::MODS_CTRL);
            let code = s.wait();
            s.dump("after Ctrl-C");
            println!("exit={code}");
        }
        "resize" => {
            let mut s = Session::spawn(
                r#"trap 'echo "resized to $(tput cols)x$(tput lines)"' WINCH; echo ready; for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.1; done"#,
            );
            assert!(s.pump_until("ready", 3000));
            s.resize(40, 8);
            s.wait();
            s.dump("after resize to 40x8");
        }
        "bench" => {
            let mut s = Session::spawn("seq 1 300000");
            let t = Instant::now();
            s.wait();
            let el = t.elapsed();
            let t2 = Instant::now();
            let f = s.vt.frame();
            println!(
                "bench: {} bytes through pty+vt in {:?}; one full frame read ({} rows) in {:?}; scrollback={}",
                s.bytes,
                el,
                f.rows.len(),
                t2.elapsed(),
                s.vt.scrollback_rows()
            );
            // Raw parser throughput without the PTY.
            let mut v = Vt::new(120, 40, 10_000, Box::new(|_| {}));
            let mut data = Vec::new();
            for i in 0..400_000 {
                data.extend_from_slice(
                    format!("\x1b[3{}mline {i} some text here\x1b[0m\r\n", i % 8).as_bytes(),
                );
            }
            let t3 = Instant::now();
            v.write(&data);
            let el3 = t3.elapsed();
            println!(
                "parser: {:.1} MB in {:?} ({:.0} MB/s)",
                data.len() as f64 / 1e6,
                el3,
                data.len() as f64 / 1e6 / el3.as_secs_f64()
            );
        }
        other => panic!("unknown scenario {other}"),
    }
}
