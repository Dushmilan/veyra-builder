import { describe, expect, test } from "vitest";
import { parseCsv, toCsv } from "./csv";

describe("csv", () => {
  test("parses simple rows and trailing newline", () => {
    expect(parseCsv("a,b,c\n1,2,3\n")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  test("supports quoted fields with commas, newlines and escaped quotes", () => {
    const input = 'Title,Notes\r\n"Widget, large","Line one\nLine ""two"""\r\nPlain,""\r\n';
    expect(parseCsv(input)).toEqual([
      ["Title", "Notes"],
      ["Widget, large", 'Line one\nLine "two"'],
      ["Plain", ""],
    ]);
  });

  test("strips BOM, skips blank lines, and handles unterminated quotes leniently", () => {
    expect(parseCsv("\ufeffa,b\n\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsv('"open,still')).toEqual([["open,still"]]);
  });

  test("toCsv quotes when needed and round-trips", () => {
    const rows = [
      ["name", "notes"],
      ["a,b", 'say "hi"\nnow'],
      ["plain", ""],
    ];
    const text = toCsv(rows);
    expect(text).toContain('"a,b"');
    expect(text).toContain('"say ""hi""\nnow"');
    expect(parseCsv(text)).toEqual(rows);
  });
});
