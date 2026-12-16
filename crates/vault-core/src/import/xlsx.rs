//! Spreadsheets: Excel (.xlsx, .xlsm, .xlsb and the old .xls) and OpenDocument (.ods). Each sheet is a table:
//! one with a header row (名称 / 账号 / 密码 ...) is read like a CSV file, any other row by row as labelled text.

use std::io::Cursor;

use calamine::{Data, Reader, open_workbook_auto_from_rs};

use super::document::{self, Block};
use super::{ParsedImport, Source, no_accounts};
use crate::error::{Error, Result};
use crate::i18n::{tr, trf};

pub fn parse(bytes: &[u8]) -> Result<ParsedImport> {
    let mut book = open_workbook_auto_from_rs(Cursor::new(bytes)).map_err(|_| {
        Error::Import(tr(
            "无法读取这个表格文件，可能已损坏或设置了打开密码。请用 Excel 或 WPS 打开后另存为 .xlsx（不设密码）再导入",
            "Could not read this spreadsheet. It may be damaged or protected with a password. Open it in Excel or WPS, save it as .xlsx without a password, then import that file",
            "この表計算ファイルを読み取れません。破損しているか、パスワードが設定されている可能性があります。Excel や WPS で開いてパスワードなしの .xlsx として保存し、そのファイルをインポートしてください",
        ).into())
    })?;
    let mut out = ParsedImport { source: Some(Source::Excel), ..Default::default() };
    for name in book.sheet_names() {
        let Ok(range) = book.worksheet_range(&name) else {
            out.warnings.push(trf(
                "工作表「{name}」读取失败，已跳过",
                "Could not read the sheet “{name}”; it was skipped",
                "シート「{name}」を読み取れなかったため、スキップしました",
                &[("name", &name)],
            ));
            continue;
        };
        let rows: Vec<Vec<String>> = range.rows().map(|r| r.iter().map(cell_text).collect()).collect();
        if rows.iter().all(|r| r.iter().all(|c| c.is_empty())) {
            continue;
        }
        let items = document::items(vec![Block::Table(rows)], Source::Excel);
        if items.is_empty() {
            out.warnings.push(trf(
                "工作表「{name}」里没有找到账号密码，已跳过",
                "No accounts were found in the sheet “{name}”; it was skipped",
                "シート「{name}」にアカウントが見つからなかったため、スキップしました",
                &[("name", &name)],
            ));
        }
        out.items.extend(items);
    }
    if out.items.is_empty() {
        return Err(no_accounts());
    }
    Ok(out)
}

/// A cell as it was typed: 13800000000 and 123456 stay digits, not 1.38e10 or 123456.0.
fn cell_text(c: &Data) -> String {
    match c {
        Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s) => s.trim().to_string(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) if f.fract() == 0.0 && f.abs() < 1e15 => format!("{}", *f as i64),
        Data::Float(f) => f.to_string(),
        Data::Bool(b) => b.to_string(),
        Data::DateTime(d) => d.to_string(),
        Data::Error(_) | Data::Empty => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::Source;
    use crate::import::fixtures;

    #[test]
    fn every_sheet_with_accounts_numbers_kept_as_typed() {
        let book = fixtures::xlsx(&[
            (
                "账号",
                vec![
                    vec!["公司账号汇总"],
                    vec!["平台", "网址", "账号", "密码", "备注"],
                    vec!["CSDN", "https://csdn.net", "zs", "pw1", "公司号"],
                    // A phone number and an all-digit password are stored as numbers.
                    vec!["B站", "bilibili.com", "13800000000", "123456", ""],
                ],
            ),
            ("说明", vec![vec!["这个表格记录公司账号"]]),
            ("知乎", vec![vec!["名称", "用户名", "密码"], vec!["知乎", "zh", "pw3"]]),
        ]);
        let p = parse(&book).unwrap();
        assert_eq!(p.source, Some(Source::Excel));
        let got: Vec<(&str, &str, &str)> =
            p.items.iter().map(|i| (i.title.as_str(), i.username.as_str(), i.password.as_str())).collect();
        assert_eq!(got, vec![("CSDN", "zs", "pw1"), ("B站", "13800000000", "123456"), ("知乎", "zh", "pw3")]);
        assert_eq!(p.items[0].notes, "公司号");
        // The sheet without accounts is mentioned, not silently skipped.
        assert!(p.warnings.iter().any(|w| w.contains("说明")), "{:?}", p.warnings);
    }

    #[test]
    fn a_workbook_without_accounts_is_an_error_not_an_empty_import() {
        let book = fixtures::xlsx(&[("Sheet1", vec![vec!["月份", "收入"], vec!["1月", "100"]])]);
        assert!(parse(&book).is_err());
        assert!(parse(b"PK\x03\x04 not really a workbook").is_err());
    }
}
