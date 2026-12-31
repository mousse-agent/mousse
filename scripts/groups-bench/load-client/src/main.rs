//! The people of a load run. `make` writes their Groups into the files of a server that is not running yet. `run`
//! connects them all to that server, sends on a fixed schedule, checks every copy as it arrives and writes down when it
//! did. It judges no time: scripts/groups-bench/measure.mjs does.
//!
//! Group 0 is the busy one, Group 1 the quiet one, and the others send once at the end. In each, member 0 writes and
//! members 1 to `people` listen.
use spaces_client::{messages::Text, now, pin, Endpoint, Error, LiveEvent, Subscription};
use spaces_core::{
    wire::{messages::Place, Message},
    Command, Id, PublicKey,
};
use spaces_store::{GroupLimits, Service, SoftwareKey};
use std::{
    collections::HashMap,
    fmt::Write as _,
    fs,
    net::SocketAddr,
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering::Relaxed},
        Arc,
    },
    time::Duration,
};
use tokio::{
    runtime::{Builder, Runtime},
    sync::watch,
    time::{sleep, sleep_until, Instant},
};

/// An ordinary session answers 256 requests. A sender opens a new one well before that.
const PER_SESSION: usize = 180;
/// After each hundred messages of the busy Group one listener loses its connection, for this long.
const REJOIN_EVERY: usize = 100;
const AWAY: Duration = Duration::from_millis(80);
/// How long the last copies may take, and how long everybody listens for more after them.
const LAST_COPIES: Duration = Duration::from_secs(40);
const LISTEN_ON: Duration = Duration::from_secs(2);

/// Ends the run at the first thing that is wrong. The bench reports this line.
fn fail(problem: impl std::fmt::Display) -> ! {
    eprintln!("PROBLEM {problem}");
    std::process::exit(1)
}

/// `--name value` pairs.
struct Options(HashMap<String, String>);
impl Options {
    fn text(&self, name: &str) -> &str {
        match self.0.get(name) {
            Some(value) => value,
            None => fail(format!("--{name} is missing")),
        }
    }
    fn number(&self, name: &str) -> usize {
        self.text(name)
            .parse()
            .unwrap_or_else(|_| fail(format!("--{name} is not a number")))
    }
}

#[derive(Clone, Copy)]
struct Group {
    index: usize,
    id: Id,
    channel: Id,
    /// How many messages were there before the run.
    history: usize,
}

/// A made-up device of member `member`. The key is as public as this file.
fn device(group: usize, member: usize) -> SoftwareKey {
    let mut secret = [7; 32];
    secret[24..].copy_from_slice(&((group * 10_000 + member) as u64).to_be_bytes());
    SoftwareKey::from_secret_bytes(&secret).unwrap()
}

fn text(run: &str, group: usize, i: usize) -> String {
    format!("Group {group} message {i}, run {run}. The draft is ready for review. Please send comments by Friday.")
}

fn make(options: &Options) {
    let mut store = Service::open(options.text("data")).unwrap();
    let mut lines = String::new();
    for index in 0..options.number("groups") {
        let owner = device(index, 0);
        let limits = GroupLimits {
            version: 1,
            max_people: 1000,
            max_bytes: 1 << 40,
            read_only: false,
        };
        let made = store
            .create_with_limits(
                owner.public_key(),
                [(index + 1) as u8; 16],
                &format!("Load {index}"),
                "Sender",
                limits,
            )
            .unwrap();
        let session = store.session(made.group, &owner).unwrap();
        for member in 1..=options.number("people") {
            let admit = Command::Admit {
                display: format!("Member {member}"),
                key: device(index, member).public_key(),
                admin: false,
            };
            session
                .apply((member as u128 + 2048).to_be_bytes(), member as u64, admit)
                .unwrap();
        }
        let history = if index == 0 {
            options.number("history")
        } else {
            0
        };
        for i in 0..history {
            let created = now().unwrap();
            let row = Message {
                group: made.group,
                channel: made.general,
                member: made.owner,
                author: owner.public_key(),
                id: (i as u128 + 10_000).to_be_bytes(),
                created,
                text: format!("Earlier message {i}, run {}", options.text("run")),
            }
            .signed(&owner)
            .unwrap();
            assert_eq!(session.send(&row, created).unwrap().seq, i as u64 + 1);
        }
        let (group, channel) = (hex::encode(made.group), hex::encode(made.general));
        writeln!(lines, "{group} {channel} {history}").unwrap();
    }
    fs::write(options.text("list"), lines).unwrap();
}

