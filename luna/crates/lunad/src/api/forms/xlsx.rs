//! A minimal XLSX writer for the Responses export: one sheet named
//! `Responses`, with the header in row 1. Text cells are inline strings, so
//! an answer that starts with `=` is shown as typed and never runs as a
//! formula.

use std::io::{Cursor, Write};

use anyhow::{Context, Result, bail};
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

/// The most rows one sheet holds, header included (Excel's limit, less the
/// last row, which Luna leaves free).
const MAX_ROWS: usize = 1_048_575;
/// The most columns one sheet holds.
const MAX_COLUMNS: usize = 16_384;

const CONTENT_TYPES: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>"#;

const ROOT_RELS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#;

const WORKBOOK: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Responses" sheetId="1" r:id="rId1"/></sheets></workbook>"#;

const WORKBOOK_RELS: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#;

const SHEET_HEAD: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#;

const SHEET_TAIL: &str = "</sheetData></worksheet>";

/// One cell of the sheet. `Empty` writes nothing, so the cell stays blank.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum XlsxCell {
    Text(String),
    Number(f64),
    Empty,
}

/// Spreadsheet column name for a zero-based index: A, B, ... Z, AA, AB, ...
fn column_name(mut index: usize) -> String {
    let mut name = Vec::new();
    loop {
        name.push(b'A' + (index % 26) as u8);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    name.reverse();
    String::from_utf8(name).unwrap_or_default()
}

/// Escape text for XML and drop the characters XML 1.0 cannot hold. Tab, line
/// feed and carriage return are the only control characters it allows.
fn xml_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\t' | '\n' | '\r' => out.push(c),
            c if (c as u32) < 0x20 || c == '\u{FFFE}' || c == '\u{FFFF}' => {}
            c => out.push(c),
        }
    }
    out
}

/// Refuse a sheet larger than one workbook can hold.
fn check_size(row_count: usize, widest: usize) -> Result<()> {
    if row_count > MAX_ROWS {
        bail!("a spreadsheet holds at most {MAX_ROWS} rows, got {row_count}");
    }
    if widest > MAX_COLUMNS {
        bail!("a spreadsheet holds at most {MAX_COLUMNS} columns, got {widest}");
    }
    Ok(())
}

fn write_text(out: &mut String, row: usize, col: usize, text: &str) {
    out.push_str(&format!(
        "<c r=\"{}{}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>",
        column_name(col),
        row,
        xml_text(text)
    ));
}

fn write_cell(out: &mut String, row: usize, col: usize, cell: &XlsxCell) -> Result<()> {
    match cell {
        XlsxCell::Text(text) => write_text(out, row, col, text),
        XlsxCell::Number(number) => {
            if !number.is_finite() {
                bail!("a number cell must be a finite number");
            }
            out.push_str(&format!(
                "<c r=\"{}{}\"><v>{}</v></c>",
                column_name(col),
                row,
                number
            ));
        }
        XlsxCell::Empty => {}
    }
    Ok(())
}

fn sheet_xml(header: &[String], rows: &[Vec<XlsxCell>]) -> Result<String> {
    let widest = rows
        .iter()
        .map(Vec::len)
        .chain(std::iter::once(header.len()))
        .max()
        .unwrap_or(0);
    check_size(rows.len() + 1, widest)?;
    let mut out = String::from(SHEET_HEAD);
    out.push_str("<row r=\"1\">");
    for (col, text) in header.iter().enumerate() {
        write_text(&mut out, 1, col, text);
    }
    out.push_str("</row>");
    for (index, row) in rows.iter().enumerate() {
        let number = index + 2;
        out.push_str(&format!("<row r=\"{number}\">"));
        for (col, cell) in row.iter().enumerate() {
            write_cell(&mut out, number, col, cell)?;
        }
        out.push_str("</row>");
    }
    out.push_str(SHEET_TAIL);
    Ok(out)
}

