//! Reads a zip archive (PKWARE's APPNOTE.TXT, sections 4.3 and 4.4): the twin of
//! src/tooling/zip.ts. It reads the files its central directory lists, stored or deflated; no Zip64
//! archive, no encrypted entry and no other compression, and says so.
use std::io::Read;

const LOCAL_HEADER: u32 = 0x0403_4b50;
const CENTRAL_HEADER: u32 = 0x0201_4b50;
const END_OF_DIRECTORY: u32 = 0x0605_4b50;
const LOCAL_SIZE: usize = 30;
const CENTRAL_SIZE: usize = 46;
const END_SIZE: usize = 22;
/// The longest comment the end record may carry, which bounds the search for it.
const MAX_COMMENT: usize = 0xffff;
const STORED: u16 = 0;
const DEFLATED: u16 = 8;
const ENCRYPTED: u16 = 0x1;
const ZIP64_MARK: u32 = 0xffff_ffff;

/// One file of the archive: its path as written, whether it is a folder, and where its bytes are.
#[derive(Clone, Debug)]
pub struct ZipEntry<'a> {
    pub name: String,
    pub directory: bool,
    archive: &'a [u8],
    method: u16,
    packed: usize,
    size: usize,
    local: usize,
}

fn u16_at(bytes: &[u8], at: usize) -> Result<u16, String> {
    bytes
        .get(at..at + 2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]))
        .ok_or_else(|| "a damaged zip archive: a record is cut short".to_string())
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32, String> {
    bytes
        .get(at..at + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .ok_or_else(|| "a damaged zip archive: a record is cut short".to_string())
}

impl ZipEntry<'_> {
    /// The entry's bytes, inflated when deflated.
    pub fn read(&self) -> Result<Vec<u8>, String> {
        let damaged = || format!("{}: a damaged zip archive", self.name);
        if u32_at(self.archive, self.local)? != LOCAL_HEADER {
            return Err(damaged());
        }
        let start = self.local
            + LOCAL_SIZE
            + u16_at(self.archive, self.local + 26)? as usize
            + u16_at(self.archive, self.local + 28)? as usize;
        let end = (start + self.packed).min(self.archive.len());
        let data = self.archive.get(start..end).ok_or_else(damaged)?;
        let out = if self.method == STORED {
            data.to_vec()
        } else {
            let mut out = Vec::new();
            flate2::read::DeflateDecoder::new(data)
                .read_to_end(&mut out)
                .map_err(|error| error.to_string())?;
            out
        };
        if out.len() != self.size {
            return Err(damaged());
        }
        Ok(out)
    }
}

