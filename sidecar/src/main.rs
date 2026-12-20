//! `helm-iroh`: Helm's data plane between the user's machines (docs/DESIGN.md "Machine-to-machine
//! transfer"). helmd spawns it and talks to it over stdio, one JSON object per line; helmd owns
//! everything else (offers, policy, where files land), so this binary stays dumb.
//!
//! - Identity: an ed25519 secret key in `<dir>/secret.key` (created on first start, mode 0600); its
//!   public half is the node id helmd publishes in `machines/<id>.json`.
//! - Store: an iroh-blobs file store in `<dir>/blobs/` (BLAKE3, verified, resumable).
//! - Serving: only to node ids on the allowlist helmd sets (`allow`); every other connection is
//!   refused before a request is read. Pushes are disabled: peers can only read.
//!
//! Requests: `{"id":1,"op":"import","path":…}`, `{"id":2,"op":"fetch","nodeId":…,"hash":…,
//! "format":"raw"|"hashseq","dest":…,"addrs"?:["ip:port"]}`, `{"id":3,"op":"status"}`,
//! `{"id":4,"op":"allow","nodeIds":[…]}`. Replies: `{"id":1,"ok":true,…}` or
//! `{"id":1,"ok":false,"error":"…"}`. Unprompted lines: `{"event":"ready","nodeId":…,"addrs":[…]}`
//! once the endpoint is bound, `{"event":"progress","id":2,"bytes":…}` while a fetch runs.
//!
//! Flags: `--dir <path>` (required), `--local` (no relays, no address lookup: loopback tests).

use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Component, Path, PathBuf},
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail};
use futures_lite::StreamExt;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, SecretKey, endpoint::presets, protocol::Router};
use iroh_blobs::{
    BlobFormat, BlobsProtocol, Hash, HashAndFormat,
    api::{Store, remote::GetProgressItem},
    format::collection::Collection,
    provider::events::{AbortReason, ConnectMode, EventMask, EventSender, ProviderMessage},
    store::fs::FsStore,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};

type Allowlist = Arc<RwLock<HashSet<EndpointId>>>;

struct Node {
    store: Store,
    router: Router,
    allowed: Allowlist,
    out: mpsc::UnboundedSender<Value>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut dir: Option<PathBuf> = None;
    let mut local = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--dir" => dir = args.next().map(PathBuf::from),
            "--local" => local = true,
            "--version" => {
                println!("helm-iroh {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            other => bail!("unknown argument {other}"),
        }
    }
    let dir = dir.context("usage: helm-iroh --dir <path> [--local]")?;
    std::fs::create_dir_all(&dir)?;

    let (out, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = out_rx.recv().await {
            let mut text = line.to_string();
            text.push('\n');
            if stdout.write_all(text.as_bytes()).await.is_err() {
                break;
            }
            let _ = stdout.flush().await;
        }
    });

    let node = match start(&dir, local, out.clone()).await {
        Ok(node) => Arc::new(node),
        Err(e) => {
            out.send(json!({ "event": "error", "error": format!("{e:#}") })).ok();
            drop(out);
            writer.await.ok();
            return Err(e);
        }
    };
    out.send(json!({ "event": "ready", "nodeId": node.router.endpoint().id().to_string(), "addrs": addrs(&node) }))
        .ok();

    // Requests run concurrently (a long fetch must not hold up `status`); stdin closing means helmd went away.
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        let node = node.clone();
        tokio::spawn(async move {
            let request: Value = match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(e) => {
                    node.out.send(json!({ "ok": false, "error": format!("bad request: {e}") })).ok();
                    return;
                }
            };
            let id = request.get("id").cloned().unwrap_or(Value::Null);
            let reply = match handle(&node, &id, &request).await {
                Ok(Value::Object(mut fields)) => {
                    fields.insert("id".into(), id);
                    fields.insert("ok".into(), Value::Bool(true));
                    Value::Object(fields)
                }
                Ok(_) => json!({ "id": id, "ok": true }),
                Err(e) => json!({ "id": id, "ok": false, "error": format!("{e:#}") }),
            };
            node.out.send(reply).ok();
        });
    }
    node.router.shutdown().await.ok();
    node.store.shutdown().await.ok();
    drop(node);
    drop(out);
    writer.await.ok();
    Ok(())
}

async fn start(dir: &Path, local: bool, out: mpsc::UnboundedSender<Value>) -> Result<Node> {
    let secret = load_or_create_key(&dir.join("secret.key"))?;
    let builder = if local {
        Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled)
    } else {
        Endpoint::builder(presets::N0)
    };
    let endpoint = builder.secret_key(secret).bind().await.context("binding the iroh endpoint")?;
    let fs = FsStore::load(dir.join("blobs")).await.context("opening the blob store")?;
    let store: Store = fs.into();
    let allowed: Allowlist = Arc::new(RwLock::new(HashSet::new()));
    let blobs = BlobsProtocol::new(&store, Some(gate(allowed.clone())));
    let router = Router::builder(endpoint).accept(iroh_blobs::ALPN, blobs).spawn();
    Ok(Node { store, router, allowed, out })
}

