//! Frames between Mousse and the engine, over the engine's standard input and output.
//!
//! Every frame is a little-endian `u32` body length followed by the body. The body's first byte is its kind;
//! numbers are little-endian.
//!
//! Requests (Mousse to engine):
//! - `1` load: the model file's path, UTF-8.
//! - `2` run: `u32` id, `f32` speed, 256 `f32` style values, then the token ids as `i64`s.
//! - `3` cancel: `u32` id.
//! - `4` shutdown.
//! - `5` load a speech-to-text model: `u32` threads, `u32` decoder heads, `u32` head size, then the paths of its
//!   encoder, cache and decoder graphs, each a `u32` length and UTF-8.
//! - `6` listen: `u32` id, `u32` end token, `u32` most tokens, `u32` mel bins, `u32` frames, `u32` frames that hold
//!   sound, `u32` prompt length, the prompt as `i64`s, then frames x bins features as `f32`s.
//!
//! Events (engine to Mousse):
//! - `1` ready: the model loaded.
//! - `2` load-error: message, UTF-8.
//! - `3` audio: `u32` id, `u32` sample rate, then the samples as `f32`s.
//! - `4` error: `u32` id, message, UTF-8.
//! - `5` cancelled: `u32` id.
//! - `6` heard: `u32` id, then the token ids as `u32`s.

use std::io::{self, Read, Write};

/// Values in a style vector.
pub const STYLE_LEN: usize = 256;
pub const MIN_TOKENS: usize = 2;
pub const MAX_TOKENS: usize = 512;
pub const MIN_SPEED: f32 = 0.5;
pub const MAX_SPEED: f32 = 2.0;
/// No request is larger: 30 s of speech to hear is about 1.5 MB, a run to voice about 5 KB.
pub const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
/// A little over 30 s, the longest piece a speech-to-text model takes.
const MAX_FRAMES: usize = 3_200;
const MAX_BINS: usize = 256;
const MAX_PROMPT: usize = 64;
const MAX_HEARD_TOKENS: usize = 1_024;

#[derive(Debug, Clone, PartialEq)]
pub struct Run {
    pub id: u32,
    pub speed: f32,
    pub style: Vec<f32>,
    pub input_ids: Vec<i64>,
}

/// The three graphs of a speech-to-text model.
#[derive(Debug, Clone, PartialEq)]
pub struct ListenModel {
    pub threads: usize,
    pub heads: usize,
    pub head_size: usize,
    pub encoder: String,
    pub cache_init: String,
    pub decoder: String,
}

/// One piece of speech, as the features the model takes.
#[derive(Debug, Clone, PartialEq)]
pub struct Listen {
    pub id: u32,
    pub eos: i64,
    pub max_tokens: usize,
    pub bins: usize,
    pub frames: usize,
    pub valid: usize,
    pub prompt: Vec<i64>,
    pub features: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    Load(String),
    LoadListener(ListenModel),
    Listen(Listen),
    Run(Run),
    Cancel(u32),
    Shutdown,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Ready,
    LoadError(String),
    Audio { id: u32, sample_rate: u32, samples: Vec<f32> },
    Error { id: u32, message: String },
    Cancelled(u32),
    Heard { id: u32, tokens: Vec<i64> },
}

/// A request that could not be decoded. `id` is set when the frame was a run whose id could be read, so the
/// caller can answer that run with an error; otherwise the stream is not usable.
#[derive(Debug, PartialEq)]
pub struct DecodeError {
    pub id: Option<u32>,
    pub message: String,
}

fn decode_error(id: Option<u32>, message: impl Into<String>) -> DecodeError {
    DecodeError { id, message: message.into() }
}

fn u32_at(body: &[u8], at: usize) -> Option<u32> {
    body.get(at..at + 4).map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()))
}

