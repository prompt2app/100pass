//! Test files built in memory: minimal but real .xlsx / .docx archives, as Excel and Word write them.

use std::io::{Cursor, Write};

use zip::write::SimpleFileOptions;

pub fn zip(files: &[(&str, String)]) -> Vec<u8> {
    let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, body) in files {
        w.start_file(*name, SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated)).unwrap();
        w.write_all(body.as_bytes()).unwrap();
    }
    w.finish().unwrap().into_inner()
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

const RELS_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC_REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/// A workbook with these sheets. Cells that are all digits are stored as numbers, the rest as shared strings.
pub fn xlsx(sheets: &[(&str, Vec<Vec<&str>>)]) -> Vec<u8> {
    let mut strings: Vec<String> = vec![];
    let mut files: Vec<(String, String)> = vec![];
    let mut sheet_list = String::new();
    let mut rels = String::new();
    for (n, (name, rows)) in sheets.iter().enumerate() {
        let mut data = String::new();
        for (r, row) in rows.iter().enumerate() {
            data.push_str(&format!("<row r=\"{}\">", r + 1));
            for (c, v) in row.iter().enumerate() {
                let at = format!("{}{}", (b'A' + c as u8) as char, r + 1);
                if v.is_empty() {
                    continue;
                }
                if v.chars().all(|ch| ch.is_ascii_digit()) {
                    data.push_str(&format!("<c r=\"{at}\"><v>{v}</v></c>"));
                } else {
                    let i = strings.iter().position(|s| s == v).unwrap_or_else(|| {
                        strings.push(v.to_string());
                        strings.len() - 1
                    });
                    data.push_str(&format!("<c r=\"{at}\" t=\"s\"><v>{i}</v></c>"));
                }
            }
            data.push_str("</row>");
        }
        files.push((
            format!("xl/worksheets/sheet{}.xml", n + 1),
            format!("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>{data}</sheetData></worksheet>"),
        ));
        sheet_list.push_str(&format!("<sheet name=\"{}\" sheetId=\"{}\" r:id=\"rId{}\"/>", esc(name), n + 1, n + 1));
        rels.push_str(&format!("<Relationship Id=\"rId{}\" Type=\"{DOC_REL}/worksheet\" Target=\"worksheets/sheet{}.xml\"/>", n + 1, n + 1));
    }
    rels.push_str(&format!("<Relationship Id=\"rIdS\" Type=\"{DOC_REL}/sharedStrings\" Target=\"sharedStrings.xml\"/>"));
    let sst: String = strings.iter().map(|s| format!("<si><t>{}</t></si>", esc(s))).collect();
    let mut all: Vec<(&str, String)> = vec![
        ("[Content_Types].xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>".into()),
        ("_rels/.rels", format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId1\" Type=\"{DOC_REL}/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>")),
        ("xl/workbook.xml", format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"{DOC_REL}\"><sheets>{sheet_list}</sheets></workbook>")),
        ("xl/_rels/workbook.xml.rels", format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"{RELS_NS}\">{rels}</Relationships>")),
        ("xl/sharedStrings.xml", format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><sst xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" count=\"{0}\" uniqueCount=\"{0}\">{sst}</sst>", strings.len())),
    ];
    for (name, body) in &files {
        all.push((name.as_str(), body.clone()));
    }
    zip(&all)
}

/// A Word document whose body is this WordprocessingML (paragraphs `<w:p>` and tables `<w:tbl>`).
pub fn docx(body: &str) -> Vec<u8> {
    zip(&[
        ("[Content_Types].xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>".into()),
        ("_rels/.rels", format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId1\" Type=\"{DOC_REL}/officeDocument\" Target=\"word/document.xml\"/></Relationships>")),
        ("word/document.xml", format!("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>{body}<w:sectPr/></w:body></w:document>")),
    ])
}

/// `<w:p>` with one run per piece of text.
pub fn para(text: &str) -> String {
    if text.is_empty() {
        return "<w:p/>".into();
    }
    format!("<w:p><w:r><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>", esc(text))
}

