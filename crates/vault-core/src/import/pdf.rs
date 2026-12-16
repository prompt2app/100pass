//! PDF documents. A PDF only says where each piece of text is drawn, so lines and cells are laid out again from
//! the positions: pieces on the same baseline make a line, and a wide gap between them starts a new cell.
//! A line of cells naming known columns (名称 / 账号 / 密码 ...) starts a table, whose rows are matched to the
//! header's columns by position; everything else is read as labelled text (账号：…).

use std::collections::HashMap;

use lopdf::content::Content;
use lopdf::{Dictionary, Document, Encoding, Object, ObjectId};

use super::csv_formats;
use super::document::{self, Block};
use super::labeled::{self, Line};
use super::{ParsedImport, Source, no_accounts};
use crate::error::{Error, Result};
use crate::i18n::{tr, trf};

/// Pages read at most: a list of accounts is far shorter.
const MAX_PAGES: usize = 500;
/// Upper bound for one decompressed stream (a page, a form, a font's map), guarding against zip bombs.
const MAX_STREAM: usize = 32 * 1024 * 1024;
/// Pieces of text read at most, over the whole file.
const MAX_RUNS: usize = 200_000;
/// How deeply forms (drawn with `Do`) may nest; a form drawing itself stops here.
const MAX_FORM_DEPTH: usize = 6;

pub fn parse(bytes: &[u8]) -> Result<ParsedImport> {
    let doc = Document::load_mem(bytes).map_err(|_| damaged())?;
    // Loading already decrypted files that open without a password (restricted only by an owner password).
    if doc.is_encrypted() && doc.authenticate_password("").is_err() {
        return Err(Error::Import(tr(
            "这个 PDF 设置了打开密码，暂不支持。请在 PDF 阅读器里去掉密码（或另存一份不加密的）后再导入",
            "This PDF needs a password to open, which is not supported. Remove the password in your PDF reader (or save an unprotected copy), then import that file",
            "この PDF は開くときにパスワードが必要なため、読み取れません。PDF ビューアでパスワードを解除する（または保護なしのコピーを保存する）と、インポートできます",
        ).into()));
    }
    let pages = doc.get_pages();
    if pages.is_empty() {
        return Err(damaged());
    }
    let mut runs_left = MAX_RUNS;
    let mut all: Vec<PdfLine> = vec![];
    let mut blank = 0;
    let read = pages.len().min(MAX_PAGES);
    for (n, &id) in pages.values().take(MAX_PAGES).enumerate() {
        let runs = page_runs(&doc, id, runs_left);
        runs_left = runs_left.saturating_sub(runs.len());
        if runs.is_empty() {
            blank += 1;
        }
        all.extend(lines(n, runs));
    }
    if blank == read {
        return Err(Error::Import(tr(
            "这个 PDF 里没有可以读取的文字（可能是扫描件或图片）。请导入原来的 Word、Excel 文件，或把内容复制到文本文件里再导入",
            "This PDF has no text that can be read (it may be a scan or an image). Import the original Word or Excel file instead, or copy the content into a text file and import that",
            "この PDF には読み取れる文字がありません（スキャンや画像の可能性があります）。元の Word や Excel ファイルをインポートするか、内容をテキストファイルにコピーしてインポートしてください",
        ).into()));
    }
    let items = document::items(blocks(all), Source::Pdf);
    if items.is_empty() {
        return Err(no_accounts());
    }
    let mut out = ParsedImport { source: Some(Source::Pdf), items, ..Default::default() };
    if blank > 0 {
        out.warnings.push(trf(
            "有 {n} 页没有可以读取的文字（可能是扫描的图片），这些页上的内容没有导入",
            "{n} pages have no text that can be read (they may be scanned images); nothing on them was imported",
            "{n} ページに読み取れる文字がありません（スキャン画像の可能性があります）。これらのページの内容はインポートされていません",
            &[("n", &blank.to_string())],
        ));
    }
    if pages.len() > MAX_PAGES {
        out.warnings.push(trf(
            "PDF 超过 {max} 页，只读取了前 {max} 页",
            "The PDF has more than {max} pages; only the first {max} were read",
            "PDF が {max} ページを超えているため、最初の {max} ページだけを読み取りました",
            &[("max", &MAX_PAGES.to_string())],
        ));
    }
    Ok(out)
}

fn damaged() -> Error {
    Error::Import(
        tr("PDF 文件已损坏，无法读取", "The PDF file is damaged and cannot be read", "PDF ファイルが破損しているため読み取れません")
            .into(),
    )
}

// ---------- drawing the text again ----------

type Matrix = [f64; 6];
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// `m` × `n`, as PDF composes transformations.
fn mul(m: &Matrix, n: &Matrix) -> Matrix {
    [
        m[0] * n[0] + m[1] * n[2],
        m[0] * n[1] + m[1] * n[3],
        m[2] * n[0] + m[3] * n[2],
        m[2] * n[1] + m[3] * n[3],
        m[4] * n[0] + m[5] * n[2] + n[4],
        m[4] * n[1] + m[5] * n[3] + n[5],
    ]
}

