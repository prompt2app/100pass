//! Byte-level decoding: BOMs, UTF-16 exports (common on Windows) and clear errors otherwise.

use crate::error::{Error, Result};
use crate::i18n::tr;

/// Largest export we accept. Real vaults are far smaller; this guards memory use.
pub const MAX_IMPORT_BYTES: usize = 100 * 1024 * 1024;

/// Any import file: at most [`MAX_IMPORT_BYTES`].
pub fn check_size(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err(Error::Import(
            tr(
                "文件太大（超过 100 MB），请分批导出",
                "The file is too large (over 100 MB). Please export it in smaller batches",
                "ファイルが大きすぎます（100 MB を超えています）。分けてエクスポートしてください",
            )
            .into(),
        ));
    }
    Ok(())
}

pub fn decode(bytes: &[u8]) -> Result<String> {
    check_size(bytes)?;
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return utf8(rest);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return utf16(rest, false);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return utf16(rest, true);
    }
    // UTF-16 without a BOM: ASCII-heavy text has a NUL in every other byte.
    if bytes.len() >= 4 {
        let even_nul = bytes.iter().step_by(2).filter(|&&b| b == 0).count();
        let odd_nul = bytes.iter().skip(1).step_by(2).filter(|&&b| b == 0).count();
        if odd_nul > bytes.len() / 4 && even_nul == 0 {
            return utf16(bytes, false);
        }
        if even_nul > bytes.len() / 4 && odd_nul == 0 {
            return utf16(bytes, true);
        }
    }
    utf8(bytes)
}

fn utf8(bytes: &[u8]) -> Result<String> {
    std::str::from_utf8(bytes).map(str::to_owned).map_err(|_| {
        Error::Import(
            tr(
                "文件不是 UTF-8 或 UTF-16 编码。请用记事本或 Excel 另存为 UTF-8 后再导入",
                "The file is not UTF-8 or UTF-16 encoded. Save it as UTF-8 in Notepad or Excel, then import it again",
                "ファイルが UTF-8 でも UTF-16 でもありません。メモ帳や Excel で UTF-8 として保存してから、もう一度インポートしてください",
            )
            .into(),
        )
    })
}

fn utf16(bytes: &[u8], big_endian: bool) -> Result<String> {
    if !bytes.len().is_multiple_of(2) {
        return Err(Error::Import(
            tr(
                "UTF-16 文件长度不对，可能已损坏",
                "The UTF-16 file has an invalid length; it may be damaged",
                "UTF-16 ファイルの長さが正しくありません。破損している可能性があります",
            )
            .into(),
        ));
    }
    let (pairs, _) = bytes.as_chunks::<2>();
    let units: Vec<u16> = pairs
        .iter()
        .map(|c| {
            if big_endian {
                u16::from_be_bytes(*c)
            } else {
                u16::from_le_bytes(*c)
            }
        })
        .collect();
    String::from_utf16(&units).map_err(|_| {
        Error::Import(
            tr(
                "UTF-16 文件内容无法解码",
                "The UTF-16 file content could not be decoded",
                "UTF-16 ファイルの内容をデコードできません",
            )
            .into(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_bom_and_utf16() {
        assert_eq!(decode(b"\xEF\xBB\xBFa,b").unwrap(), "a,b");
        let le: Vec<u8> = "名称,b\r\n"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        let mut with_bom = vec![0xFF, 0xFE];
        with_bom.extend_from_slice(&le);
        assert_eq!(decode(&with_bom).unwrap(), "名称,b\r\n");
        let be: Vec<u8> = "a,b\n"
            .encode_utf16()
            .flat_map(|u| u.to_be_bytes())
            .collect();
        assert_eq!(decode(&be).unwrap(), "a,b\n");
        let le_nobom: Vec<u8> = "name,url\n"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        assert_eq!(decode(&le_nobom).unwrap(), "name,url\n");
    }

    #[test]
    fn rejects_garbage_without_panicking() {
        assert!(decode(&[0xFF, 0xFE, 0x41]).is_err());
        assert!(decode(&[0x80, 0x81, 0x82, 0x83]).is_err());
        assert!(decode(&[]).unwrap().is_empty());
    }
}
