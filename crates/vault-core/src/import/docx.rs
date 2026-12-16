//! Word documents (.docx). The body's paragraphs and tables are read in order; a line break inside a paragraph
//! (Shift+Enter) starts a new line too.

use std::io::{Cursor, Read};

use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};

use super::document::{self, Block};
use super::labeled::Line;
use super::{ParsedImport, Source, no_accounts};
use crate::error::{Error, Result};
use crate::i18n::tr;

/// Upper bound for the decompressed document text, guarding against zip bombs.
const MAX_XML_BYTES: u64 = 64 * 1024 * 1024;

pub fn parse(bytes: &[u8]) -> Result<ParsedImport> {
    let xml = document_xml(bytes)?;
    let items = document::items(blocks(&xml)?, Source::Word);
    if items.is_empty() {
        return Err(no_accounts());
    }
    Ok(ParsedImport { source: Some(Source::Word), items, ..Default::default() })
}

fn damaged() -> Error {
    Error::Import(
        tr("Word 文件已损坏，无法读取", "The Word file is damaged and cannot be read", "Word ファイルが破損しているため読み取れません")
            .into(),
    )
}

fn document_xml(bytes: &[u8]) -> Result<String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| damaged())?;
    let mut entry = zip.by_name("word/document.xml").map_err(|_| damaged())?;
    let mut buf = Vec::new();
    entry.by_ref().take(MAX_XML_BYTES).read_to_end(&mut buf).map_err(|_| damaged())?;
    String::from_utf8(buf).map_err(|_| damaged())
}

#[derive(Default)]
struct Table {
    rows: Vec<Vec<String>>,
    row: Vec<String>,
    cell: Option<String>,
    /// Columns the current cell spans (w:gridSpan).
    span: usize,
}

#[derive(Default)]
struct Walker {
    blocks: Vec<Block>,
    /// An empty paragraph (or a table) came before the next line.
    gap: bool,
    /// Text of the paragraph being read; paragraphs inside text boxes add to it.
    para: String,
    para_depth: usize,
    run_depth: usize,
    in_text: bool,
    tables: Vec<Table>,
}

impl Walker {
    fn text(&mut self, s: &str) {
        if self.in_text {
            self.para.push_str(s);
        }
    }

    fn end_paragraph(&mut self) {
        let text = std::mem::take(&mut self.para);
        if let Some(t) = self.tables.last_mut() {
            // A cell can hold several paragraphs.
            if let Some(cell) = t.cell.as_mut() {
                if !cell.is_empty() && !text.trim().is_empty() {
                    cell.push('\n');
                }
                cell.push_str(text.trim());
            }
            return;
        }
        let lines: Vec<&str> = text.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
        if lines.is_empty() {
            self.gap = true;
        }
        for (n, l) in lines.into_iter().enumerate() {
            self.blocks.push(Block::Line(Line::new(l, n == 0 && self.gap)));
        }
        if !text.trim().is_empty() {
            self.gap = false;
        }
    }

    fn start(&mut self, e: &BytesStart, empty: bool) {
        match e.local_name().as_ref() {
            "p" if empty => self.end_paragraph(),
            "p" => {
                if self.para_depth > 0 {
                    self.para.push('\n');
                }
                self.para_depth += 1;
            }
            "r" if !empty => self.run_depth += 1,
            "t" if !empty => self.in_text = true,
            // Tab and line break characters (a w:tab inside w:tabs is a tab stop, not text).
            "tab" if self.run_depth > 0 => self.para.push('\t'),
            "br" | "cr" if self.run_depth > 0 => self.para.push('\n'),
            "tbl" if !empty => self.tables.push(Table::default()),
            "tr" => {
                if let Some(t) = self.tables.last_mut() {
                    t.row.clear();
                }
            }
            "tc" if !empty => {
                if let Some(t) = self.tables.last_mut() {
                    t.cell = Some(String::new());
                    t.span = 1;
                }
            }
            "gridSpan" => {
                let n = e
                    .attributes()
                    .flatten()
                    .find(|a| a.key.local_name().as_ref() == "val")
                    .and_then(|a| a.value.trim().parse::<usize>().ok());
                if let (Some(t), Some(n)) = (self.tables.last_mut(), n) {
                    t.span = n.clamp(1, 64);
                }
            }
            _ => {}
        }
    }

