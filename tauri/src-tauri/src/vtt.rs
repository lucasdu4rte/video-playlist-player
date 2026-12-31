use std::path::Path;

const KEPT_TAGS: [&str; 6] = ["<i>", "</i>", "<b>", "</b>", "<u>", "</u>"];

const PLAIN_ENTITIES: [(&str, char); 7] = [
    ("&amp;", '&'),
    ("&lt;", '<'),
    ("&gt;", '>'),
    ("&quot;", '"'),
    ("&nbsp;", '\u{a0}'),
    ("&lrm;", '\u{200e}'),
    ("&rlm;", '\u{200f}'),
];

// The player decodes a few entities and then parses the result as HTML, so a
// `<` has to be encoded twice to stay text: `&amp;lt;` is what displays it.
// Everything else goes out as the plain character where that is safe, because
// native caption rendering (iPhone fullscreen) decodes only once.
pub fn sanitize(vtt: &str) -> String {
    vtt.split_inclusive('\n').map(sanitize_line).collect()
}

pub fn read_sanitized(path: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    Ok(sanitize(&String::from_utf8_lossy(&bytes)))
}

fn sanitize_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(open) = rest.find('<') {
        push_text(&mut out, &rest[..open]);
        let Some(close) = rest[open..].find('>').map(|offset| open + offset) else {
            push_text(&mut out, &rest[open..]);
            return out;
        };
        let tag = &rest[open..=close];
        if KEPT_TAGS.contains(&tag) {
            out.push_str(tag);
        }
        rest = &rest[close + 1..];
    }
    push_text(&mut out, rest);
    out
}

fn push_text(out: &mut String, text: &str) {
    let mut rest = text;
    while let Some(at) = rest.find(['&', '<']) {
        out.push_str(&rest[..at]);
        let (character, length) = leading_character(&rest[at..]);
        push_character(out, character);
        rest = &rest[at + length..];
    }
    out.push_str(rest);
}

fn leading_character(text: &str) -> (char, usize) {
    let entity = PLAIN_ENTITIES.iter().find(|(name, _)| text.starts_with(name));
    if let Some((name, character)) = entity {
        return (*character, name.len());
    }
    let character = text.chars().next().unwrap_or_default();
    (character, character.len_utf8())
}

fn push_character(out: &mut String, character: char) {
    match character {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&amp;lt;"),
        other => out.push(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_headers_timings_and_basic_styling() {
        let vtt = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000 line:0\n<i>Olá</i>, <b>mundo</b><u>!</u>\n";
        assert_eq!(sanitize(vtt), vtt);
    }

    #[test]
    fn entity_encoded_markup_stays_text() {
        assert_eq!(
            sanitize("&lt;img src=x onerror=alert(1)&gt;"),
            "&amp;lt;img src=x onerror=alert(1)>"
        );
    }

    #[test]
    fn an_ampersand_comes_out_encoded_once_however_it_was_written() {
        assert_eq!(sanitize("Tom & Jerry &amp; co"), "Tom &amp; Jerry &amp; co");
    }

    #[test]
    fn entities_that_are_safe_as_plain_characters_are_decoded() {
        assert_eq!(
            sanitize("&gt;&gt; a&nbsp;b &quot;c&quot;&lrm;&rlm;"),
            ">> a\u{a0}b \"c\"\u{200e}\u{200f}"
        );
    }

    #[test]
    fn an_entity_is_decoded_only_once() {
        assert_eq!(sanitize("&amp;lt;img&amp;gt;"), "&amp;lt;img&amp;gt;");
    }

    #[test]
    fn numeric_references_stay_text() {
        assert_eq!(sanitize("&#60;img&#x3c;"), "&amp;#60;img&amp;#x3c;");
    }

    #[test]
    fn drops_tags_that_carry_classes_annotations_or_attributes() {
        assert_eq!(sanitize(r#"<c.x"onmouseover="alert(1)>hi</c>"#), "hi");
        assert_eq!(sanitize(r#"<v Fred" onmouseover="alert(1)>hi</v>"#), "hi");
        assert_eq!(sanitize(r#"<font color="red">hi</font>"#), "hi");
        assert_eq!(sanitize("<00:00:01.500>hi"), "hi");
        assert_eq!(sanitize("<I>hi</I>"), "hi");
    }

    #[test]
    fn an_unclosed_angle_bracket_becomes_text() {
        assert_eq!(sanitize("a < b"), "a &amp;lt; b");
        assert_eq!(sanitize("a < b < c"), "a &amp;lt; b &amp;lt; c");
    }

    #[test]
    fn a_tag_cannot_span_lines() {
        assert_eq!(sanitize("<v Fred\nSmith>hi"), "&amp;lt;v Fred\nSmith>hi");
    }

    #[test]
    fn preserves_windows_line_endings() {
        let vtt = "WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nHi\r\n";
        assert_eq!(sanitize(vtt), vtt);
    }

    #[test]
    fn reads_files_that_are_not_valid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("side_0.vtt");
        std::fs::write(&path, b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nCaf\xe9 & <b>bar</b>\n").unwrap();
        let text = read_sanitized(&path).unwrap();
        assert!(text.ends_with("Caf\u{fffd} &amp; <b>bar</b>\n"));
    }
}