fn translate(x: f64, y: f64) -> Matrix {
    [1.0, 0.0, 0.0, 1.0, x, y]
}

fn apply(m: &Matrix, x: f64, y: f64) -> (f64, f64) {
    (x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5])
}

fn num(o: &Object) -> Option<f64> {
    match o {
        Object::Integer(i) => Some(*i as f64),
        Object::Real(r) => Some(*r),
        _ => None,
    }
}

fn matrix(a: &[Object]) -> Option<Matrix> {
    let v: Vec<f64> = a.iter().filter_map(num).collect();
    (v.len() == 6).then(|| [v[0], v[1], v[2], v[3], v[4], v[5]])
}

/// A piece of text as drawn: where it starts and ends on its baseline (page points), and its size on the page.
#[derive(Debug, Clone)]
struct Run {
    x0: f64,
    x1: f64,
    y: f64,
    size: f64,
    text: String,
}

struct Font<'a> {
    encoding: Encoding<'a>,
    /// Two-byte character codes (Type0 fonts such as Identity-H), not one.
    wide: bool,
    widths: HashMap<u32, f64>,
    /// Width of a code missing from `widths`, in 1/1000 of the font size.
    default_width: f64,
}

fn font<'a>(doc: &'a Document, dict: &'a Dictionary) -> Option<Font<'a>> {
    let encoding = dict.get_font_encoding_with_limit(doc, MAX_STREAM).ok()?;
    let name = |key: &[u8]| dict.get(key).and_then(Object::as_name).unwrap_or(b"");
    if name(b"Subtype") == b"Type0" {
        let mut f = Font { encoding, wide: true, widths: HashMap::new(), default_width: 1000.0 };
        let descendant = dict
            .get_deref(b"DescendantFonts", doc)
            .and_then(Object::as_array)
            .ok()
            .and_then(|a| a.first())
            .and_then(|o| doc.dereference(o).ok())
            .and_then(|(_, o)| o.as_dict().ok());
        if let Some(d) = descendant {
            if let Some(dw) = d.get(b"DW").ok().and_then(num) {
                f.default_width = dw;
            }
            if let Ok(w) = d.get_deref(b"W", doc).and_then(Object::as_array) {
                cid_widths(doc, w, &mut f.widths);
            }
        }
        return Some(f);
    }
    // Simple fonts. The standard fonts (Helvetica ...) come without widths: about half an em on average.
    let mut f = Font { encoding, wide: false, widths: HashMap::new(), default_width: 500.0 };
    if name(b"BaseFont").starts_with(b"Courier") {
        f.default_width = 600.0;
    }
    if let Some(w) = dict
        .get_deref(b"FontDescriptor", doc)
        .and_then(Object::as_dict)
        .ok()
        .and_then(|d| d.get(b"MissingWidth").ok().and_then(num))
        .filter(|w| *w > 0.0)
    {
        f.default_width = w;
    }
    let first = dict.get(b"FirstChar").ok().and_then(num).unwrap_or(0.0).max(0.0) as u32;
    if let Ok(ws) = dict.get_deref(b"Widths", doc).and_then(Object::as_array) {
        for (i, w) in ws.iter().take(256).enumerate() {
            if let Some(w) = doc.dereference(w).ok().and_then(|(_, o)| num(o)) {
                f.widths.insert(first + i as u32, w);
            }
        }
    }
    Some(f)
}

/// A CID font's W array: `c [w1 w2 ...]` (widths from c on) or `c_first c_last w` (one width for a range).
fn cid_widths(doc: &Document, w: &[Object], out: &mut HashMap<u32, f64>) {
    let mut i = 0;
    while i < w.len() && out.len() < 65_536 {
        let Some(first) = num(&w[i]).map(|f| f.max(0.0) as u32) else { break };
        match w.get(i + 1).and_then(|o| doc.dereference(o).ok()).map(|(_, o)| o) {
            Some(Object::Array(list)) => {
                for (k, x) in list.iter().take(65_536).enumerate() {
                    if let Some(x) = num(x) {
                        out.insert(first.saturating_add(k as u32), x);
                    }
                }
                i += 2;
            }
            Some(o) => {
                let (Some(last), Some(x)) = (num(o), w.get(i + 2).and_then(num)) else { break };
                let last = (last.max(0.0) as u32).min(first.saturating_add(65_535));
                for c in first..=last {
                    out.insert(c, x);
                }
                i += 3;
            }
            None => break,
        }
    }
}