/// The entries of a zip archive, in the order its central directory lists them; an error when the
/// archive is not one it reads, naming `program` as the reader.
pub fn zip_entries<'a>(archive: &'a [u8], program: &str) -> Result<Vec<ZipEntry<'a>>, String> {
    let lowest = archive.len().saturating_sub(END_SIZE + MAX_COMMENT);
    let end = (lowest..=archive.len().saturating_sub(END_SIZE))
        .rev()
        .filter(|_| archive.len() >= END_SIZE)
        .find(|at| u32_at(archive, *at).ok() == Some(END_OF_DIRECTORY))
        .ok_or_else(|| "not a zip archive: no end of its central directory".to_string())?;
    let count = u16_at(archive, end + 10)?;
    let start = u32_at(archive, end + 16)?;
    if start == ZIP64_MARK {
        return Err(format!("a Zip64 archive, which {program} does not read"));
    }
    let mut at = start as usize;
    let mut entries = Vec::new();
    for _ in 0..count {
        if u32_at(archive, at).ok() != Some(CENTRAL_HEADER) {
            return Err("a damaged zip archive: its central directory is cut short".to_string());
        }
        let flags = u16_at(archive, at + 8)?;
        let method = u16_at(archive, at + 10)?;
        let packed = u32_at(archive, at + 20)?;
        let size = u32_at(archive, at + 24)?;
        let name_length = u16_at(archive, at + 28)? as usize;
        let extra_length = u16_at(archive, at + 30)? as usize;
        let comment_length = u16_at(archive, at + 32)? as usize;
        let local = u32_at(archive, at + 42)?;
        let name_start = at + CENTRAL_SIZE;
        let name_bytes = archive
            .get(name_start..name_start + name_length)
            .ok_or_else(|| {
                "a damaged zip archive: its central directory is cut short".to_string()
            })?;
        let name = String::from_utf8_lossy(name_bytes).into_owned();
        at += CENTRAL_SIZE + name_length + extra_length + comment_length;
        if packed == ZIP64_MARK || size == ZIP64_MARK || local == ZIP64_MARK {
            return Err(format!(
                "{name}: a Zip64 entry, which {program} does not read"
            ));
        }
        if flags & ENCRYPTED != 0 {
            return Err(format!("{name}: an encrypted entry"));
        }
        if method != STORED && method != DEFLATED {
            return Err(format!(
                "{name}: compression method {method}, which {program} does not read"
            ));
        }
        entries.push(ZipEntry {
            directory: name.ends_with('/'),
            name,
            archive,
            method,
            packed: packed as usize,
            size: size as usize,
            local: local as usize,
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A zip archive of the files given, deflated, as APPNOTE.TXT 4.3 lays it out.
    fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut locals = Vec::new();
        let mut centrals = Vec::new();
        for (name, data) in files {
            let mut encoder =
                flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
            encoder.write_all(data).unwrap();
            let packed = encoder.finish().unwrap();
            let offset = locals.len() as u32;
            let mut local = vec![0u8; LOCAL_SIZE];
            local[0..4].copy_from_slice(&LOCAL_HEADER.to_le_bytes());
            local[8..10].copy_from_slice(&DEFLATED.to_le_bytes());
            local[18..22].copy_from_slice(&(packed.len() as u32).to_le_bytes());
            local[22..26].copy_from_slice(&(data.len() as u32).to_le_bytes());
            local[26..28].copy_from_slice(&(name.len() as u16).to_le_bytes());
            locals.extend(local);
            locals.extend(name.as_bytes());
            locals.extend(&packed);
            let mut central = vec![0u8; CENTRAL_SIZE];
            central[0..4].copy_from_slice(&CENTRAL_HEADER.to_le_bytes());
            central[10..12].copy_from_slice(&DEFLATED.to_le_bytes());
            central[20..24].copy_from_slice(&(packed.len() as u32).to_le_bytes());
            central[24..28].copy_from_slice(&(data.len() as u32).to_le_bytes());
            central[28..30].copy_from_slice(&(name.len() as u16).to_le_bytes());
            central[42..46].copy_from_slice(&offset.to_le_bytes());
            centrals.extend(central);
            centrals.extend(name.as_bytes());
        }
        let mut end = vec![0u8; END_SIZE];
        end[0..4].copy_from_slice(&END_OF_DIRECTORY.to_le_bytes());
        end[8..10].copy_from_slice(&(files.len() as u16).to_le_bytes());
        end[10..12].copy_from_slice(&(files.len() as u16).to_le_bytes());
        end[12..16].copy_from_slice(&(centrals.len() as u32).to_le_bytes());
        end[16..20].copy_from_slice(&(locals.len() as u32).to_le_bytes());
        let mut out = locals;
        out.extend(centrals);
        out.extend(end);
        out
    }

    #[test]
    fn reads_deflated_entries() {
        let archive = zip(&[("dir/", b""), ("dir/a.txt", b"hello hello hello")]);
        let entries = zip_entries(&archive, "code-graph").unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].directory);
        assert_eq!(entries[1].read().unwrap(), b"hello hello hello");
    }

    #[test]
    fn refuses_what_is_not_a_zip() {
        assert_eq!(
            zip_entries(b"plain text", "code-graph").unwrap_err(),
            "not a zip archive: no end of its central directory"
        );
    }
}