/// Reads one frame body. `Ok(None)` at the end of the stream between frames.
pub fn read_frame(input: &mut impl Read, max: usize) -> io::Result<Option<Vec<u8>>> {
    let mut length = [0u8; 4];
    let mut filled = 0;
    while filled < 4 {
        let read = input.read(&mut length[filled..])?;
        if read == 0 {
            return if filled == 0 { Ok(None) } else { Err(io::ErrorKind::UnexpectedEof.into()) };
        }
        filled += read;
    }
    let length = u32::from_le_bytes(length) as usize;
    if length == 0 || length > max {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("a frame of {length} bytes")));
    }
    let mut body = vec![0u8; length];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

/// Writes one frame and flushes it.
pub fn write_frame(output: &mut impl Write, body: &[u8]) -> io::Result<()> {
    output.write_all(&(body.len() as u32).to_le_bytes())?;
    output.write_all(body)?;
    output.flush()
}

pub fn decode_request(body: &[u8]) -> Result<Request, DecodeError> {
    let (&kind, rest) = body.split_first().ok_or_else(|| decode_error(None, "an empty frame"))?;
    match kind {
        1 => String::from_utf8(rest.to_vec())
            .map(Request::Load)
            .map_err(|_| decode_error(None, "the model path is not UTF-8")),
        2 => decode_run(rest).map(Request::Run),
        3 if rest.len() == 4 => Ok(Request::Cancel(u32_at(rest, 0).unwrap())),
        4 if rest.is_empty() => Ok(Request::Shutdown),
        5 => decode_listen_model(rest).map(Request::LoadListener).ok_or_else(|| decode_error(None, "a damaged speech-to-text model")),
        6 => decode_listen(rest).map(Request::Listen),
        3 | 4 => Err(decode_error(None, format!("a request of kind {kind} with {} bytes", rest.len()))),
        _ => Err(decode_error(None, format!("an unknown request kind {kind}"))),
    }
}

fn decode_run(rest: &[u8]) -> Result<Run, DecodeError> {
    let id = u32_at(rest, 0).ok_or_else(|| decode_error(None, "a run without an id"))?;
    let invalid = |message: String| decode_error(Some(id), message);
    let header = 4 + 4 + STYLE_LEN * 4;
    if rest.len() < header || (rest.len() - header) % 8 != 0 {
        return Err(invalid(format!("a run of {} bytes", rest.len())));
    }
    let speed = f32::from_le_bytes(rest[4..8].try_into().unwrap());
    let style: Vec<f32> = rest[8..header].chunks_exact(4).map(|v| f32::from_le_bytes(v.try_into().unwrap())).collect();
    let input_ids: Vec<i64> = rest[header..].chunks_exact(8).map(|v| i64::from_le_bytes(v.try_into().unwrap())).collect();
    let run = Run { id, speed, style, input_ids };
    validate_run(&run).map_err(invalid)?;
    Ok(run)
}

fn decode_listen_model(rest: &[u8]) -> Option<ListenModel> {
    let number = |at: usize| u32_at(rest, at).map(|value| value as usize);
    let (threads, heads, head_size) = (number(0)?, number(4)?, number(8)?);
    let mut at = 12;
    let mut path = || {
        let end = at + 4 + number(at)?;
        let text = String::from_utf8(rest.get(at + 4..end)?.to_vec()).ok()?;
        at = end;
        Some(text)
    };
    let (encoder, cache_init, decoder) = (path()?, path()?, path()?);
    let sizes = (1..=64).contains(&threads) && (1..=1024).contains(&heads) && (1..=4096).contains(&head_size);
    (at == rest.len() && sizes).then_some(ListenModel { threads, heads, head_size, encoder, cache_init, decoder })
}