fn fonts_in<'a>(doc: &'a Document, resources: Option<&'a Dictionary>) -> HashMap<Vec<u8>, Font<'a>> {
    let mut out = HashMap::new();
    let Some(dict) = resources.and_then(|r| r.get_deref(b"Font", doc).and_then(Object::as_dict).ok()) else { return out };
    for (name, v) in dict.iter() {
        if let Some(f) = doc.dereference(v).ok().and_then(|(_, o)| o.as_dict().ok()).and_then(|d| font(doc, d)) {
            out.insert(name.clone(), f);
        }
    }
    out
}

/// The page's resource dictionaries: its own, then the ones it inherits.
fn page_resources(doc: &Document, page: ObjectId) -> Vec<&Dictionary> {
    let Ok((own, inherited)) = doc.get_page_resources(page) else { return vec![] };
    own.into_iter().chain(inherited.iter().filter_map(|id| doc.get_dictionary(*id).ok())).collect()
}

fn page_runs(doc: &Document, page: ObjectId, limit: usize) -> Vec<Run> {
    let Ok(content) = doc.get_page_content_with_limit(page, MAX_STREAM) else { return vec![] };
    let mut fonts = HashMap::new();
    for (name, dict) in doc.get_page_fonts(page).unwrap_or_default() {
        if let Some(f) = font(doc, dict) {
            fonts.insert(name, f);
        }
    }
    let mut runs = vec![];
    read_content(doc, &content, &fonts, &page_resources(doc, page), IDENTITY, 0, limit, &mut runs);
    // Text drawn off the page (the rest of a merged cell cut at the page edge) is not seen in a viewer.
    if let Some([x0, y0, x1, y1]) = page_box(doc, page) {
        runs.retain(|r| r.x1 > x0.min(x1) && r.x0 < x0.max(x1) && r.y > y0.min(y1) - r.size && r.y < y0.max(y1));
    }
    runs
}

/// The page's visible area (CropBox, else MediaBox), from the page or the page tree above it.
fn page_box(doc: &Document, page: ObjectId) -> Option<[f64; 4]> {
    let mut dict = doc.get_dictionary(page).ok()?;
    for _ in 0..32 {
        for key in [&b"CropBox"[..], b"MediaBox"] {
            if let Some(b) = dict.get_deref(key, doc).and_then(Object::as_array).ok().and_then(|a| {
                let v: Vec<f64> = a.iter().filter_map(|o| doc.dereference(o).ok().and_then(|(_, o)| num(o))).collect();
                (v.len() == 4).then(|| [v[0], v[1], v[2], v[3]])
            }) {
                return Some(b);
            }
        }
        dict = dict.get_deref(b"Parent", doc).and_then(Object::as_dict).ok()?;
    }
    None
}

/// The graphics and text state the runs depend on (saved by `q`, restored by `Q`).
#[derive(Clone)]
struct State {
    ctm: Matrix,
    font: Option<Vec<u8>>,
    size: f64,
    char_space: f64,
    word_space: f64,
    /// Horizontal scaling (Tz) as a factor.
    scale: f64,
    leading: f64,
    rise: f64,
}

