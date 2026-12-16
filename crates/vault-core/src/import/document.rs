//! A document's paragraphs and tables (Word, PDF, Excel) turned into items. A table with a header row
//! (名称 / 账号 / 密码 ...) is read like a CSV file with that header; other tables, and the paragraphs, are read
//! as labelled text (账号：…).

use super::Source;
use super::csv_formats;
use super::labeled::{self, Line};
use crate::model::ItemData;

pub enum Block {
    Line(Line),
    Table(Vec<Vec<String>>),
}

/// How far down a table its header may be (below a caption or a blank row).
const HEADER_SEARCH_ROWS: usize = 10;

/// The items in a document's blocks, in document order.
pub fn items(blocks: Vec<Block>, source: Source) -> Vec<ItemData> {
    let mut out = vec![];
    let mut lines: Vec<Line> = vec![];
    for block in blocks {
        match block {
            Block::Line(l) => lines.push(l),
            Block::Table(rows) => {
                let header = |r: &Vec<String>| csv_formats::is_table_header(r) && !label_value_pairs(r);
                match rows.iter().take(HEADER_SEARCH_ROWS).position(header) {
                    Some(h) => {
                        out.extend(labeled::items(&std::mem::take(&mut lines)));
                        out.extend(csv_formats::table_items(&rows[h], &rows[h + 1..], source));
                    }
                    // Label / value tables (账号 | zs) and anything else: their rows are read as lines.
                    None => {
                        for (n, row) in rows.iter().enumerate() {
                            if let Some(text) = row_line(row) {
                                lines.push(Line::new(text, n == 0));
                            }
                        }
                    }
                }
            }
        }
    }
    out.extend(labeled::items(&lines));
    out
}

/// "账号 | zs | 密码 | pw": every label is followed by its value, so the row is not a header even though it
/// names two columns.
pub(super) fn label_value_pairs(cells: &[String]) -> bool {
    let labels: Vec<usize> = (0..cells.len()).filter(|&i| labeled::is_label(&cells[i])).collect();
    !labels.is_empty()
        && labels.iter().all(|&i| cells.get(i + 1).is_some_and(|v| !v.trim().is_empty() && !labeled::is_label(v)))
}

/// A table row as a line of text: a label cell and the cell after it become "label：value".
pub(super) fn row_line(cells: &[String]) -> Option<String> {
    let mut parts: Vec<String> = vec![];
    let mut i = 0;
    while i < cells.len() {
        let c = cells[i].trim();
        let next = cells.get(i + 1).map(|n| n.trim());
        if labeled::is_label(c) && next.is_some_and(|n| !labeled::is_label(n)) {
            parts.push(format!("{}：{}", c.trim_end_matches([':', '：']).trim(), next.unwrap_or("")));
            i += 2;
        } else {
            if !c.is_empty() {
                parts.push(c.to_string());
            }
            i += 1;
        }
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(cells: &[&str]) -> Vec<String> {
        cells.iter().map(|c| c.to_string()).collect()
    }

    fn line(t: &str) -> Block {
        Block::Line(Line::new(t, false))
    }

    fn logins(items: &[ItemData]) -> Vec<(&str, &str, &str)> {
        items.iter().map(|i| (i.title.as_str(), i.username.as_str(), i.password.as_str())).collect()
    }

    #[test]
    fn a_table_header_below_a_caption() {
        let rows = vec![
            row(&["公司账号汇总"]),
            row(&["序号", "平台", "网址", "账号", "密码", "备注"]),
            row(&["1", "CSDN", "https://csdn.net", "zs", "pw1", ""]),
            row(&["2", "B站", "bilibili.com", "13800000000", "pw2", "运营号"]),
        ];
        let v = items(vec![Block::Table(rows)], Source::Excel);
        assert_eq!(logins(&v), vec![("CSDN", "zs", "pw1"), ("B站", "13800000000", "pw2")]);
        assert_eq!(v[0].urls, vec!["https://csdn.net"]);
        assert_eq!(v[1].notes, "运营号");
        assert!(v.iter().all(|i| i.fields.is_empty()), "a row number column is not kept");
    }

    #[test]
    fn header_cells_padded_with_spaces_or_ending_in_a_colon() {
        let rows = vec![row(&["名  称", "账 号：", "密码"]), row(&["知乎", "zh", "p"])];
        assert_eq!(logins(&items(vec![Block::Table(rows)], Source::Word)), vec![("知乎", "zh", "p")]);
    }

    #[test]
    fn a_header_repeated_on_the_next_page_is_not_an_item() {
        let rows = vec![
            row(&["名称", "账号", "密码"]),
            row(&["a", "u1", "p1"]),
            row(&["名称", "账号", "密码"]),
            row(&["b", "u2", "p2"]),
        ];
        assert_eq!(logins(&items(vec![Block::Table(rows)], Source::Pdf)), vec![("a", "u1", "p1"), ("b", "u2", "p2")]);
    }

    #[test]
    fn tables_of_labels_and_values() {
        let v = items(
            vec![
                Block::Table(vec![row(&["平台", "CSDN"]), row(&["账号", "zs"]), row(&["密码", "pw"])]),
                Block::Table(vec![row(&["平台", "知乎"]), row(&["账号", "zh"]), row(&["密码：", "pw2"])]),
                Block::Table(vec![row(&["账号", "x", "密码", "y"])]),
            ],
            Source::Word,
        );
        assert_eq!(logins(&v), vec![("CSDN", "zs", "pw"), ("知乎", "zh", "pw2"), ("x", "x", "y")]);
    }

    #[test]
    fn paragraphs_and_tables_keep_their_order() {
        let v = items(
            vec![
                line("CSDN"),
                line("账号：zs"),
                line("密码：pw"),
                Block::Table(vec![row(&["名称", "账号", "密码"]), row(&["知乎", "zh", "p2"])]),
                line("B站"),
                line("账号：b"),
                line("密码：p3"),
            ],
            Source::Word,
        );
        assert_eq!(logins(&v), vec![("CSDN", "zs", "pw"), ("知乎", "zh", "p2"), ("B站", "b", "p3")]);
    }

    #[test]
    fn a_table_without_a_header_or_labels_is_not_guessed() {
        assert!(items(vec![Block::Table(vec![row(&["CSDN", "zs", "pw"])])], Source::Excel).is_empty());
    }
}
