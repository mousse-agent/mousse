//! Speech to text with a Cohere Transcribe export: three ONNX graphs and a greedy token loop. It mirrors
//! `recognizeCohere` and `greedyCohereDecode` in `src/renderer/dictation/cohereRecognizer.ts`, which stays the
//! reference: features, prompt and the text of the tokens are made there, so both engines share them.

use std::collections::HashMap;

use ort::{
    session::{RunOptions, Session, SessionInputValue},
    value::{DynValue, Tensor},
};

use crate::protocol::Listen;

const SELF_CACHE: &str = "cache.self_attention_cache.";
const CROSS_CACHE: &str = "cache.cross_attention_cache.";
const ENCODER_MASK: &str = "encoder_outputs.attention_mask";
/// The longest token cycle the loop guard looks for.
const MAX_LOOP_CYCLE: usize = 12;

pub struct Listener {
    pub encoder: Session,
    pub cache_init: Session,
    pub decoder: Session,
    pub heads: usize,
    pub head_size: usize,
}

/// A decoder cache name without its `input.` or `output.` prefix, which pairs inputs with outputs.
fn cache_key(name: &str) -> &str {
    name.strip_prefix("input.").or_else(|| name.strip_prefix("output.")).unwrap_or(name)
}

/// How many tokens to keep when `tokens` ends in a decoding loop: a cycle of 1 to 12 tokens back to back, 8 times
/// for one token and 6 for longer cycles. The same rule as `cohereRepetitionCut`.
pub fn repetition_cut(tokens: &[i64]) -> Option<usize> {
    let length = tokens.len();
    for cycle in 1..=MAX_LOOP_CYCLE {
        let span = cycle * if cycle == 1 { 8 } else { 6 };
        if length < span {
            break;
        }
        if (length - span..length - cycle).any(|at| tokens[at] != tokens[at + cycle]) {
            continue;
        }
        let mut start = length - span;
        while start > 0 && tokens[start - 1] == tokens[start - 1 + cycle] {
            start -= 1;
        }
        return Some(start + cycle);
    }
    None
}

/// The first best score, as the reference picks it.
fn best(scores: &[f32]) -> i64 {
    let mut best = 0;
    for (index, score) in scores.iter().enumerate() {
        if *score > scores[best] {
            best = index;
        }
    }
    best as i64
}

/// Feeds the prompt one token at a time, then the best token each step, until the end token or `max_tokens`.
pub fn greedy(
    prompt: &[i64],
    eos: i64,
    max_tokens: usize,
    mut step: impl FnMut(i64) -> Result<i64, String>,
) -> Result<Vec<i64>, String> {
    let mut generated = Vec::new();
    let mut next = -1;
    for position in 0..max_tokens {
        let token = prompt.get(position).copied().unwrap_or(next);
        if position >= prompt.len() {
            if token == eos {
                break;
            }
            generated.push(token);
            if let Some(keep) = repetition_cut(&generated) {
                generated.truncate(keep);
                break;
            }
        }
        next = step(token)?;
    }
    Ok(generated)
}

fn take(outputs: &mut HashMap<String, DynValue>, name: &str) -> Result<DynValue, String> {
    outputs.remove(name).ok_or_else(|| format!("The speech model gave no {name}"))
}