fn groups(list: &str) -> Vec<Group> {
    let id = |text: &str| hex::decode(text).unwrap().try_into().unwrap();
    fs::read_to_string(list)
        .unwrap()
        .lines()
        .enumerate()
        .map(|(index, line)| {
            let words: Vec<_> = line.split(' ').collect();
            Group {
                index,
                id: id(words[0]),
                channel: id(words[1]),
                history: words[2].parse().unwrap(),
            }
        })
        .collect()
}

/// What all listeners share.
struct Shared {
    server: Endpoint,
    run: String,
    people: usize,
    /// Copies that have not arrived yet, of all Groups.
    missing: AtomicUsize,
}

struct Listener {
    shared: Arc<Shared>,
    group: Group,
    member: usize,
    expected: usize,
    got: Arc<AtomicUsize>,
}

/// When a listener lost its connection, when it had it again, and after how many messages.
struct Rejoin {
    member: usize,
    after: usize,
    left: Instant,
    back: Instant,
}

impl Listener {
    fn name(&self) -> String {
        format!("member {} of Group {}", self.member, self.group.index)
    }

    /// Goes on from `place`, or from now, with the number of the newest message it was told of.
    async fn join(&self, place: Option<Place>, told: usize) -> Subscription {
        let key = device(self.group.index, self.member);
        let joined = async {
            let client = self.shared.server.open(&key, self.group.id).await?;
            client.watch(&[(self.group.channel, place)], None).await
        };
        match joined.await {
            Ok((subscription, watched)) if watched[0].head >= told as u64 && !watched[0].reset => {
                subscription
            }
            Ok(_) => fail(format!(
                "{} was told of fewer messages than it has",
                self.name()
            )),
            Err(error) => fail(format!("{} could not connect: {error}", self.name())),
        }
    }

    /// Whether this one loses its connection after `got` messages: another member each time.
    fn leaves(&self, got: usize) -> bool {
        self.group.index == 0
            && got < self.expected
            && got.is_multiple_of(REJOIN_EVERY)
            && (got / REJOIN_EVERY - 1) % self.shared.people + 1 == self.member
    }

    async fn listen(
        self,
        mut subscription: Subscription,
        mut over: watch::Receiver<bool>,
    ) -> (Vec<Instant>, Vec<Rejoin>) {
        let writer = device(self.group.index, 0).public_key();
        let mut times = Vec::with_capacity(self.expected);
        let mut rejoins = vec![];
        loop {
            let event = tokio::select! {
                event = subscription.next_live() => event,
                _ = over.changed() => return (times, rejoins),
            };
            let (place, posts) = match event {
                Ok(LiveEvent::Messages { place, posts, .. }) => (place, posts),
                Ok(_) => continue,
                Err(error) => fail(format!(
                    "{} lost its connection after {} messages: {error}",
                    self.name(),
                    times.len()
                )),
            };
            let at = Instant::now();
            // The place covers all of these messages, so it leaves after the last one.
            let mut leaves = false;
            for post in posts {
                let i = times.len();
                let next = (self.group.history + i + 1) as u64;
                let (seq, said) = (post.seq, post.said.map(|said| said.text));
                if i == self.expected {
                    fail(format!(
                        "{} got one more message than was sent, number {seq}: {said:?}",
                        self.name()
                    ));
                }
                if post.channel != self.group.channel || post.wrote.author != writer {
                    fail(format!(
                        "{} got a message of another channel or sender, number {seq}",
                        self.name()
                    ));
                }
                if seq != next
                    || said != Ok(Text::Whole(text(&self.shared.run, self.group.index, i)))
                {
                    fail(format!(
                        "{} got another message than was due as number {next}. It has number {seq} and says {said:?}",
                        self.name()
                    ));
                }
                times.push(at);
                self.got.store(times.len(), Relaxed);
                self.shared.missing.fetch_sub(1, Relaxed);
                leaves |= self.leaves(times.len());
            }
            if leaves {
                drop(subscription);
                sleep(AWAY).await;
                subscription = self
                    .join(Some(place), self.group.history + times.len())
                    .await;
                rejoins.push(Rejoin {
                    member: self.member,
                    after: times.len(),
                    left: at,
                    back: Instant::now(),
                });
            }
        }
    }
}