/// Refuse every connection whose node id is not on the allowlist; peers may read, never push.
fn gate(allowed: Allowlist) -> EventSender {
    let mask = EventMask { connected: ConnectMode::Intercept, ..EventMask::DEFAULT };
    let (tx, mut rx) = EventSender::channel(32, mask);
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if let ProviderMessage::ClientConnected(msg) = msg {
                let ok = msg.endpoint_id.is_some_and(|id| allowed.read().map(|a| a.contains(&id)).unwrap_or(false));
                msg.tx.send(if ok { Ok(()) } else { Err(AbortReason::Permission) }).await.ok();
            }
        }
    });
    tx
}

fn load_or_create_key(path: &Path) -> Result<SecretKey> {
    if let Ok(text) = std::fs::read_to_string(path) {
        let bytes = from_hex(text.trim()).context("secret.key is not 64 hex digits")?;
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let key = SecretKey::generate();
    let tmp = path.with_extension("tmp");
    write_private(&tmp, &to_hex(&key.to_bytes()))?;
    std::fs::rename(&tmp, path)?;
    Ok(key)
}

#[cfg(unix)]
fn write_private(path: &Path, text: &str) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    f.write_all(text.as_bytes())?;
    f.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private(path: &Path, text: &str) -> Result<()> {
    std::fs::write(path, text)?;
    Ok(())
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn from_hex(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// The endpoint's direct addresses, unspecified ones (`0.0.0.0`) as loopback: a hint for peers
/// on the same host (tests); peers elsewhere find each other through relays and address lookup.
fn addrs(node: &Node) -> Vec<String> {
    node.router
        .endpoint()
        .bound_sockets()
        .into_iter()
        .map(|s| match s.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() => SocketAddr::new(Ipv4Addr::LOCALHOST.into(), s.port()),
            IpAddr::V6(ip) if ip.is_unspecified() => SocketAddr::new(Ipv6Addr::LOCALHOST.into(), s.port()),
            _ => s,
        })
        .map(|s| s.to_string())
        .collect()
}

fn str_field<'a>(request: &'a Value, name: &str) -> Result<&'a str> {
    request.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("missing \"{name}\""))
}

async fn handle(node: &Node, id: &Value, request: &Value) -> Result<Value> {
    match str_field(request, "op")? {
        "status" => {
            let allowed: Vec<String> =
                node.allowed.read().map_err(|_| anyhow!("lock"))?.iter().map(|id| id.to_string()).collect();
            Ok(json!({
                "nodeId": node.router.endpoint().id().to_string(),
                "addrs": addrs(node),
                "allowed": allowed,
                "version": env!("CARGO_PKG_VERSION"),
            }))
        }
        "allow" => {
            let ids = request.get("nodeIds").and_then(Value::as_array).ok_or_else(|| anyhow!("missing \"nodeIds\""))?;
            let mut set = HashSet::new();
            for v in ids {
                let s = v.as_str().ok_or_else(|| anyhow!("node ids are strings"))?;
                set.insert(s.parse::<EndpointId>().map_err(|e| anyhow!("bad node id {s}: {e}"))?);
            }
            let count = set.len();
            *node.allowed.write().map_err(|_| anyhow!("lock"))? = set;
            Ok(json!({ "allowed": count }))
        }
        "import" => import(node, Path::new(str_field(request, "path")?)).await,
        "fetch" => fetch(node, id, request).await,
        other => bail!("unknown op {other}"),
    }
}

/// Tag a root so it stays in the store (named by its hash: importing the same content again is a no-op).
async fn keep(store: &Store, content: HashAndFormat) -> Result<()> {
    store.tags().set(format!("helm/{}", content.hash), content).await?;
    Ok(())
}