/// Runs `session` once; the outputs by name. `terminate` on `options` stops it, and every later run with them.
fn run(session: &mut Session, inputs: Vec<(String, SessionInputValue<'_>)>, options: &RunOptions) -> Result<HashMap<String, DynValue>, String> {
    let outputs = session.run_with_options(inputs, options).map_err(|error| error.to_string())?;
    Ok(outputs.into_iter().map(|(name, value)| (name.to_string(), value)).collect())
}

impl Listener {
    pub fn listen(&mut self, request: &Listen, options: &RunOptions) -> Result<Vec<i64>, String> {
        let failed = |error: ort::Error| error.to_string();
        let (frames, bins) = (request.frames, request.bins);
        let features = Tensor::from_array(([1, frames, bins], request.features.clone())).map_err(failed)?;
        let mask: Vec<bool> = (0..frames).map(|frame| frame < request.valid).collect();
        let mask = Tensor::from_array(([1, frames], mask)).map_err(failed)?;
        let mut encoded = run(
            &mut self.encoder,
            vec![("input_features".into(), features.into()), ("input.attention_mask".into(), mask.into())],
            options,
        )?;
        let hidden = take(&mut encoded, "last_hidden_state")?;
        let encoder_mask = take(&mut encoded, "output.attention_mask")?;
        let cross = run(
            &mut self.cache_init,
            vec![("encoder_outputs.last_hidden_state".into(), (&hidden).into()), (ENCODER_MASK.into(), (&encoder_mask).into())],
            options,
        )?;
        drop(hidden);

        // Every cache the decoder reads, by input name: the cross caches stay, the self caches grow with each step.
        let mut cross: HashMap<String, DynValue> = cross.into_iter().map(|(name, value)| (cache_key(&name).to_string(), value)).collect();
        let mut caches: HashMap<String, DynValue> = HashMap::new();
        let mut self_inputs: HashMap<String, String> = HashMap::new();
        for input in self.decoder.inputs() {
            let (name, key) = (input.name().to_string(), cache_key(input.name()).to_string());
            if key.starts_with(SELF_CACHE) {
                let empty = Tensor::<f32>::new(self.decoder.allocator(), [1, self.heads, 0, self.head_size]).map_err(failed)?;
                caches.insert(name.clone(), empty.into_dyn());
                self_inputs.insert(key, name);
            } else if key.starts_with(CROSS_CACHE) {
                caches.insert(name, take(&mut cross, &key)?);
            }
        }

        let decoder = &mut self.decoder;
        greedy(&request.prompt, request.eos, request.max_tokens, |token| {
            let ids = Tensor::from_array(([1usize, 1], vec![token])).map_err(failed)?;
            let mut inputs: Vec<(String, SessionInputValue<'_>)> = caches.iter().map(|(name, value)| (name.clone(), value.into())).collect();
            inputs.push((ENCODER_MASK.into(), (&encoder_mask).into()));
            inputs.push(("decoder_input_ids".into(), ids.into()));
            let mut outputs = run(decoder, inputs, options)?;
            let logits = take(&mut outputs, "logits")?;
            let (_, scores) = logits.try_extract_tensor::<f32>().map_err(failed)?;
            let next = best(scores);
            for (name, value) in outputs {
                if let Some(input) = self_inputs.get(cache_key(&name)) {
                    caches.insert(input.clone(), value);
                }
            }
            Ok(next)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_a_loop_to_one_copy_and_keeps_ordinary_repeats() {
        assert_eq!(repetition_cut(&[1, 2, 5, 5, 5, 5, 5, 5, 5, 5]), Some(3));
        assert_eq!(repetition_cut(&[1, 5, 5, 5, 5, 5, 5, 5]), None);
        assert_eq!(repetition_cut(&[9, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2]), Some(3));
        assert_eq!(repetition_cut(&[1, 2, 1, 2, 1, 2, 1, 2, 1, 2]), None);
    }

    #[test]
    fn decodes_after_the_prompt_until_the_end_token() {
        let mut fed = Vec::new();
        // Scores after the prompt's last token pick 40, then 41, then the end token.
        let tokens = greedy(&[7, 8], 3, 10, |token| {
            fed.push(token);
            Ok(match token { 8 => 40, 40 => 41, 41 => 3, _ => 0 })
        });
        assert_eq!(tokens.unwrap(), vec![40, 41]);
        assert_eq!(fed, vec![7, 8, 40, 41]);
    }

    #[test]
    fn stops_at_the_limit_at_a_loop_and_at_a_failed_step() {
        let mut count = 100;
        let limited = greedy(&[7], 3, 4, |_| { count += 1; Ok(count) });
        assert_eq!(limited.unwrap(), vec![101, 102, 103]);
        assert_eq!(greedy(&[7], 3, 100, |_| Ok(5)).unwrap(), vec![5]);
        assert_eq!(greedy(&[7], 3, 100, |_| Err("stopped".into())).unwrap_err(), "stopped");
    }
}
