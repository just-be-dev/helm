//! Unix socket paths that fit. macOS keeps a socket's path in 104 bytes (`sun_path`, with the
//! closing NUL), Linux in 108: a socket under a long directory (a long `$TMPDIR`, a long
//! `HELM_HOME`) fails with "path must be shorter than SUN_LEN". [`path`] keeps `dir/name` when it
//! fits and otherwise moves the socket to `/tmp/helm-<uid>/<hash>.sock`, the hash taken from the
//! path it replaces, so every process asking for the same `dir/name` gets the same socket.
//! `src/store/paths.ts` (`socketPath`) does the same for helmd's socket; keep the two in step.

use std::path::{Path, PathBuf};

/// The longest socket path, in bytes, that binds on macOS (103, plus the NUL) and Linux.
pub const MAX_BYTES: usize = 103;

/// FNV-1a, 64 bits: the same on both sides (`src/store/paths.ts`) without a hashing crate.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// The short directory for sockets whose own place is too long.
pub fn short_dir() -> PathBuf {
    PathBuf::from(format!("/tmp/helm-{}", nix::unistd::getuid()))
}

/// Where the socket `name` in `dir` lives: `dir/name` when that fits in [`MAX_BYTES`], else
/// `/tmp/helm-<uid>/<hash of dir/name>.sock`. Pure: [`ensure_dir`] makes the short directory.
pub fn path(dir: &Path, name: &str) -> PathBuf {
    use std::os::unix::ffi::OsStrExt;
    let full = dir.join(name);
    let bytes = full.as_os_str().as_bytes();
    if bytes.len() <= MAX_BYTES {
        return full;
    }
    short_dir().join(format!("{:016x}.sock", fnv1a(bytes)))
}

/// Makes the directory a socket from [`path`] goes in (before binding it): the short one private
/// (0700) and ours, refusing one another user or a symlink holds.
pub fn ensure_dir(sock: &Path) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let Some(parent) = sock.parent() else { return Ok(()) };
    if parent != short_dir() {
        return Ok(());
    }
    match std::fs::DirBuilder::new().mode(0o700).create(parent) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("could not make {}: {e}", parent.display())),
    }
    let meta = std::fs::symlink_metadata(parent).map_err(|e| format!("could not read {}: {e}", parent.display()))?;
    if !meta.is_dir() || meta.uid() != nix::unistd::getuid().as_raw() {
        return Err(format!("{} is not a directory of this user's", parent.display()));
    }
    if meta.mode() & 0o777 != 0o700 {
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("could not make {} private: {e}", parent.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::ffi::OsStrExt;

    #[test]
    fn a_short_path_stays_where_it_is() {
        let dir = Path::new("/Users/me/.helm/run/commands/abcd1234-0123456789ab");
        assert_eq!(path(dir, "pty.sock"), dir.join("pty.sock"));
    }

    #[test]
    fn a_long_path_moves_to_a_short_stable_one() {
        // A notice run's directory under macOS's `$TMPDIR` with a long key: well over 104 bytes.
        let dir = Path::new(
            "/var/folders/xy/abcdefghijklmnopqrstuvwxyz0000gn/T/helm-notice-runs/notice-0123456789abcdef-pi_mcp_login_platform-1712345678901234567",
        );
        let p = path(dir, "pty.sock");
        assert!(p.as_os_str().as_bytes().len() <= MAX_BYTES, "{}", p.display());
        assert_eq!(p.parent(), Some(short_dir().as_path()));
        assert_eq!(p, path(dir, "pty.sock"), "the same directory gives the same socket");
        assert_ne!(p, path(&dir.join("other"), "pty.sock"));
    }

    #[test]
    fn the_hash_matches_the_typescript_side() {
        // `fnv1a` in src/store/paths.ts gives these too (test/store/paths.test.ts).
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(format!("{:016x}", fnv1a(b"/a/run/helm.sock")), "da67313ed09f2e8e");
    }

    #[test]
    fn the_short_directory_is_private() {
        let sock = path(&Path::new("/x").join("y".repeat(120)), "pty.sock");
        ensure_dir(&sock).unwrap();
        use std::os::unix::fs::MetadataExt;
        assert_eq!(std::fs::metadata(short_dir()).unwrap().mode() & 0o777, 0o700);
    }
}