/// The bytes of an `.xlsx` file holding `header` in row 1 and `rows` below it.
pub(super) fn build_xlsx(header: &[String], rows: &[Vec<XlsxCell>]) -> Result<Vec<u8>> {
    let sheet = sheet_xml(header, rows)?;
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default();
    let parts: [(&str, &str); 5] = [
        ("[Content_Types].xml", CONTENT_TYPES),
        ("_rels/.rels", ROOT_RELS),
        ("xl/workbook.xml", WORKBOOK),
        ("xl/_rels/workbook.xml.rels", WORKBOOK_RELS),
        ("xl/worksheets/sheet1.xml", sheet.as_str()),
    ];
    for (name, body) in parts {
        zip.start_file(name, options)
            .with_context(|| format!("start {name}"))?;
        zip.write_all(body.as_bytes())
            .with_context(|| format!("write {name}"))?;
    }
    Ok(zip.finish().context("finish xlsx")?.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn sheet_of(bytes: &[u8]) -> String {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes.to_vec())).unwrap();
        let mut xml = String::new();
        archive
            .by_name("xl/worksheets/sheet1.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        xml
    }

    #[test]
    fn column_names_roll_over_after_z() {
        assert_eq!(column_name(0), "A");
        assert_eq!(column_name(25), "Z");
        assert_eq!(column_name(26), "AA");
        assert_eq!(column_name(27), "AB");
        assert_eq!(column_name(701), "ZZ");
        assert_eq!(column_name(702), "AAA");
        assert_eq!(column_name(MAX_COLUMNS - 1), "XFD");
    }

    #[test]
    fn round_trip_unzips_and_checks_sheet_cells() {
        let header = vec!["id".to_string(), "Answer".to_string()];
        let rows = vec![
            vec![XlsxCell::Text("r_1".into()), XlsxCell::Number(3.5)],
            vec![XlsxCell::Text("=1+1".into()), XlsxCell::Empty],
        ];
        let bytes = build_xlsx(&header, &rows).unwrap();
        assert_eq!(&bytes[0..2], b"PK");
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes.clone())).unwrap();
        for name in [
            "[Content_Types].xml",
            "_rels/.rels",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            "xl/worksheets/sheet1.xml",
        ] {
            assert!(archive.by_name(name).is_ok(), "missing {name}");
        }
        let mut workbook = String::new();
        archive
            .by_name("xl/workbook.xml")
            .unwrap()
            .read_to_string(&mut workbook)
            .unwrap();
        assert!(workbook.contains("name=\"Responses\""));

        let xml = sheet_of(&bytes);
        assert!(
            xml.contains(
                "<c r=\"A1\" t=\"inlineStr\"><is><t xml:space=\"preserve\">id</t></is></c>"
            )
        );
        assert!(xml.contains(
            "<c r=\"B1\" t=\"inlineStr\"><is><t xml:space=\"preserve\">Answer</t></is></c>"
        ));
        assert!(xml.contains(
            "<c r=\"A2\" t=\"inlineStr\"><is><t xml:space=\"preserve\">r_1</t></is></c>"
        ));
        assert!(xml.contains("<c r=\"B2\"><v>3.5</v></c>"));
        // Formula-looking text is stored as plain text, and the empty cell is skipped.
        assert!(xml.contains(">=1+1</t>"));
        assert!(!xml.contains("<c r=\"B3\""));
        assert!(!xml.contains("<f>"));
    }

    #[test]
    fn text_is_escaped() {
        let header = vec!["a & <b> \"q\"".to_string()];
        let bytes = build_xlsx(&header, &[]).unwrap();
        let xml = sheet_of(&bytes);
        assert!(xml.contains("a &amp; &lt;b&gt; &quot;q&quot;"));
        assert!(!xml.contains("<b>"));
    }

    #[test]
    fn illegal_xml_characters_are_removed_and_tabs_kept() {
        assert_eq!(xml_text("x\u{0}y\u{1}\tz\n\r"), "xy\tz\n\r");
        assert_eq!(xml_text("a\u{FFFE}b\u{FFFF}c"), "abc");
        let bytes = build_xlsx(&[], &[vec![XlsxCell::Text("bell\u{7}".into())]]).unwrap();
        let xml = sheet_of(&bytes);
        assert!(!xml.contains('\u{7}'));
        assert!(xml.contains(">bell</t>"));
    }

    #[test]
    fn number_cells_write_their_value() {
        let bytes = build_xlsx(&[], &[vec![XlsxCell::Empty, XlsxCell::Number(42.0)]]).unwrap();
        let xml = sheet_of(&bytes);
        assert!(xml.contains("<c r=\"B2\"><v>42</v></c>"));
        assert!(!xml.contains("<c r=\"A2\""));
    }

    #[test]
    fn non_finite_numbers_are_refused() {
        assert!(build_xlsx(&[], &[vec![XlsxCell::Number(f64::NAN)]]).is_err());
        assert!(build_xlsx(&[], &[vec![XlsxCell::Number(f64::INFINITY)]]).is_err());
    }

    #[test]
    fn size_limits_are_enforced() {
        assert!(check_size(MAX_ROWS, 1).is_ok());
        assert!(check_size(MAX_ROWS + 1, 1).is_err());
        assert!(check_size(0, MAX_COLUMNS).is_ok());
        assert!(check_size(0, MAX_COLUMNS + 1).is_err());
    }
}
