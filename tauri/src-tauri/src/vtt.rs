use std::path::Path;

const KEPT_TAGS: [&str; 6] = ["<i>", "</i>", "<b>", "</b>", "<u>", "</u>"];

// The player decodes entities once and then parses the result as HTML, so text
// has to be encoded twice to stay text: `&amp;lt;` is what displays a `<`.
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
        let Some(length) = rest[open..].find('>') else {
            out.push_str("&amp;lt;");
            rest = &rest[open + 1..];
            continue;
        };
        let tag = &rest[open..=open + length];
        if KEPT_TAGS.contains(&tag) {
            out.push_str(tag);
        }
        rest = &rest[open + length + 1..];
    }
    push_text(&mut out, rest);
    out
}

fn push_text(out: &mut String, text: &str) {
    out.push_str(&text.replace('&', "&amp;"));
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
            "&amp;lt;img src=x onerror=alert(1)&amp;gt;"
        );
    }

    #[test]
    fn escapes_every_ampersand() {
        assert_eq!(sanitize("Tom & Jerry &amp; co"), "Tom &amp; Jerry &amp;amp; co");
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
