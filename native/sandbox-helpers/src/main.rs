//! `mousse-sandbox-relay`: the first program of a bot's sandboxed command on Linux when its network is the public web
//! (`src/mms/bots/sandbox/mousseRunner.ts`). The command runs in a network namespace of its own, which has nothing but
//! its own loopback, so it can't reach Mousse's public-web proxy on this computer's loopback. Mousse binds the proxy's
//! Unix socket into the sandbox instead, and this program, already inside:
//!
//! 1. checks that the proxy answers on that socket, so a command never starts without the network it was given;
//! 2. listens on `127.0.0.1:<port>` of the sandbox's loopback and relays every connection, byte for byte, to the socket;
//! 3. runs the command (inheriting its input, output and environment, which name the port as the proxy) and exits with
//!    its exit code, or 128 plus the signal that ended it.
//!
//! It reads nothing that goes through and decides nothing: the proxy on the other end does. When it can't start the
//! command it prints a line beginning `mousse-sandbox-relay: ` and exits 125, so Mousse tells a sandbox that couldn't
//! start from the command's own failure.
//!
//!   mousse-sandbox-relay --listen <port> --socket <path> -- <program> [<argument>...]

/// The exit code of a command that never started.
const NOT_STARTED: i32 = 125;

#[cfg(not(unix))]
fn main() {
    eprintln!("mousse-sandbox-relay: runs on Linux only");
    std::process::exit(NOT_STARTED);
}

#[cfg(unix)]
fn main() {
    std::process::exit(relay::run(std::env::args_os().skip(1).collect()));
}

#[cfg(unix)]
mod relay {
    use super::NOT_STARTED;
    use std::ffi::OsString;
    use std::io::{self, Read, Write};
    use std::net::{Ipv4Addr, Shutdown, SocketAddrV4, TcpListener, TcpStream};
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::ExitStatusExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::thread;
    use std::time::Duration;

    struct Args {
        port: u16,
        socket: PathBuf,
        command: Vec<OsString>,
    }

    fn parse(args: Vec<OsString>) -> Result<Args, String> {
        let mut port = None;
        let mut socket = None;
        let mut rest = args.into_iter();
        loop {
            let Some(flag) = rest.next() else {
                return Err("no command after --".into());
            };
            match flag.to_str() {
                Some("--listen") => {
                    let value = rest.next().and_then(|value| value.into_string().ok()).ok_or("--listen needs a port")?;
                    port = Some(value.parse::<u16>().ok().filter(|port| *port > 0).ok_or("--listen needs a port")?);
                }
                Some("--socket") => socket = Some(PathBuf::from(rest.next().ok_or("--socket needs a path")?)),
                Some("--") => break,
                _ => return Err(format!("unknown argument {}", flag.to_string_lossy())),
            }
        }
        let command: Vec<OsString> = rest.collect();
        if command.is_empty() {
            return Err("no command after --".into());
        }
        Ok(Args { port: port.ok_or("--listen is required")?, socket: socket.ok_or("--socket is required")?, command })
    }

    fn not_started(message: &str) -> i32 {
        eprintln!("mousse-sandbox-relay: {message}");
        NOT_STARTED
    }

    pub fn run(args: Vec<OsString>) -> i32 {
        let args = match parse(args) {
            Ok(args) => args,
            Err(message) => return not_started(&message),
        };
        // The proxy answers, or nothing runs.
        if let Err(error) = UnixStream::connect(&args.socket) {
            return not_started(&format!("can't reach Mousse's network proxy at {}: {error}", args.socket.display()));
        }
        let listener = match TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, args.port)) {
            Ok(listener) => listener,
            Err(error) => return not_started(&format!("can't listen on 127.0.0.1:{}: {error}", args.port)),
        };
        let socket = args.socket.clone();
        if thread::Builder::new().spawn(move || accept(listener, socket)).is_err() {
            return not_started("can't start its listener");
        }
        let mut child = match Command::new(&args.command[0]).args(&args.command[1..]).spawn() {
            Ok(child) => child,
            Err(error) => return not_started(&format!("can't start {}: {error}", args.command[0].to_string_lossy())),
        };
        match child.wait() {
            Ok(status) => status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
            Err(error) => {
                eprintln!("mousse-sandbox-relay: lost the command: {error}");
                1
            }
        }
    }

    fn accept(listener: TcpListener, socket: PathBuf) {
        for stream in listener.incoming() {
            match stream {
                Ok(client) => {
                    let socket = socket.clone();
                    // No thread to spare (the command opened too many connections at once): this one is closed, and the
                    // relay and the command carry on.
                    let _ = thread::Builder::new().spawn(move || connect(client, &socket));
                }
                // Out of files or memory for a moment: try again shortly rather than spin.
                Err(_) => thread::sleep(Duration::from_millis(50)),
            }
        }
    }

    /// One connection: to the proxy's socket, both ways until each side ends.
    fn connect(client: TcpStream, socket: &Path) {
        let Ok(upstream) = UnixStream::connect(socket) else {
            return;
        };
        let (Ok(client_reader), Ok(upstream_writer)) = (client.try_clone(), upstream.try_clone()) else {
            return;
        };
        let Ok(out) = thread::Builder::new().spawn(move || pump(client_reader, upstream_writer, |stream: &UnixStream| stream.shutdown(Shutdown::Write))) else {
            return;
        };
        pump(upstream, client, |stream: &TcpStream| stream.shutdown(Shutdown::Write));
        let _ = out.join();
    }

    fn pump<R: Read, W: Write>(mut from: R, mut to: W, close: impl FnOnce(&W) -> io::Result<()>) {
        let _ = io::copy(&mut from, &mut to);
        let _ = close(&to);
    }
}