/// Whether the server refused somebody who is not in the Group, and said so. Any other error says nothing about that:
/// a server that is busy or gone lets nobody in either.
fn refused(answer: Result<(), Error>) -> Result<(), String> {
    match answer {
        Err(Error::Denied) => Ok(()),
        Ok(()) => Err("a member of Group 1 was let into Group 0".into()),
        Err(error) => Err(format!(
            "a member of Group 1 was not refused in Group 0, the attempt failed: {error}"
        )),
    }
}

/// Says that a part of the run begins, at the moment it does by the schedule. What it sends first is made ready before.
async fn begin(name: &'static str, at: Instant) -> (&'static str, Instant) {
    sleep_until(at).await;
    let began = Instant::now();
    println!("phase {name}");
    (name, began)
}

struct Sent {
    group: usize,
    id: Id,
    due: Instant,
    sent: Instant,
    acknowledged: Instant,
}

/// Sends the messages `from..from + count` of a Group, `gap` apart. With `apart`, the second and third of every four are
/// 25 ms later: the quiet Group's messages are then sent as often together with one of the busy Group as between two.
async fn send(
    shared: Arc<Shared>,
    group: Group,
    (from, count): (usize, usize),
    start: Instant,
    gap: Duration,
    apart: bool,
) -> Vec<Sent> {
    let writer = device(group.index, 0);
    let mut all = Vec::with_capacity(count);
    let wrong = |i: usize, error: &dyn std::fmt::Display| -> ! {
        fail(format!(
            "message {i} of Group {} was not sent: {error}",
            group.index
        ))
    };
    for first in (0..count).step_by(PER_SESSION) {
        let mut client = match shared.server.open(&writer, group.id).await {
            Ok(client) => client,
            Err(error) => wrong(from + first, &error),
        };
        for i in first..count.min(first + PER_SESSION) {
            let later = if apart && matches!(i % 4, 1 | 2) {
                25
            } else {
                0
            };
            let due = start + gap * i as u32 + Duration::from_millis(later);
            sleep_until(due).await;
            let sent = Instant::now();
            let words = text(&shared.run, group.index, from + i);
            let answer = async {
                let draft = client.prepare(group.channel, &words)?;
                client.transmit(&draft).await?.acknowledge().await
            };
            let answer = match answer.await {
                Ok(answer) => answer,
                Err(error) => wrong(from + i, &error),
            };
            let acknowledged = Instant::now();
            if answer.seq != (group.history + from + i + 1) as u64 {
                wrong(from + i, &format!("the server numbered it {}", answer.seq));
            }
            all.push(Sent {
                group: group.index,
                id: answer.id,
                due,
                sent,
                acknowledged,
            });
        }
    }
    all
}

/// Four workers, on `cpus` when they are given and otherwise where the program is.
fn workers(cpus: Option<&str>) -> Runtime {
    let mut builder = Builder::new_multi_thread();
    if let Some(cpus) = cpus {
        let mut set = rustix::thread::CpuSet::new();
        for cpu in cpus.split(',') {
            set.set(cpu.parse().unwrap());
        }
        builder.on_thread_start(move || {
            if let Err(error) = rustix::thread::sched_setaffinity(None, &set) {
                fail(format!("a worker could not get its processors: {error}"));
            }
        });
    }
    builder.worker_threads(4).enable_all().build().unwrap()
}

