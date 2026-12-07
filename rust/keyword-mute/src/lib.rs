use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Deserialize)]
struct Token {
    text: String,
    start: f64,
    end: f64,
}

#[derive(Deserialize)]
struct Chunk {
    offset: f64,
    // Half-open source interval owned by this chunk. Audio includes adjacent context.
    start: f64,
    end: f64,
    words: bool,
    segments: Vec<Token>,
}

#[derive(Serialize)]
struct Hit {
    keyword: String,
    context: String,
    start: f64,
    end: f64,
    precise: bool,
}

fn match_chunks(chunks: &[Chunk], keywords: &[String]) -> Vec<Hit> {
    let mut hits: Vec<Hit> = Vec::new();
    let mut previous_overlap: Vec<usize> = Vec::new();
    for (chunk_index, chunk) in chunks.iter().enumerate() {
        let mut next_overlap = Vec::new();
        let mut text = String::new();
        let mut owners = Vec::new();
        let mut bounds = Vec::new();
        for (index, token) in chunk.segments.iter().enumerate() {
            let start = text.len();
            for ch in token.text.chars().filter(|c| !c.is_whitespace()) {
                owners.extend(std::iter::repeat_n(index, ch.len_utf8()));
                text.push(ch);
            }
            bounds.push((start, text.len()));
        }
        for keyword in keywords {
            if keyword.is_empty() {
                continue;
            }
            for (at, matched) in text.match_indices(keyword) {
                let stop = at + matched.len();
                let first = owners[at];
                let last = owners[stop - 1];
                let tokens = &chunk.segments;
                let start = tokens[first].start + chunk.offset;
                let end = tokens[last].end + chunk.offset;
                let midpoint = (start + end) / 2.0;
                if end <= start {
                    continue;
                }
                let precise = chunk.words
                    && at == bounds[first].0
                    && stop == bounds[last].1
                    && tokens[first..=last].iter().all(|t| t.end > t.start);
                let before: String = text[..at]
                    .chars()
                    .rev()
                    .take(12)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                let after: String = text[stop..].chars().take(12).collect();
                let hit = Hit {
                    keyword: keyword.clone(),
                    start,
                    end,
                    precise,
                    context: format!("{before}【{matched}】{after}"),
                };
                // Keep isolated detections in either overlap. Consume a previous match
                // once so repeated mentions in the same sentence stay separate.
                let duplicate = previous_overlap.iter().position(|&i| {
                    let prev = &hits[i];
                    prev.keyword == hit.keyword
                        && prev.end.min(end) - prev.start.max(start)
                            > 0.5 * (prev.end - prev.start).min(end - start)
                });
                let index = if let Some(pos) = duplicate {
                    let i = previous_overlap.remove(pos);
                    if (precise && !hits[i].precise)
                        || (precise == hits[i].precise
                            && midpoint >= chunk.start
                            && midpoint < chunk.end)
                    {
                        hits[i] = hit;
                    }
                    i
                } else {
                    hits.push(hit);
                    hits.len() - 1
                };
                // Adjacent chunks decode with symmetric context around this boundary.
                if chunks
                    .get(chunk_index + 1)
                    .is_some_and(|next| hits[index].end > next.offset)
                {
                    next_overlap.push(index);
                }
            }
        }
        previous_overlap = next_overlap;
    }
    hits.sort_by(|a, b| a.start.total_cmp(&b.start));

    hits
}

#[wasm_bindgen(js_name = findKeywordHits)]
pub fn find_keyword_hits(chunks: &str, keywords: &str) -> Result<String, String> {
    let chunks: Vec<Chunk> = serde_json::from_str(chunks).map_err(|e| e.to_string())?;
    let keywords: Vec<String> = serde_json::from_str(keywords).map_err(|e| e.to_string())?;
    serde_json::to_string(&match_chunks(&chunks, &keywords)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlapping_confirmed_ranges_are_idempotent() {
        assert_eq!(
            merge_mute_ranges("[[2,3],[1,2],[1,2],[8,8]]").unwrap(),
            "[[1.0,3.0]]"
        );
    }

    #[test]
    fn segment_only_matches_require_review() {
        let chunks = r#"[{"offset":115,"start":120,"end":240,"words":false,"segments":[{"text":"全网最低价","start":6,"end":8}]}]"#;
        let hits: serde_json::Value =
            serde_json::from_str(&find_keyword_hits(chunks, r#"["最低价"]"#).unwrap()).unwrap();
        assert_eq!(hits[0]["start"], 121.0);
        assert_eq!(hits[0]["precise"], false);
        assert_eq!(find_keyword_hits(chunks, r#"["别的词"]"#).unwrap(), "[]");
    }

    #[test]
    fn handles_context_overlap_and_inexact_token_boundaries() {
        let tokens = r#"[{"text":"全网","start":0,"end":1},{"text":"最","start":1,"end":1.2},{"text":"低价","start":1.2,"end":2},{"text":"点链接","start":2,"end":3}]"#;
        let chunk = |start, end| {
            format!(
                r#"{{"offset":0,"start":{start},"end":{end},"words":true,"segments":{tokens}}}"#
            )
        };
        let hits: serde_json::Value = serde_json::from_str(
            &find_keyword_hits(
                &format!("[{},{}]", chunk(0.0, 1.5), chunk(1.5, 3.0)),
                r#"["最低价","链接"]"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(hits.as_array().unwrap().len(), 2);
        assert_eq!(hits[0]["start"], 1.0);
        assert_eq!(hits[0]["end"], 2.0);
        assert_eq!(hits[0]["precise"], true);
        assert_eq!(hits[1]["precise"], false);
    }
}

#[wasm_bindgen(js_name = mergeMuteRanges)]
pub fn merge_mute_ranges(ranges: &str) -> Result<String, String> {
    let mut ranges: Vec<[f64; 2]> = serde_json::from_str(ranges).map_err(|e| e.to_string())?;
    ranges.retain(|r| r[0] >= 0.0 && r[1] > r[0]);
    ranges.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let mut merged: Vec<[f64; 2]> = Vec::new();
    for range in ranges {
        if let Some(last) = merged.last_mut()
            && range[0] <= last[1]
        {
            last[1] = last[1].max(range[1]);
        } else {
            merged.push(range);
        }
    }
    serde_json::to_string(&merged).map_err(|e| e.to_string())
}