fn decode_listen(rest: &[u8]) -> Result<Listen, DecodeError> {
    let id = u32_at(rest, 0).ok_or_else(|| decode_error(None, "speech without an id"))?;
    let invalid = |message: &str| decode_error(Some(id), message);
    let header = 7 * 4;
    if rest.len() < header {
        return Err(invalid("speech without its sizes"));
    }
    let number = |index: usize| u32_at(rest, index * 4).unwrap() as usize;
    let (eos, max_tokens, bins, frames, valid, prompt) = (number(1), number(2), number(3), number(4), number(5), number(6));
    let fits = (1..=MAX_HEARD_TOKENS).contains(&max_tokens)
        && (1..=MAX_BINS).contains(&bins)
        && (1..=MAX_FRAMES).contains(&frames)
        && (1..=frames).contains(&valid)
        && (1..=MAX_PROMPT).contains(&prompt);
    if !fits || rest.len() != header + prompt * 8 + frames * bins * 4 {
        return Err(invalid("speech of a size the model does not take"));
    }
    let (ids, features) = rest[header..].split_at(prompt * 8);
    let prompt: Vec<i64> = ids.chunks_exact(8).map(|v| i64::from_le_bytes(v.try_into().unwrap())).collect();
    let features: Vec<f32> = features.chunks_exact(4).map(|v| f32::from_le_bytes(v.try_into().unwrap())).collect();
    if features.iter().any(|value| !value.is_finite()) {
        return Err(invalid("features that are not finite"));
    }
    Ok(Listen { id, eos: eos as i64, max_tokens, bins, frames, valid, prompt, features })
}

/// The sizes and ranges a Kokoro-shaped model takes.
pub fn validate_run(run: &Run) -> Result<(), String> {
    if run.input_ids.len() < MIN_TOKENS || run.input_ids.len() > MAX_TOKENS {
        return Err(format!("{} tokens; a run takes {MIN_TOKENS} to {MAX_TOKENS}", run.input_ids.len()));
    }
    if run.input_ids.iter().any(|&id| id < 0) {
        return Err("a negative token id".into());
    }
    if run.style.len() != STYLE_LEN || run.style.iter().any(|value| !value.is_finite()) {
        return Err(format!("the style must be {STYLE_LEN} finite values"));
    }
    if !run.speed.is_finite() || run.speed < MIN_SPEED || run.speed > MAX_SPEED {
        return Err(format!("the speed must be between {MIN_SPEED} and {MAX_SPEED}"));
    }
    Ok(())
}

/// Mousse encodes requests itself; this is for the tests.
#[cfg(test)]
pub fn encode_request(request: &Request) -> Vec<u8> {
    match request {
        Request::Load(path) => [&[1u8][..], path.as_bytes()].concat(),
        Request::Run(run) => {
            let mut body = Vec::with_capacity(9 + STYLE_LEN * 4 + run.input_ids.len() * 8);
            body.push(2);
            body.extend_from_slice(&run.id.to_le_bytes());
            body.extend_from_slice(&run.speed.to_le_bytes());
            run.style.iter().for_each(|value| body.extend_from_slice(&value.to_le_bytes()));
            run.input_ids.iter().for_each(|id| body.extend_from_slice(&id.to_le_bytes()));
            body
        }
        Request::LoadListener(model) => {
            let mut body = vec![5u8];
            for number in [model.threads, model.heads, model.head_size] {
                body.extend_from_slice(&(number as u32).to_le_bytes());
            }
            for path in [&model.encoder, &model.cache_init, &model.decoder] {
                body.extend_from_slice(&(path.len() as u32).to_le_bytes());
                body.extend_from_slice(path.as_bytes());
            }
            body
        }
        Request::Listen(speech) => {
            let mut body = vec![6u8];
            body.extend_from_slice(&speech.id.to_le_bytes());
            for number in [speech.eos as usize, speech.max_tokens, speech.bins, speech.frames, speech.valid, speech.prompt.len()] {
                body.extend_from_slice(&(number as u32).to_le_bytes());
            }
            speech.prompt.iter().for_each(|id| body.extend_from_slice(&id.to_le_bytes()));
            speech.features.iter().for_each(|value| body.extend_from_slice(&value.to_le_bytes()));
            body
        }
        Request::Cancel(id) => [&[3u8][..], &id.to_le_bytes()].concat(),
        Request::Shutdown => vec![4],
    }
}

