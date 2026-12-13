//! The parts of Node's `path.posix` the resolver reads, step for step as Node writes them, so a path
//! the TypeScript side normalizes, joins or splits comes out the same here.

/// `path.posix.normalize`: `.` and `..` segments and repeated slashes removed, a trailing slash kept.
pub fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut out = normalize_string(path, !absolute);
    if out.is_empty() {
        if absolute {
            return "/".to_string();
        }
        return if trailing { "./" } else { "." }.to_string();
    }
    if trailing {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

/// Node's `normalizeString` with `/` as the separator. It reads bytes: `/` and `.` are ASCII, so a
/// segment's length only ever matters when it is `..`.
fn normalize_string(path: &str, allow_above_root: bool) -> String {
    let bytes = path.as_bytes();
    let mut res = String::new();
    let mut last_segment_length = 0usize;
    let mut last_slash: isize = -1;
    let mut dots: i32 = 0;
    let mut code = 0u8;
    let mut i = 0usize;
    while i <= bytes.len() {
        if i < bytes.len() {
            code = bytes[i];
        } else if code == b'/' {
            break;
        } else {
            code = b'/';
        }
        if code == b'/' {
            if last_slash == i as isize - 1 || dots == 1 {
                // A repeated slash or a `.` segment adds nothing.
            } else if dots == 2 {
                let ends_in_dots =
                    res.len() >= 2 && last_segment_length == 2 && res.ends_with("..");
                if !ends_in_dots {
                    if res.len() > 2 {
                        match res.rfind('/') {
                            None => {
                                res.clear();
                                last_segment_length = 0;
                            }
                            Some(at) => {
                                res.truncate(at);
                                last_segment_length = (res.len() as isize
                                    - 1
                                    - res.rfind('/').map_or(-1, |s| s as isize))
                                    as usize;
                            }
                        }
                        last_slash = i as isize;
                        dots = 0;
                        i += 1;
                        continue;
                    } else if !res.is_empty() {
                        res.clear();
                        last_segment_length = 0;
                        last_slash = i as isize;
                        dots = 0;
                        i += 1;
                        continue;
                    }
                }
                if allow_above_root {
                    res.push_str(if res.is_empty() { ".." } else { "/.." });
                    last_segment_length = 2;
                }
            } else {
                let segment = &path[(last_slash + 1) as usize..i];
                if !res.is_empty() {
                    res.push('/');
                }
                res.push_str(segment);
                last_segment_length = (i as isize - last_slash - 1) as usize;
            }
            last_slash = i as isize;
            dots = 0;
        } else if code == b'.' && dots != -1 {
            dots += 1;
        } else {
            dots = -1;
        }
        i += 1;
    }
    res
}

/// `path.posix.join`: the non-empty parts joined by `/` and normalized; `.` when there are none.
pub fn join<S: AsRef<str>>(parts: &[S]) -> String {
    let joined = parts
        .iter()
        .map(AsRef::as_ref)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    if joined.is_empty() {
        ".".to_string()
    } else {
        normalize(&joined)
    }
}

/// `path.posix.dirname`.
pub fn dirname(path: &str) -> String {
    let bytes = path.as_bytes();
    if bytes.is_empty() {
        return ".".to_string();
    }
    let has_root = bytes[0] == b'/';
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    for i in (1..bytes.len()).rev() {
        if bytes[i] == b'/' {
            if !matched_slash {
                end = Some(i);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end {
        None => if has_root { "/" } else { "." }.to_string(),
        Some(1) if has_root => "//".to_string(),
        Some(end) => path[..end].to_string(),
    }
}

/// `path.posix.basename` with no ending to strip.
pub fn basename(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut start = 0usize;
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    for i in (0..bytes.len()).rev() {
        if bytes[i] == b'/' {
            if !matched_slash {
                start = i + 1;
                break;
            }
        } else if end.is_none() {
            matched_slash = false;
            end = Some(i + 1);
        }
    }
    end.map_or_else(String::new, |end| path[start..end].to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_matches_node() {
        for (path, expected) in [
            ("", "."),
            ("a/./b/../c", "a/c"),
            ("../a/../../b", "../../b"),
            ("a/b/", "a/b/"),
            ("/a/../..", "/"),
            ("./", "./"),
            ("a//b", "a/b"),
            ("a/..", "."),
            ("..", ".."),
            ("a/../..", ".."),
            ("ab/../cd", "cd"),
        ] {
            assert_eq!(normalize(path), expected, "normalize({path:?})");
        }
    }

    #[test]
    fn join_dirname_basename_match_node() {
        assert_eq!(join(&["a", "", "../b"]), "b");
        assert_eq!(join::<&str>(&[]), ".");
        assert_eq!(join(&[".", "x"]), "x");
        assert_eq!(dirname("a/b/c.ts"), "a/b");
        assert_eq!(dirname("a"), ".");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("//a"), "//");
        assert_eq!(dirname("a/b/"), "a");
        assert_eq!(basename("a/b.ts"), "b.ts");
        assert_eq!(basename("a/b/"), "b");
        assert_eq!(basename(""), "");
    }
}