#[allow(clippy::too_many_arguments)]
fn read_content<'a>(
    doc: &'a Document,
    data: &[u8],
    fonts: &HashMap<Vec<u8>, Font<'a>>,
    resources: &[&'a Dictionary],
    ctm: Matrix,
    depth: usize,
    limit: usize,
    runs: &mut Vec<Run>,
) {
    let Ok(content) = Content::decode(data) else { return };
    let mut st = State { ctm, font: None, size: 0.0, char_space: 0.0, word_space: 0.0, scale: 1.0, leading: 0.0, rise: 0.0 };
    let mut saved: Vec<State> = vec![];
    let (mut tm, mut tlm) = (IDENTITY, IDENTITY);
    for op in &content.operations {
        if runs.len() >= limit {
            return;
        }
        let a = &op.operands;
        let n = |i: usize| a.get(i).and_then(num).unwrap_or(0.0);
        match op.operator.as_str() {
            "q" if saved.len() < 256 => saved.push(st.clone()),
            "Q" => {
                if let Some(s) = saved.pop() {
                    st = s;
                }
            }
            "cm" => {
                if let Some(m) = matrix(a) {
                    st.ctm = mul(&m, &st.ctm);
                }
            }
            "BT" => (tm, tlm) = (IDENTITY, IDENTITY),
            "Tf" => {
                st.font = a.first().and_then(|o| o.as_name().ok()).map(<[u8]>::to_vec);
                st.size = n(1);
            }
            "Tc" => st.char_space = n(0),
            "Tw" => st.word_space = n(0),
            "Tz" => st.scale = n(0) / 100.0,
            "TL" => st.leading = n(0),
            "Ts" => st.rise = n(0),
            "Td" | "TD" => {
                if op.operator == "TD" {
                    st.leading = -n(1);
                }
                tlm = mul(&translate(n(0), n(1)), &tlm);
                tm = tlm;
            }
            "Tm" => {
                if let Some(m) = matrix(a) {
                    (tm, tlm) = (m, m);
                }
            }
            "T*" | "'" | "\"" => {
                if op.operator == "\"" {
                    st.word_space = n(0);
                    st.char_space = n(1);
                }
                tlm = mul(&translate(0.0, -st.leading), &tlm);
                tm = tlm;
                let shown = if op.operator == "'" { a.first() } else { a.get(2) };
                if let Some(Object::String(s, _)) = shown {
                    show(&st, fonts, &mut tm, s, runs);
                }
            }
            "Tj" => {
                if let Some(Object::String(s, _)) = a.first() {
                    show(&st, fonts, &mut tm, s, runs);
                }
            }
            "TJ" => {
                for item in a.first().and_then(|o| o.as_array().ok()).into_iter().flatten() {
                    match item {
                        Object::String(s, _) => show(&st, fonts, &mut tm, s, runs),
                        // A number moves the next text left (or, negative, right) by thousandths of the size.
                        o => {
                            if let Some(k) = num(o) {
                                tm = mul(&translate(-k / 1000.0 * st.size * st.scale, 0.0), &tm);
                            }
                        }
                    }
                }
            }
            "Do" if depth < MAX_FORM_DEPTH => {
                let Some(name) = a.first().and_then(|o| o.as_name().ok()) else { continue };
                let form = resources.iter().find_map(|r| {
                    let x = r.get_deref(b"XObject", doc).and_then(Object::as_dict).ok()?;
                    x.get_deref(name, doc).and_then(Object::as_stream).ok()
                });
                let Some(form) = form.filter(|s| s.dict.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Form"))
                else {
                    continue;
                };
                let Ok(data) = form.get_plain_content_with_limit(MAX_STREAM) else { continue };
                let m = form.dict.get(b"Matrix").and_then(Object::as_array).ok().and_then(|m| matrix(m)).unwrap_or(IDENTITY);
                let own = form.dict.get_deref(b"Resources", doc).and_then(Object::as_dict).ok();
                let own_fonts = fonts_in(doc, own);
                let scope: Vec<&Dictionary> = own.into_iter().chain(resources.iter().copied()).collect();
                let use_fonts = if own_fonts.is_empty() { fonts } else { &own_fonts };
                read_content(doc, &data, use_fonts, &scope, mul(&m, &st.ctm), depth + 1, limit, runs);
            }
            _ => {}
        }
    }
}

/// One string drawn with the current font: a run at the current position, then the position moves past it.
fn show(st: &State, fonts: &HashMap<Vec<u8>, Font>, tm: &mut Matrix, bytes: &[u8], runs: &mut Vec<Run>) {
    let Some(f) = st.font.as_ref().and_then(|n| fonts.get(n)) else { return };
    let mut advance = 0.0;
    for code in bytes.chunks(if f.wide { 2 } else { 1 }) {
        let c = code.iter().fold(0u32, |acc, b| acc << 8 | u32::from(*b));
        let w = f.widths.get(&c).copied().unwrap_or(f.default_width);
        let word = if !f.wide && c == 32 { st.word_space } else { 0.0 };
        advance += (w / 1000.0 * st.size + st.char_space + word) * st.scale;
    }
    let trm = mul(tm, &st.ctm);
    let (x0, y) = apply(&trm, 0.0, st.rise);
    let (x1, _) = apply(&trm, advance, st.rise);
    let size = (st.size * (trm[2] * trm[2] + trm[3] * trm[3]).sqrt()).abs();
    let text: String =
        f.encoding.bytes_to_string(bytes).unwrap_or_default().chars().filter(|c| !c.is_control() && *c != '\u{fffd}').collect();
    if !text.trim().is_empty() && x0.is_finite() && x1.is_finite() && y.is_finite() {
        runs.push(Run { x0: x0.min(x1), x1: x0.max(x1), y, size: size.max(1.0), text });
    }
    *tm = mul(&translate(advance, 0.0), tm);
}

// ---------- lines and cells ----------

/// The runs on one baseline, left to right.
struct PdfLine {
    page: usize,
    y: f64,
    size: f64,
    runs: Vec<Run>,
}

struct Cell {
    text: String,
    x0: f64,
    x1: f64,
}

/// The text of runs that belong together. A space the PDF left out between two Latin words (drawn as a gap) is
/// put back; the narrower spacing Word puts between Latin and Chinese letters is not a space.
fn run_text(runs: &[&Run], size: f64) -> String {
    let mut s = String::new();
    let mut end = f64::NEG_INFINITY;
    for r in runs {
        let latin = |c: Option<char>| c.is_some_and(|c| c.is_ascii_graphic());
        if r.x0 - end > 0.15 * size && latin(s.chars().last()) && latin(r.text.chars().next()) {
            s.push(' ');
        }
        s.push_str(&r.text);
        end = end.max(r.x1);
    }
    s.trim().to_string()
}

impl PdfLine {
    /// The line cut where the gap between runs is wider than `gap` times the text size.
    fn cells(&self, gap: f64) -> Vec<Cell> {
        let mut groups: Vec<Vec<&Run>> = vec![];
        let mut end = f64::NEG_INFINITY;
        for r in &self.runs {
            match groups.last_mut() {
                Some(g) if r.x0 - end <= gap * self.size => g.push(r),
                _ => groups.push(vec![r]),
            }
            end = end.max(r.x1);
        }
        groups
            .into_iter()
            .map(|g| Cell { text: run_text(&g, self.size), x0: g[0].x0, x1: g.iter().map(|r| r.x1).fold(f64::MIN, f64::max) })
            .filter(|c| !c.text.is_empty())
            .collect()
    }

    fn text(&self) -> String {
        self.cells(1.0).iter().map(|c| c.text.as_str()).collect::<Vec<_>>().join(" ")
    }
}

/// Runs on the same baseline make a line; lines go top to bottom.
fn lines(page: usize, mut runs: Vec<Run>) -> Vec<PdfLine> {
    runs.sort_by(|a, b| b.y.total_cmp(&a.y));
    let mut out: Vec<PdfLine> = vec![];
    for r in runs {
        match out.last_mut() {
            Some(l) if (l.y - r.y).abs() <= 0.45 * l.size.max(r.size) => {
                l.size = l.size.max(r.size);
                l.runs.push(r);
            }
            _ => out.push(PdfLine { page, y: r.y, size: r.size, runs: vec![r] }),
        }
    }
    for l in &mut out {
        l.runs.sort_by(|a, b| a.x0.total_cmp(&b.x0));
    }
    out
}

/// The usual distance between lines, so that a wider one can be told as a paragraph break.
fn typical_pitch(lines: &[PdfLine]) -> f64 {
    let mut d: Vec<f64> =
        lines.windows(2).filter(|w| w[0].page == w[1].page).map(|w| w[0].y - w[1].y).filter(|d| *d > 0.0).collect();
    d.sort_by(f64::total_cmp);
    d.get(d.len() / 2).copied().unwrap_or(0.0)
}

// ---------- tables ----------

/// What a table does with the next line.
enum Take {
    Row,
    /// Not part of the table (a page header or footer), but the table may go on after it.
    Pass,
    End,
}

/// A line of a table split into its columns.
struct Laid {
    page: usize,
    y: f64,
    size: f64,
    cells: Vec<String>,
}

/// A table: its header line, then the lines under it, laid out into rows once it has ended, when all of them can
/// help to find where the columns meet.
struct Table {
    heads: Vec<Cell>,
    lines: Vec<PdfLine>,
    /// Page and baseline of the last line taken.
    last: (usize, f64),
    /// Smallest distance seen between the table's lines.
    pitch: f64,
    /// A line far below the table was seen on this page: the table can only go on on the next page.
    paused: bool,
}

impl Table {
    fn new(heads: Vec<Cell>, header: &PdfLine) -> Table {
        Table { heads, lines: vec![], last: (header.page, header.y), pitch: 2.0 * header.size, paused: false }
    }

    fn texts(&self) -> Vec<String> {
        self.heads.iter().map(|h| h.text.clone()).collect()
    }

    /// The header again, at the top of the next page.
    fn repeat(&mut self, line: &PdfLine) {
        self.last = (line.page, line.y);
        self.paused = false;
    }

    fn take(&mut self, line: &PdfLine) -> Take {
        let (page, y) = self.last;
        let parts = line.cells(0.5);
        if line.page != page {
            self.paused = false;
            // Before the table goes on: a page header (one piece of text) is not a row.
            if parts.len() < 2 {
                return Take::Pass;
            }
        } else if self.paused || y - line.y > (3.0 * self.pitch).max(2.5 * line.size) {
            self.paused = true;
            return Take::Pass;
        }
        let texts: Vec<String> = parts.iter().map(|c| c.text.clone()).collect();
        // Text after the table: labelled lines, a label / value table, or a paragraph running over three columns
        // (cut finely: cells of a table can be closer than a letter's width).
        let paragraph = parts.iter().any(|c| self.heads.windows(3).any(|w| c.x0 < w[0].x1 && c.x1 > w[2].x0));
        if paragraph || document::label_value_pairs(&texts) || parts.iter().any(|c| labeled::has_label(&c.text)) {
            return Take::End;
        }
        if line.page == page && y - line.y > 0.3 * line.size {
            self.pitch = self.pitch.min(y - line.y);
        }
        self.last = (line.page, line.y);
        Take::Row
    }

    /// The table's rows (the header first), then any lines right under its last row, kept as text (a heading for
    /// what follows the table).
    fn into_blocks(self) -> Vec<Block> {
        let n = self.heads.len();
        let borders: Vec<f64> =
            (0..n.saturating_sub(1)).map(|i| border(self.heads[i].x1, self.heads[i + 1].x0, &self.lines)).collect();
        let column = |x: f64| borders.iter().filter(|b| x >= **b).count();
        let login: Vec<bool> = self.heads.iter().map(|h| csv_formats::is_login_column(&h.text)).collect();
        let mut rows: Vec<Laid> = vec![];
        let mut pending: Vec<Laid> = vec![];
        for l in &self.lines {
            let mut per: Vec<Vec<&Run>> = vec![vec![]; n];
            for r in &l.runs {
                per[column(r.x0 + 0.5).min(n - 1)].push(r);
            }
            let cells: Vec<String> = per.iter().map(|rs| run_text(rs, l.size)).collect();
            let filled: Vec<usize> = (0..n).filter(|&i| !cells[i].is_empty()).collect();
            let mut laid = Laid { page: l.page, y: l.y, size: l.size, cells };
            // A row of its own fills a username or password, or two columns; other lines are parts of wrapped cells.
            if filled.len() >= 2 || filled.iter().any(|&i| login[i]) {
                // Parts belonging to neither neighbour, inside the table, are dropped.
                wrap(std::mem::take(&mut pending), rows.last_mut(), Some(&mut laid));
                rows.push(laid);
            } else {
                pending.push(laid);
            }
        }
        let after = wrap(pending, rows.last_mut(), None);
        let header = self.heads.iter().map(|h| h.text.clone());
        let table = Block::Table(std::iter::once(header.collect()).chain(rows.into_iter().map(|r| r.cells)).collect());
        std::iter::once(table)
            .chain(after.into_iter().map(|l| Block::Line(Line::new(l.cells.join(" ").trim(), true))))
            .collect()
    }
}

/// Gives the parts of wrapped cells to the row beside them: the nearer of the rows above and below, within a
/// line's height. On a tie the row below wins when its cell in that column is filled too: a cell centred beside a
/// wrapped one sits on its middle line. Returns the parts that belong to neither.
fn wrap(parts: Vec<Laid>, mut above: Option<&mut Laid>, below: Option<&mut Laid>) -> Vec<Laid> {
    let mut left = vec![];
    let mut before_below: Vec<Laid> = vec![];
    for p in parts {
        let reach = 1.35 * p.size;
        let up = above.as_ref().filter(|r| r.page == p.page).map(|r| r.y - p.y).filter(|d| *d <= reach);
        let down = below.as_ref().filter(|r| r.page == p.page).map(|r| p.y - r.y).filter(|d| *d <= reach);
        let to_below = match (up, down) {
            (Some(a), Some(b)) if (a - b).abs() < 0.5 => {
                below.as_ref().is_some_and(|r| p.cells.iter().zip(&r.cells).any(|(c, rc)| !c.is_empty() && !rc.is_empty()))
            }
            (Some(a), Some(b)) => b < a,
            (None, Some(_)) => true,
            (Some(_), None) => false,
            (None, None) => {
                left.push(p);
                continue;
            }
        };
        if to_below {
            before_below.push(p);
        } else if let Some(r) = above.as_mut() {
            for (c, more) in r.cells.iter_mut().zip(p.cells) {
                *c = joined(c, &more);
            }
        }
    }
    if let Some(r) = below {
        for p in before_below.into_iter().rev() {
            for (c, more) in r.cells.iter_mut().zip(p.cells) {
                *c = joined(&more, c);
            }
        }
    }
    left
}

/// Two parts of a wrapped cell, joined: with a space only between two Latin words (never inside an address).
fn joined(a: &str, b: &str) -> String {
    let latin = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    if latin(a.chars().last()) && latin(b.chars().next()) && !a.contains('/') {
        format!("{a} {b}")
    } else {
        format!("{a}{b}")
    }
}

/// Where two columns meet, somewhere between the end of one header and the start of the next: the widest
/// stretch that no line's text crosses (failing that, the one crossed by the fewest lines).
fn border(lo: f64, hi: f64, lines: &[PdfLine]) -> f64 {
    if hi <= lo {
        return (lo + hi) / 2.0;
    }
    let mut edges: Vec<(f64, i32)> = vec![(lo, 0), (hi, 0)];
    for l in lines {
        // The line's text as spans: runs closer than a letter's gap belong together.
        let mut spans: Vec<(f64, f64)> = vec![];
        for r in &l.runs {
            match spans.last_mut() {
                Some(s) if r.x0 - s.1 <= 0.15 * l.size => s.1 = s.1.max(r.x1),
                _ => spans.push((r.x0, r.x1)),
            }
        }
        for (a, b) in spans {
            let (a, b) = (a.max(lo), b.min(hi));
            if a < b {
                edges.push((a, 1));
                edges.push((b, -1));
            }
        }
    }
    edges.sort_by(|x, y| x.0.total_cmp(&y.0).then(x.1.cmp(&y.1)));
    let mut count = 0;
    let mut best = (i32::MAX, 0.0, (lo + hi) / 2.0);
    for w in edges.windows(2) {
        count += w[0].1;
        let width = w[1].0 - w[0].0;
        if width > 0.0 && (count < best.0 || (count == best.0 && width > best.1)) {
            best = (count, width, (w[0].0 + w[1].0) / 2.0);
        }
    }
    best.2
}

/// Lines as document blocks: tables found by their header lines, the other lines as text.
fn blocks(lines: Vec<PdfLine>) -> Vec<Block> {
    let pitch = typical_pitch(&lines);
    let mut out = vec![];
    let mut table: Option<Table> = None;
    // Page and baseline of the last text line, to tell a paragraph break.
    let mut last: Option<(usize, f64)> = None;
    for line in lines {
        let heads = line.cells(0.5);
        let texts: Vec<String> = heads.iter().map(|c| c.text.clone()).collect();
        if texts.len() >= 2 && csv_formats::is_table_header(&texts) && !document::label_value_pairs(&texts) {
            if let Some(t) = table.as_mut().filter(|t| t.texts() == texts) {
                t.repeat(&line);
                continue;
            }
            if let Some(t) = table.take() {
                out.extend(t.into_blocks());
            }
            table = Some(Table::new(heads, &line));
            continue;
        }
        if let Some(t) = table.as_mut() {
            match t.take(&line) {
                Take::Row => {
                    t.lines.push(line);
                    continue;
                }
                Take::Pass => {}
                Take::End => out.extend(table.take().map(Table::into_blocks).unwrap_or_default()),
            }
        }
        let gap = last.is_none_or(|(p, y)| p != line.page || y - line.y > (1.6 * pitch).max(1.4 * line.size));
        // A row of a label / value table: "平台：腾讯云".
        let text = if document::label_value_pairs(&texts) { document::row_line(&texts).unwrap_or_default() } else { line.text() };
        out.push(Block::Line(Line::new(text, gap)));
        last = Some((line.page, line.y));
    }
    if let Some(t) = table {
        out.extend(t.into_blocks());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::Source;
    use crate::import::fixtures;

    fn logins(p: &ParsedImport) -> Vec<(&str, &str, &str)> {
        p.items.iter().map(|i| (i.title.as_str(), i.username.as_str(), i.password.as_str())).collect()
    }

    #[test]
    fn a_table_drawn_in_columns_going_on_over_a_page_break() {
        let page1 = vec![
            (50.0, 800.0, "公司账号汇总"),
            (50.0, 760.0, "名称"),
            (150.0, 760.0, "账号"),
            (260.0, 760.0, "密码"),
            (360.0, 760.0, "网址"),
            (50.0, 740.0, "CSDN"),
            (150.0, 740.0, "zs"),
            (260.0, 740.0, "p@ss 1"),
            (360.0, 740.0, "https://csdn.net"),
            (50.0, 720.0, "B站"),
            (150.0, 720.0, "13800000000"),
            (260.0, 720.0, "pw2"),
            // The page footer sits under the password column: it is not a password.
            (280.0, 40.0, "第 1 页"),
        ];
        let page2 = vec![(50.0, 800.0, "GitHub"), (150.0, 800.0, "octo"), (260.0, 800.0, "gh_pw"), (360.0, 800.0, "github.com")];
        let p = parse(&fixtures::pdf(&[page1, page2], None)).unwrap();
        assert_eq!(p.source, Some(Source::Pdf));
        assert_eq!(logins(&p), vec![("CSDN", "zs", "p@ss 1"), ("B站", "13800000000", "pw2"), ("GitHub", "octo", "gh_pw")]);
        assert_eq!(p.items[0].urls, vec!["https://csdn.net"]);
    }

    #[test]
    fn labelled_lines_and_a_label_set_apart_from_its_value() {
        let page = vec![
            (50.0, 800.0, "CSDN"),
            (50.0, 780.0, "账号：zs"),
            (50.0, 760.0, "密码：pw"),
            (50.0, 720.0, "B站"),
            (50.0, 700.0, "账号："),
            (150.0, 700.0, "b1"),
            (50.0, 680.0, "密码：p2"),
        ];
        let p = parse(&fixtures::pdf(&[page], None)).unwrap();
        assert_eq!(logins(&p), vec![("CSDN", "zs", "pw"), ("B站", "b1", "p2")]);
    }

    /// A sheet as Excel prints it (12-point text: Latin letters 6 points wide, Chinese 12): headers centered over
    /// their columns, a narrow column of right-aligned row numbers, right-aligned numbers, a space Excel left out
    /// (drawn as a gap), and an address wrapped over three lines with the rest of its row centered beside it.
    #[test]
    fn a_sheet_printed_by_excel() {
        let page = vec![
            (54.0, 760.0, "序号"),
            (120.0, 760.0, "平台"),
            (239.0, 760.0, "网址"),
            (373.0, 760.0, "账号"),
            (478.0, 760.0, "密码"),
            (82.0, 745.0, "1"),
            (96.0, 745.0, "CSDN"),
            (176.0, 745.0, "https://csdn.net"),
            (334.0, 745.0, "zhangsan"),
            (444.0, 745.0, "Cs@2024!"),
            (82.0, 730.0, "2"),
            (96.0, 730.0, "B站"),
            (176.0, 730.0, "https://www.bilibili.com"),
            (370.0, 730.0, "13800000000"),
            (500.0, 730.0, "123456"),
            (82.0, 715.0, "3"),
            (96.0, 715.0, "知乎"),
            (176.0, 715.0, "https://www.zhihu.com"),
            (334.0, 715.0, "zh_user@163.com"),
            (444.0, 715.0, "Zh#pass"),
            (489.4, 715.0, "9"),
            (176.0, 700.0, "https://mp.weixin.qq.com/"),
            (82.0, 685.0, "4"),
            (96.0, 685.0, "微信公众平台"),
            (176.0, 685.0, "cgi-bin/loginpage?t=wxm2-"),
            (334.0, 685.0, "wx_admin"),
            (444.0, 685.0, "Wx-2024-pw"),
            (176.0, 670.0, "login&lang=zh_CN"),
            (280.0, 40.0, "第 1 页"),
        ];
        let p = parse(&fixtures::pdf(&[page], None)).unwrap();
        assert_eq!(
            logins(&p),
            vec![
                ("CSDN", "zhangsan", "Cs@2024!"),
                ("B站", "13800000000", "123456"),
                ("知乎", "zh_user@163.com", "Zh#pass 9"),
                ("微信公众平台", "wx_admin", "Wx-2024-pw"),
            ]
        );
        let urls: Vec<&str> = p.items.iter().map(|i| i.urls.first().map_or("", |u| u.as_str())).collect();
        assert_eq!(
            urls,
            vec![
                "https://csdn.net",
                "https://www.bilibili.com",
                "https://www.zhihu.com",
                "https://mp.weixin.qq.com/cgi-bin/loginpage?t=wxm2-login&lang=zh_CN"
            ]
        );
        assert!(p.items.iter().all(|i| i.fields.is_empty()), "{:?}", p.items.iter().map(|i| &i.fields).collect::<Vec<_>>());
    }

    /// Word: a quarter-em gap between Latin and Chinese letters is spacing, not a space; a label / value table
    /// right under another table is a table of its own; lines 26 points apart, with a blank paragraph between
    /// entries.
    #[test]
    fn a_document_printed_by_word() {
        let page = vec![
            (50.0, 800.0, "名称"),
            (190.0, 800.0, "账号"),
            (330.0, 800.0, "密码"),
            (50.0, 774.0, "知乎"),
            (190.0, 774.0, "zh"),
            (330.0, 774.0, "p2"),
            (50.0, 722.0, "平台"),
            (260.0, 722.0, "腾讯云"),
            (50.0, 696.0, "账号"),
            (260.0, 696.0, "tc"),
            (50.0, 670.0, "密码"),
            (260.0, 670.0, "tc_pw"),
            (50.0, 618.0, "B"),
            (59.0, 618.0, "站"),
            (75.0, 618.0, "账号：b1 密码：b2"),
            (50.0, 566.0, "账号：a"),
            (50.0, 540.0, "密码：b"),
            (50.0, 488.0, "网址：c.com"),
            (50.0, 462.0, "账号：d"),
            (50.0, 436.0, "密码：e"),
        ];
        let p = parse(&fixtures::pdf(&[page], None)).unwrap();
        assert_eq!(logins(&p), vec![("知乎", "zh", "p2"), ("腾讯云", "tc", "tc_pw"), ("B站", "b1", "b2"), ("a", "a", "b"), ("c.com", "d", "e")]);
    }

    #[test]
    fn a_pdf_restricted_only_by_an_owner_password_opens() {
        let p = parse(&fixtures::pdf(&[vec![(50.0, 800.0, "知乎 账号：a 密码：b")]], Some(""))).unwrap();
        assert_eq!(logins(&p), vec![("知乎", "a", "b")]);
    }

    #[test]
    fn scanned_password_protected_and_damaged_files_say_why() {
        let msg = |r: Result<ParsedImport>| r.err().map(|e| e.to_string()).unwrap_or_default();
        assert!(msg(parse(&fixtures::pdf(&[vec![]], None))).contains("扫描"));
        assert!(msg(parse(&fixtures::pdf(&[vec![(50.0, 800.0, "账号：a 密码：b")]], Some("secret")))).contains("密码"));
        assert!(msg(parse(b"%PDF-1.7\nthis is not really a pdf")).contains("损坏"));
    }
}
