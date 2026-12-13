//! Reads a tar archive (POSIX.1-2008 "pax", the ustar format and its pax extended headers): the
//! twin of src/tooling/tar.ts. It reads regular files and folders, takes a long name from a pax or
//! GNU long-name header, and refuses any other kind of entry, such as a link, saying so.

/// The size of a block, a header's and the unit a file's data is padded to.
const BLOCK: usize = 512;
const NAME: (usize, usize) = (0, 100);
const SIZE: (usize, usize) = (124, 12);
const TYPE: usize = 156;
const PREFIX: (usize, usize) = (345, 155);
const MAGIC: (usize, usize) = (257, 5);
/// The magic of a ustar header, which a GNU header shares.
const USTAR: &str = "ustar";
const FILE_TYPES: [u8; 3] = [b'0', 0, b'7'];
const FOLDER_TYPE: u8 = b'5';
const PAX_ENTRY: u8 = b'x';
const PAX_GLOBAL: u8 = b'g';
const GNU_LONG_NAME: u8 = b'L';
/// The pax record that gives an entry's path.
const PAX_PATH: &str = "path";

/// One entry of the archive: its path as written, whether it is a folder, and its bytes.
#[derive(Clone, Debug, PartialEq)]
pub struct TarEntry {
    pub name: String,
    pub directory: bool,
    pub data: Vec<u8>,
}

/// A text field: its bytes up to the first NUL, read as UTF-8.
fn text(bytes: &[u8], at: usize, length: usize) -> String {
    let end = (at + length).min(bytes.len());
    let field = &bytes[at.min(end)..end];
    let field = match field.iter().position(|b| *b == 0) {
        Some(nul) => &field[..nul],
        None => field,
    };
    String::from_utf8_lossy(field).into_owned()
}

/// A number field, in octal digits; one that starts with the high bit holds it in base 256 (GNU).
fn number_field(bytes: &[u8], at: usize, length: usize) -> usize {
    if bytes[at] & 0x80 != 0 {
        let mut n = (bytes[at] & 0x7f) as usize;
        for b in &bytes[at + 1..at + length] {
            n = n.saturating_mul(256).saturating_add(*b as usize);
        }
        return n;
    }
    let digits = text(bytes, at, length);
    crate::kit::leading_int(digits.trim(), 8).max(0) as usize
}

/// The records of a pax extended header: `<length> <key>=<value>\n`, each.
fn pax_path(data: &[u8]) -> Option<String> {
    let body = String::from_utf8_lossy(data);
    let mut path = None;
    for line in body.split('\n') {
        let Some(space) = line.find(' ') else {
            continue;
        };
        let Some(equals) = line[space..].find('=').map(|at| at + space) else {
            continue;
        };
        if &line[space + 1..equals] == PAX_PATH {
            path = Some(line[equals + 1..].to_string());
        }
    }
    path
}

/// The entries of an (unpacked) tar archive, in order; an error when it is not one it reads.
pub fn tar_entries(archive: &[u8]) -> Result<Vec<TarEntry>, String> {
    let mut entries = Vec::new();
    let mut long_name: Option<String> = None;
    let mut at = 0;
    while at + BLOCK <= archive.len() {
        let header = &archive[at..at + BLOCK];
        // Two blocks of zeros end the archive; one is enough to stop at.
        if header.iter().all(|b| *b == 0) {
            break;
        }
        if text(header, MAGIC.0, MAGIC.1) != USTAR {
            return Err("the archive is not a ustar or pax tar archive".to_string());
        }
        let size = number_field(header, SIZE.0, SIZE.1);
        let kind = header[TYPE];
        let start = at + BLOCK;
        if start.saturating_add(size) > archive.len() {
            return Err("the archive ends inside an entry".to_string());
        }
        let data = &archive[start..start + size];
        at = start + size.div_ceil(BLOCK) * BLOCK;
        match kind {
            PAX_ENTRY => {
                if let Some(path) = pax_path(data) {
                    long_name = Some(path);
                }
                continue;
            }
            GNU_LONG_NAME => {
                long_name = Some(text(data, 0, data.len()));
                continue;
            }
            PAX_GLOBAL => continue,
            _ => {}
        }
        let prefix = text(header, PREFIX.0, PREFIX.1);
        let short = text(header, NAME.0, NAME.1);
        let name = long_name.take().unwrap_or_else(|| {
            if prefix.is_empty() {
                short
            } else {
                format!("{prefix}/{short}")
            }
        });
        if kind == FOLDER_TYPE {
            entries.push(TarEntry {
                name,
                directory: true,
                data: Vec::new(),
            });
        } else if FILE_TYPES.contains(&kind) {
            entries.push(TarEntry {
                name,
                directory: false,
                data: data.to_vec(),
            });
        } else {
            let flag = serde_json::to_string(&(kind as char).to_string()).unwrap_or_default();
            return Err(format!(
                "the archive holds {name}, an entry of type {flag}, which is not a file or a folder"
            ));
        }
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A ustar header for an entry of `kind` named `name` with `size` bytes.
    fn header(name: &str, size: usize, kind: u8) -> Vec<u8> {
        let mut h = vec![0u8; BLOCK];
        h[..name.len()].copy_from_slice(name.as_bytes());
        let octal = format!("{size:011o}");
        h[SIZE.0..SIZE.0 + 11].copy_from_slice(octal.as_bytes());
        h[TYPE] = kind;
        h[MAGIC.0..MAGIC.0 + 5].copy_from_slice(USTAR.as_bytes());
        h
    }

    fn padded(data: &[u8]) -> Vec<u8> {
        let mut v = data.to_vec();
        v.resize(data.len().div_ceil(BLOCK) * BLOCK, 0);
        v
    }

    #[test]
    fn reads_files_folders_and_long_names() {
        let mut archive = header("package/", 0, FOLDER_TYPE);
        archive.extend(header("package/a.txt", 2, b'0'));
        archive.extend(padded(b"hi"));
        let record = "20 path=package/long\n";
        archive.extend(header("pax", record.len(), PAX_ENTRY));
        archive.extend(padded(record.as_bytes()));
        archive.extend(header("short", 1, b'0'));
        archive.extend(padded(b"x"));
        archive.extend(vec![0u8; BLOCK * 2]);
        let entries = tar_entries(&archive).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["package/", "package/a.txt", "package/long"]);
        assert!(entries[0].directory);
        assert_eq!(entries[1].data, b"hi");
    }

    #[test]
    fn refuses_a_link_and_a_foreign_archive() {
        let mut archive = header("link", 0, b'2');
        archive.extend(vec![0u8; BLOCK]);
        assert_eq!(
            tar_entries(&archive).unwrap_err(),
            r#"the archive holds link, an entry of type "2", which is not a file or a folder"#
        );
        assert_eq!(
            tar_entries(&[1u8; BLOCK]).unwrap_err(),
            "the archive is not a ustar or pax tar archive"
        );
    }
}