    fn end(&mut self, name: &str) {
        match name {
            "p" => {
                self.para_depth = self.para_depth.saturating_sub(1);
                if self.para_depth == 0 {
                    self.end_paragraph();
                }
            }
            "r" => self.run_depth = self.run_depth.saturating_sub(1),
            "t" => self.in_text = false,
            "tc" => {
                if let Some(t) = self.tables.last_mut() {
                    let cell = t.cell.take().unwrap_or_default();
                    t.row.push(cell);
                    // A cell merged across columns keeps the next cells under their own headers.
                    for _ in 1..t.span {
                        t.row.push(String::new());
                    }
                }
            }
            "tr" => {
                if let Some(t) = self.tables.last_mut() {
                    let row = std::mem::take(&mut t.row);
                    t.rows.push(row);
                }
            }
            "tbl" => {
                let Some(done) = self.tables.pop() else { return };
                match self.tables.last_mut().and_then(|t| t.cell.as_mut()) {
                    // A table inside a cell: its text joins the cell.
                    Some(cell) => {
                        for row in done.rows {
                            cell.push('\n');
                            cell.push_str(&row.join(" "));
                        }
                    }
                    None => {
                        self.blocks.push(Block::Table(done.rows));
                        self.gap = true;
                    }
                }
            }
            _ => {}
        }
    }
}

fn blocks(xml: &str) -> Result<Vec<Block>> {
    let mut reader = Reader::from_str(xml);
    let mut w = Walker::default();
    loop {
        match reader.read_event().map_err(|_| damaged())? {
            Event::Start(e) => w.start(&e, false),
            Event::Empty(e) => w.start(&e, true),
            Event::End(e) => w.end(e.local_name().as_ref()),
            Event::Text(t) => {
                let s = quick_xml::escape::unescape(&t).map_err(|_| damaged())?;
                w.text(&s);
            }
            Event::CData(c) => w.text(&c),
            Event::GeneralRef(r) => {
                let ch = match r.resolve_char_ref().map_err(|_| damaged())? {
                    Some(c) => Some(c),
                    None => match &*r {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        _ => None,
                    },
                };
                if let Some(c) = ch {
                    w.text(c.encode_utf8(&mut [0; 4]));
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(w.blocks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::Source;
    use crate::import::fixtures::{self, para, table};

    fn logins(p: &ParsedImport) -> Vec<(&str, &str, &str)> {
        p.items.iter().map(|i| (i.title.as_str(), i.username.as_str(), i.password.as_str())).collect()
    }

    #[test]
    fn paragraphs_tables_and_line_breaks_in_document_order() {
        let body = [
            para("公司账号"),
            para("CSDN"),
            para("账号：zs"),
            para("密码：pw"),
            para(""),
            table(&[&["名称", "账号", "密码"], &["知乎", "zh", "p2"]]),
            para("B站"),
            // Text split over runs, an entity, and a Shift+Enter line break inside one paragraph.
            "<w:p><w:pPr><w:tabs><w:tab w:val=\"left\" w:pos=\"720\"/></w:tabs></w:pPr><w:r><w:t>账号：</w:t></w:r><w:r><w:t>b&amp;b</w:t></w:r>\
             <w:r><w:br/><w:t>密码：p3</w:t></w:r></w:p>"
                .to_string(),
        ]
        .concat();
        let p = parse(&fixtures::docx(&body)).unwrap();
        assert_eq!(p.source, Some(Source::Word));
        assert_eq!(logins(&p), vec![("CSDN", "zs", "pw"), ("知乎", "zh", "p2"), ("B站", "b&b", "p3")]);
    }

    #[test]
    fn label_tables_and_cells_merged_across_columns() {
        let kv = table(&[&["平台", "抖音"], &["账号", "dy"], &["密码", "dy_pw"]]);
        let cell = |t: &str| format!("<w:tc>{}</w:tc>", para(t));
        let merged = format!(
            "<w:tbl><w:tr>{}{}{}{}</w:tr><w:tr><w:tc><w:tcPr><w:gridSpan w:val=\"2\"/></w:tcPr>{}</w:tc>{}{}</w:tr></w:tbl>",
            cell("名称"),
            cell("账号"),
            cell("密码"),
            cell("备注"),
            para("合并的格子"),
            cell("pw9"),
            cell("n"),
        );
        let p = parse(&fixtures::docx(&format!("{kv}{merged}"))).unwrap();
        assert_eq!(logins(&p), vec![("抖音", "dy", "dy_pw"), ("合并的格子", "", "pw9")]);
        assert_eq!(p.items[1].notes, "n", "the cell after a merged one stays in its column");
    }

    #[test]
    fn documents_without_accounts_and_other_archives_are_errors() {
        assert!(parse(&fixtures::docx(&para("会议纪要：明天开会"))).is_err());
        assert!(parse(&fixtures::zip(&[("a.txt", "x".into())])).is_err());
    }
}