pub fn encode_event(event: &Event) -> Vec<u8> {
    match event {
        Event::Ready => vec![1],
        Event::LoadError(message) => [&[2u8][..], message.as_bytes()].concat(),
        Event::Audio { id, sample_rate, samples } => {
            let mut body = Vec::with_capacity(9 + samples.len() * 4);
            body.push(3);
            body.extend_from_slice(&id.to_le_bytes());
            body.extend_from_slice(&sample_rate.to_le_bytes());
            samples.iter().for_each(|sample| body.extend_from_slice(&sample.to_le_bytes()));
            body
        }
        Event::Error { id, message } => [&[4u8][..], &id.to_le_bytes(), message.as_bytes()].concat(),
        Event::Cancelled(id) => [&[5u8][..], &id.to_le_bytes()].concat(),
        Event::Heard { id, tokens } => {
            let mut body = [&[6u8][..], &id.to_le_bytes()].concat();
            tokens.iter().for_each(|&token| body.extend_from_slice(&(token as u32).to_le_bytes()));
            body
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: u32, tokens: usize) -> Run {
        Run { id, speed: 1.0, style: (0..STYLE_LEN).map(|i| i as f32 / 1000.0).collect(), input_ids: (0..tokens as i64).collect() }
    }

    fn framed(body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        write_frame(&mut out, body).unwrap();
        out
    }

    #[test]
    fn requests_round_trip_through_frames() {
        let requests = [
            Request::Load("C:\\models\\kokoro\\onnx\\model_quantized.onnx".into()),
            Request::Run(run(7, 2)),
            Request::Run(run(8, 512)),
            Request::Cancel(9),
            Request::Shutdown,
        ];
        let stream: Vec<u8> = requests.iter().flat_map(|request| framed(&encode_request(request))).collect();
        let mut input = &stream[..];
        for request in &requests {
            let body = read_frame(&mut input, MAX_REQUEST_BYTES).unwrap().unwrap();
            assert_eq!(&decode_request(&body).unwrap(), request);
        }
        assert_eq!(read_frame(&mut input, MAX_REQUEST_BYTES).unwrap(), None);
    }

    fn speech(id: u32, frames: usize) -> Listen {
        Listen { id, eos: 3, max_tokens: 512, bins: 128, frames, valid: frames - 1, prompt: vec![13764, 7], features: vec![0.5; frames * 128] }
    }

    #[test]
    fn speech_to_text_requests_round_trip_and_30_s_fits() {
        let model = ListenModel { threads: 4, heads: 4, head_size: 128, encoder: "C:\\m\\é.onnx".into(), cache_init: "c".into(), decoder: "d".into() };
        for request in [Request::LoadListener(model), Request::Listen(speech(4, 3_001))] {
            let body = encode_request(&request);
            assert!(body.len() <= MAX_REQUEST_BYTES);
            assert_eq!(decode_request(&body).unwrap(), request);
        }
        assert_eq!(encode_event(&Event::Heard { id: 1, tokens: vec![258] }), vec![6, 1, 0, 0, 0, 2, 1, 0, 0]);
    }

    #[test]
    fn refuses_speech_of_the_wrong_size_for_its_id_and_a_cut_model() {
        let cases = [
            Listen { valid: 0, ..speech(9, 5) },
            Listen { valid: 6, ..speech(9, 5) },
            Listen { frames: 6, ..speech(9, 5) },
            Listen { prompt: vec![], ..speech(9, 5) },
            Listen { max_tokens: 0, ..speech(9, 5) },
            Listen { features: vec![f32::NAN; 5 * 128], ..speech(9, 5) },
            speech(9, MAX_FRAMES + 1),
        ];
        for case in cases {
            assert_eq!(decode_request(&encode_request(&Request::Listen(case))).unwrap_err().id, Some(9));
        }
        assert_eq!(decode_request(&[5, 4, 0, 0, 0, 1]).unwrap_err().id, None);
    }

    #[test]
    fn the_longest_run_fits_in_a_request() {
        assert!(encode_request(&Request::Run(run(1, MAX_TOKENS))).len() <= MAX_REQUEST_BYTES);
    }

    #[test]
    fn events_are_framed_as_documented() {
        let audio = encode_event(&Event::Audio { id: 3, sample_rate: 24_000, samples: vec![0.5, -1.0] });
        assert_eq!(audio[0], 3);
        assert_eq!(u32_at(&audio, 1), Some(3));
        assert_eq!(u32_at(&audio, 5), Some(24_000));
        assert_eq!(f32::from_le_bytes(audio[9..13].try_into().unwrap()), 0.5);
        assert_eq!(f32::from_le_bytes(audio[13..17].try_into().unwrap()), -1.0);
        assert_eq!(encode_event(&Event::Ready), vec![1]);
        assert_eq!(encode_event(&Event::LoadError("no".into())), b"\x02no".to_vec());
        assert_eq!(encode_event(&Event::Error { id: 2, message: "bad".into() }), b"\x04\x02\x00\x00\x00bad".to_vec());
        assert_eq!(encode_event(&Event::Cancelled(258)), vec![5, 2, 1, 0, 0]);
        assert_eq!(framed(&[1]), vec![1, 0, 0, 0, 1]);
    }

    #[test]
    fn refuses_frames_of_no_or_too_many_bytes_and_cut_frames() {
        let mut empty = &[0u8, 0, 0, 0][..];
        assert!(read_frame(&mut empty, MAX_REQUEST_BYTES).is_err());
        let large = ((MAX_REQUEST_BYTES + 1) as u32).to_le_bytes();
        assert!(read_frame(&mut &large[..], MAX_REQUEST_BYTES).is_err());
        let mut cut_length = &[5u8, 0][..];
        assert_eq!(read_frame(&mut cut_length, MAX_REQUEST_BYTES).unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        let mut cut_body = &[5u8, 0, 0, 0, 1, 2][..];
        assert_eq!(read_frame(&mut cut_body, MAX_REQUEST_BYTES).unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn refuses_unknown_and_malformed_requests() {
        assert_eq!(decode_request(&[]).unwrap_err().id, None);
        assert_eq!(decode_request(&[9]).unwrap_err().id, None);
        assert_eq!(decode_request(&[3, 1, 2]).unwrap_err().id, None);
        assert_eq!(decode_request(&[4, 0]).unwrap_err().id, None);
        assert_eq!(decode_request(&[1, 0xff, 0xfe]).unwrap_err().id, None);
        assert_eq!(decode_request(&[2, 1, 0]).unwrap_err().id, None);
        // A run whose id is readable is answered for that id.
        let mut cut = encode_request(&Request::Run(run(5, 3)));
        cut.pop();
        assert_eq!(decode_request(&cut).unwrap_err().id, Some(5));
    }

    #[test]
    fn validates_runs() {
        assert!(validate_run(&run(1, MIN_TOKENS)).is_ok());
        assert!(validate_run(&run(1, MAX_TOKENS)).is_ok());
        let cases: Vec<(&str, Run)> = vec![
            ("too few tokens", run(1, 1)),
            ("too many tokens", run(1, MAX_TOKENS + 1)),
            ("a negative token", Run { input_ids: vec![0, -1, 0], ..run(1, 3) }),
            ("a short style", Run { style: vec![0.0; STYLE_LEN - 1], ..run(1, 3) }),
            ("a style that is not finite", Run { style: [vec![f32::NAN], vec![0.0; STYLE_LEN - 1]].concat(), ..run(1, 3) }),
            ("a slow speed", Run { speed: 0.49, ..run(1, 3) }),
            ("a fast speed", Run { speed: 2.01, ..run(1, 3) }),
            ("an infinite speed", Run { speed: f32::INFINITY, ..run(1, 3) }),
            ("a speed that is not a number", Run { speed: f32::NAN, ..run(1, 3) }),
        ];
        for (label, case) in cases {
            assert!(validate_run(&case).is_err(), "{label} was accepted");
            let decoded = decode_request(&encode_request(&Request::Run(case)));
            assert_eq!(decoded.unwrap_err().id, Some(1), "{label}");
        }
        assert!(validate_run(&Run { speed: MIN_SPEED, ..run(1, 3) }).is_ok());
        assert!(validate_run(&Run { speed: MAX_SPEED, ..run(1, 3) }).is_ok());
    }
}