/// A file becomes one raw blob; a directory a collection (a manifest of its files' hashes).
async fn import(node: &Node, path: &Path) -> Result<Value> {
    let path = std::fs::canonicalize(path).with_context(|| format!("{}", path.display()))?;
    let meta = std::fs::metadata(&path)?;
    if meta.is_file() {
        let tag = node.store.add_path(&path).temp_tag().await?;
        let hash = tag.hash();
        keep(&node.store, HashAndFormat::raw(hash)).await?;
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        return Ok(json!({
            "hash": hash.to_string(), "format": "raw", "size": meta.len(),
            "files": [{ "path": name, "size": meta.len(), "hash": hash.to_string() }],
        }));
    }
    if !meta.is_dir() {
        bail!("{} is neither a file nor a directory", path.display());
    }
    let mut files = Vec::new();
    walk(&path, &path, &mut files)?;
    files.sort();
    let mut entries = Vec::new();
    let mut listed = Vec::new();
    let mut tags = Vec::new();
    let mut total = 0u64;
    for rel in files {
        let full = path.join(&rel);
        let size = std::fs::metadata(&full)?.len();
        let tag = node.store.add_path(&full).temp_tag().await?;
        let hash = tag.hash();
        tags.push(tag);
        total += size;
        entries.push((rel.clone(), hash));
        listed.push(json!({ "path": rel, "size": size, "hash": hash.to_string() }));
    }
    let root = Collection::from_iter(entries).store(&node.store).await?;
    keep(&node.store, root.hash_and_format()).await?;
    drop(tags);
    Ok(json!({ "hash": root.hash().to_string(), "format": "hashseq", "size": total, "files": listed }))
}

/// Regular files under `dir`, as `/`-separated paths relative to `root`. Symlinks and dotfiles
/// named `.DS_Store` are skipped.
fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let path = entry.path();
        if entry.file_name() == ".DS_Store" || kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            walk(root, &path, out)?;
        } else if kind.is_file() {
            let rel = path.strip_prefix(root)?;
            let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
            out.push(parts.join("/"));
        }
    }
    Ok(())
}

/// A collection entry's path, safe to join under the destination (no `..`, no absolute paths).
fn safe_join(dest: &Path, rel: &str) -> Result<PathBuf> {
    let p = Path::new(rel);
    if rel.is_empty() || !p.components().all(|c| matches!(c, Component::Normal(_))) {
        bail!("unsafe path in manifest: {rel}");
    }
    Ok(dest.join(p))
}

/// Download `hash` from `nodeId` (what is already here is not fetched again, so an interrupted
/// fetch resumes), then write it out: a raw blob to the file `dest`, a collection into the
/// directory `dest`.
async fn fetch(node: &Node, id: &Value, request: &Value) -> Result<Value> {
    let peer: EndpointId = str_field(request, "nodeId")?.parse().map_err(|e| anyhow!("bad node id: {e}"))?;
    let hash: Hash = str_field(request, "hash")?.parse().map_err(|e| anyhow!("bad hash: {e}"))?;
    let dest = PathBuf::from(str_field(request, "dest")?);
    let format = match request.get("format").and_then(Value::as_str).unwrap_or("raw") {
        "raw" => BlobFormat::Raw,
        "hashseq" => BlobFormat::HashSeq,
        other => bail!("unknown format {other}"),
    };
    let content = HashAndFormat { hash, format };
    let mut addr = EndpointAddr::new(peer);
    if let Some(list) = request.get("addrs").and_then(Value::as_array) {
        for a in list.iter().filter_map(Value::as_str) {
            if let Ok(sock) = a.parse::<SocketAddr>() {
                addr = addr.with_ip_addr(sock);
            }
        }
    }
    let have = node.store.remote().local(content).await?;
    let mut fetched = 0u64;
    if !have.is_complete() {
        let conn = node
            .router
            .endpoint()
            .connect(addr, iroh_blobs::ALPN)
            .await
            .with_context(|| format!("connecting to {peer}"))?;
        let mut stream = node.store.remote().fetch(conn, content).stream();
        let mut last = Instant::now();
        while let Some(item) = stream.next().await {
            match item {
                GetProgressItem::Progress(bytes) => {
                    if last.elapsed() > Duration::from_millis(500) {
                        last = Instant::now();
                        node.out.send(json!({ "event": "progress", "id": id, "bytes": bytes })).ok();
                    }
                }
                GetProgressItem::Done(stats) => fetched = stats.payload_bytes_read,
                GetProgressItem::Error(e) => bail!("fetching {hash} from {peer}: {e}"),
            }
        }
    }
    keep(&node.store, content).await?;
    let mut files = Vec::new();
    let mut total = 0u64;
    match format {
        BlobFormat::Raw => {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            total = node.store.export(hash, &dest).await?;
            files.push(json!({ "path": dest.file_name().map(|n| n.to_string_lossy().into_owned()), "size": total, "hash": hash.to_string() }));
        }
        BlobFormat::HashSeq => {
            let collection = Collection::load(hash, &node.store).await?;
            std::fs::create_dir_all(&dest)?;
            for (name, child) in collection.iter() {
                let target = safe_join(&dest, name)?;
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let size = node.store.export(*child, &target).await?;
                total += size;
                files.push(json!({ "path": name, "size": size, "hash": child.to_string() }));
            }
        }
    }
    Ok(json!({ "size": total, "fetched": fetched, "files": files }))
}