fn run(options: &Options) {
    let list = groups(options.text("list"));
    let read = |name: &str| fs::read(options.text(name)).unwrap();
    let address: SocketAddr = options.text("address").parse().unwrap();
    let key = PublicKey::from_sec1(&hex::decode(options.text("server-key")).unwrap()).unwrap();
    let (alone, together) = (options.number("alone"), options.number("together"));
    let rate = options.number("rate");
    let people = options.number("people");
    let expected = |index: usize| match index {
        0 => together * rate,
        1 => alone * 2 + together,
        _ => 1,
    };
    let shared = Arc::new(Shared {
        server: Endpoint::pinned(address, read("ca"), pin(&read("leaf")).unwrap(), key),
        run: options.text("run").into(),
        people,
        missing: AtomicUsize::new((0..list.len()).map(expected).sum::<usize>() * people),
    });

    // The quiet Group has workers and processors of its own, so that it does not wait for the clients of the others.
    let quiet = workers(Some(options.text("quiet-cpus")));
    let others = workers(None);
    let zero = Instant::now();
    others.block_on(async {
        let (over, listening) = watch::channel(false);
        let mut tasks = vec![];
        for group in &list {
            let place = if group.index == 1 { &quiet } else { &others };
            // A few at a time: a server takes only so many new connections at once.
            for first in (1..=people).step_by(12) {
                let joining: Vec<_> = (first..=people.min(first + 11))
                    .map(|member| {
                        let listener = Listener {
                            shared: shared.clone(),
                            group: *group,
                            member,
                            expected: expected(group.index),
                            got: Arc::default(),
                        };
                        place.spawn(async move {
                            (listener.join(None, listener.group.history).await, listener)
                        })
                    })
                    .collect();
                for joined in joining {
                    let (subscription, listener) = joined.await.unwrap();
                    let about = (
                        listener.group.index,
                        listener.member,
                        listener.expected,
                        listener.got.clone(),
                    );
                    tasks.push((
                        about,
                        place.spawn(listener.listen(subscription, listening.clone())),
                    ));
                }
            }
            println!("connected {}", tasks.len());
        }

        // Somebody of one Group is nobody in another. Everyone is connected, so the key and the Group are both good.
        let stranger = device(1, 1);
        let answer = shared.server.open(&stranger, list[0].id).await;
        match refused(answer.map(|_| ())) {
            Ok(()) => println!("refused: a member of Group 1 in Group 0"),
            Err(problem) => fail(problem),
        }

        let second = Duration::from_secs(1);
        let (busy_group, quiet_group) = (list[0], list[1]);
        let quietly = |from: usize, count: usize, start: Instant, apart: bool| {
            quiet.spawn(send(
                shared.clone(),
                quiet_group,
                (from, count),
                start,
                second,
                apart,
            ))
        };
        let start = Instant::now() + second / 4;
        let (sent, before) = tokio::join!(quietly(0, alone, start, false), begin("before", start));
        let mut sent = sent.unwrap();
        let start = start + second * alone as u32;
        let busy = send(
            shared.clone(),
            busy_group,
            (0, together * rate),
            start,
            second / rate as u32,
            false,
        );
        let stray = async {
            if let Some(words) = options.0.get("stray") {
                // The fault: a message of the quiet Group's words, written in a Group that expects none.
                sleep_until(start + second * together as u32 / 2).await;
                let writer = device(2, 0);
                let mut client = shared.server.open(&writer, list[2].id).await.unwrap();
                let draft = client.prepare(list[2].channel, words).unwrap();
                client
                    .transmit(&draft)
                    .await
                    .unwrap()
                    .acknowledge()
                    .await
                    .unwrap();
            }
        };
        let (busy, beside, (), beside_began) = tokio::join!(
            busy,
            quietly(alone, together, start, true),
            stray,
            begin("together", start)
        );
        sent.extend(beside.unwrap());
        sent.extend(busy);
        let start = start + second * together as u32;
        let (last, after) = tokio::join!(
            quietly(alone + together, alone, start, false),
            begin("after", start)
        );
        sent.extend(last.unwrap());
        let others_began = begin("others", start + second * alone as u32).await;
        for group in &list[2..] {
            sent.extend(
                send(
                    shared.clone(),
                    *group,
                    (0, 1),
                    Instant::now(),
                    second,
                    false,
                )
                .await,
            );
        }

        println!("phase last copies");
        let end = Instant::now() + LAST_COPIES;
        while shared.missing.load(Relaxed) > 0 {
            if Instant::now() > end {
                let short: Vec<_> = tasks
                    .iter()
                    .filter(|((_, _, expected, got), _)| got.load(Relaxed) < *expected)
                    .map(|((group, member, expected, got), _)| {
                        format!(
                            "member {member} of Group {group} has {} of {expected}",
                            got.load(Relaxed)
                        )
                    })
                    .collect();
                fail(format!(
                    "{} listeners miss messages: {}",
                    short.len(),
                    short[..short.len().min(5)].join("; ")
                ));
            }
            sleep(Duration::from_millis(20)).await;
        }
        sleep(LISTEN_ON).await;
        over.send(true).unwrap();

        let mut listeners = String::new();
        let mut arrivals: Vec<Vec<Vec<Instant>>> = vec![vec![]; list.len()];
        let mut rejoins = vec![];
        for ((group, member, ..), task) in tasks {
            let (times, away) = task.await.unwrap();
            let (got, rejoined) = (times.len(), away.len());
            writeln!(
                listeners,
                r#"{{"group":{group},"member":{member},"got":{got},"rejoined":{rejoined}}}"#
            )
            .unwrap();
            arrivals[group].push(times);
            rejoins.extend(away);
        }
        let us = |at: Instant| (at - zero).as_micros();
        let out = Path::new(options.text("out"));
        fs::write(out.join("listeners.jsonl"), listeners).unwrap();
        rejoins.sort_by_key(|one: &Rejoin| one.after);
        let rows = rejoins.iter().map(
            |Rejoin {
                 member,
                 after,
                 left,
                 back,
             }| {
                format!(
                    "{{\"member\":{member},\"after\":{after},\"left\":{},\"back\":{}}}\n",
                    us(*left),
                    us(*back)
                )
            },
        );
        fs::write(out.join("rejoins.jsonl"), rows.collect::<String>()).unwrap();
        fs::write(out.join("messages.jsonl"), messages(&sent, &arrivals, us)).unwrap();
        let rows = [before, beside_began, after, others_began]
            .map(|(name, at)| format!("{{\"name\":\"{name}\",\"began\":{}}}\n", us(at)));
        fs::write(out.join("phases.jsonl"), rows.concat()).unwrap();
        println!("written");
    });
}

