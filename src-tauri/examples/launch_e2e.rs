// A manual end-to-end harness for the `chatoss launch` server (NOT a unit
// test, NOT shipped — `cargo run --example launch_e2e`). Starts the REAL
// launch server in this process (the same handle_connection the desktop app
// uses) plus a mock OpenAI SSE upstream, so you can poke the endpoints with
// curl or drive the compiled `chatoss` CLI against it.
//
// If CHATOSS_DATA_DIR is set, the server uses that dir (so a CLI run with the
// same env finds the port file); otherwise it creates a temp dir.

use chat_oss::launch::{read_http_request, spawn_connection, SharedServer};
use std::io::Write;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

fn main() {
    // A mock OpenAI SSE upstream.
    let upstream = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let upstream_port = upstream.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for conn in upstream.incoming() {
            let Ok(mut conn) = conn else { continue };
            let Ok(mut read_half) = conn.try_clone() else { continue };
            let request = read_http_request(&mut read_half).unwrap();
            eprintln!("[mock upstream] {} {}", request.method, request.path);
            conn.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
            conn.write_all(
                b"data: {\"id\":\"1\",\"object\":\"chat.completion.chunk\",\"model\":\"gemma4:12b\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n\
                  data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Mock says hi\"},\"finish_reason\":null}]}\n\n\
                  data: {\"id\":\"1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
            )
            .unwrap();
            let _ = conn.shutdown(std::net::Shutdown::Both);
        }
    });

    let data_dir = match std::env::var("CHATOSS_DATA_DIR") {
        Ok(dir) if !dir.trim().is_empty() => std::path::PathBuf::from(dir),
        _ => std::env::temp_dir().join(format!("chatoss-launch-e2e-{}", std::process::id())),
    };
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::write(
        data_dir.join("launch-ollama-host.json"),
        format!("\"http://127.0.0.1:{upstream_port}\""),
    )
    .unwrap();
    std::fs::write(data_dir.join("launch-default-model.json"), "\"gemma4:12b\"").unwrap();

    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    std::fs::write(data_dir.join("launch-server.json"), format!("{{\"port\":{port}}}")).unwrap();
    let shared = SharedServer {
        data_dir: data_dir.clone(),
        db_path: data_dir.join("chatoss.db"),
        model_override: Arc::new(Mutex::new(None)),
        running: Arc::new(AtomicBool::new(true)),
    };
    let shared2 = shared.clone();
    std::thread::spawn(move || {
        let _ = listener.set_nonblocking(true);
        loop {
            match listener.accept() {
                // 🔴 Through the PRODUCTION spawn_connection, never a hand-rolled
                // thread around handle_connection. The listener above is
                // non-blocking, and on macOS/BSD an accepted socket INHERITS
                // O_NONBLOCK from its listener — the copy this replaced handed
                // such sockets straight to a blocking handler and re-created the
                // "Connection reset by peer" flake the postmortem had fixed in
                // production. spawn_connection clears the flag first.
                Ok((stream, _)) => spawn_connection(stream, shared2.clone()),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                Err(_) => break,
            }
        }
    });

    println!("launch server dir: {}", data_dir.display());
    println!("launch server port: {port}");
    println!("mock upstream port: {upstream_port}");
    println!(
        "try: CHATOSS_DATA_DIR={} <repo>/src-tauri/target/debug/chatoss launch claude",
        data_dir.display()
    );
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3600));
    }
}