/// A PDF whose pages draw these texts at (x, y) points from the bottom-left of an A4 page, in 12-point type.
/// ASCII is set in Helvetica (no width table, like a standard font); everything else in a Type0 font with
/// two-byte Identity-H codes and a ToUnicode map, the way Word and WPS save Chinese text. A text mixing both is
/// drawn piece by piece in one text object, each piece starting where the previous one ends.
/// `user_password`: encrypt it so that it opens only with that password.
pub fn pdf(pages: &[Vec<(f64, f64, &str)>], user_password: Option<&str>) -> Vec<u8> {
    use lopdf::content::{Content, Operation};
    use lopdf::{Document, Object, Stream, dictionary};

    let mut chars: Vec<char> = vec![];
    for (_, _, s) in pages.iter().flatten() {
        for c in s.chars().filter(|c| !c.is_ascii()) {
            if !chars.contains(&c) {
                chars.push(c);
            }
        }
    }
    let cid = |c: char| chars.iter().position(|x| *x == c).unwrap() as u16 + 1;
    let bfchar: String = chars.iter().map(|c| format!("<{:04X}> <{:04X}>\n", cid(*c), *c as u32)).collect();
    let cmap = format!(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n{} beginbfchar\n{bfchar}endbfchar\nendcmap\n\
         CMapName currentdict /CMap defineresource pop\nend\nend\n",
        chars.len()
    );

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let helvetica = doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding" });
    let to_unicode = doc.add_object(Stream::new(dictionary! {}, cmap.into_bytes()));
    let cid_font = doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "CIDFontType2", "BaseFont" => "SimSun",
        "CIDSystemInfo" => dictionary! { "Registry" => Object::string_literal("Adobe"), "Ordering" => Object::string_literal("Identity"), "Supplement" => 0 },
        "DW" => 1000,
    });
    let cjk = doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type0", "BaseFont" => "SimSun", "Encoding" => "Identity-H",
        "DescendantFonts" => vec![cid_font.into()], "ToUnicode" => to_unicode,
    });
    let resources = doc.add_object(dictionary! { "Font" => dictionary! { "F1" => helvetica, "F2" => cjk } });
    let mut kids: Vec<Object> = vec![];
    for texts in pages {
        let mut ops = vec![];
        for (x, y, s) in texts {
            ops.push(Operation::new("BT", vec![]));
            ops.push(Operation::new("Td", vec![(*x).into(), (*y).into()]));
            // Pieces of the same script: ASCII in F1, the rest in F2.
            let mut pieces: Vec<(bool, String)> = vec![];
            for c in s.chars() {
                match pieces.last_mut() {
                    Some((ascii, p)) if *ascii == c.is_ascii() => p.push(c),
                    _ => pieces.push((c.is_ascii(), c.to_string())),
                }
            }
            for (ascii, p) in pieces {
                let (font, bytes) = if ascii {
                    ("F1", p.into_bytes())
                } else {
                    ("F2", p.chars().flat_map(|c| cid(c).to_be_bytes()).collect::<Vec<u8>>())
                };
                ops.push(Operation::new("Tf", vec![font.into(), 12.into()]));
                ops.push(Operation::new("Tj", vec![Object::string_literal(bytes)]));
            }
            ops.push(Operation::new("ET", vec![]));
        }
        let content = doc.add_object(Stream::new(dictionary! {}, Content { operations: ops }.encode().unwrap()));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content, "Resources" => resources,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        kids.push(page.into());
    }
    let count = kids.len() as i64;
    doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    if let Some(pw) = user_password {
        doc.trailer.set("ID", vec![Object::string_literal(b"0123456789abcdef".to_vec()), Object::string_literal(b"0123456789abcdef".to_vec())]);
        let version = lopdf::EncryptionVersion::V2 {
            document: &doc,
            owner_password: "owner",
            user_password: pw,
            key_length: 128,
            permissions: lopdf::Permissions::default(),
        };
        let state = lopdf::EncryptionState::try_from(version).unwrap();
        doc.encrypt(&state).unwrap();
    }
    let mut out = vec![];
    doc.save_to(&mut out).unwrap();
    out
}

/// `<w:tbl>` with one paragraph per cell.
pub fn table(rows: &[&[&str]]) -> String {
    let rows: String = rows
        .iter()
        .map(|r| format!("<w:tr>{}</w:tr>", r.iter().map(|c| format!("<w:tc>{}</w:tc>", para(c))).collect::<String>()))
        .collect();
    format!("<w:tbl><w:tblPr/>{rows}</w:tbl>")
}