/// One line for each message: when it was due, sent and acknowledged, and when its copies arrived. `arrived` has them in
/// the order of the members, in microseconds after it was due.
fn messages(sent: &[Sent], arrivals: &[Vec<Vec<Instant>>], us: impl Fn(Instant) -> u128) -> String {
    let mut lines = String::new();
    let mut count = vec![0; arrivals.len()];
    for one in sent {
        let i = count[one.group];
        count[one.group] += 1;
        let arrived: Vec<_> = arrivals[one.group]
            .iter()
            .map(|times| (times[i] - one.due).as_micros().to_string())
            .collect();
        writeln!(
            lines,
            r#"{{"group":{},"i":{i},"id":"{}","due":{},"sent":{},"acknowledged":{},"arrived":[{}]}}"#,
            one.group,
            hex::encode(one.id),
            us(one.due),
            us(one.sent),
            us(one.acknowledged),
            arrived.join(",")
        )
        .unwrap();
    }
    lines
}

fn main() {
    let mut words = std::env::args().skip(1);
    let command = words.next().unwrap_or_default();
    let mut options = HashMap::new();
    while let Some(name) = words.next() {
        let value = words
            .next()
            .unwrap_or_else(|| fail(format!("{name} has no value")));
        options.insert(name.trim_start_matches("--").to_owned(), value);
    }
    match command.as_str() {
        "make" => make(&Options(options)),
        "run" => run(&Options(options)),
        _ => fail("say make or run"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_denial_is_a_refusal() {
        assert_eq!(refused(Err(Error::Denied)), Ok(()));
        assert!(refused(Ok(())).unwrap_err().contains("was let into"));
        for other in [
            Error::Transport,
            Error::Busy,
            Error::Trust,
            Error::Invalid,
            Error::Limit,
        ] {
            let said = other.to_string();
            assert!(refused(Err(other)).unwrap_err().ends_with(&said));
        }
    }
}
