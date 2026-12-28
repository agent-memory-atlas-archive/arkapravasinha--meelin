import { expect, test } from "bun:test";
import { replaceText } from "../src/tools";

const FILE = 'export function f(n: number) {\n  return "$" + n;\n}\n\nexport function g() {\n  return 1;\n}\n';

test("a snippet off only by a consistent indent is applied with the file's own indentation", () => {
  // what qwen3:8b actually sent: every line after the first shifted by two spaces
  const r = replaceText(FILE, 'export function f(n: number) {\n    return "$" + n;\n  }', 'export function f(n: number, s: string) {\n    return s + n;\n  }', true);
  expect(r.reindented).toBe(true);
  expect(r.text).toBe('export function f(n: number, s: string) {\n  return s + n;\n}\n\nexport function g() {\n  return 1;\n}\n');
});
test("exact matches are unchanged, and $ in the replacement is literal", () => {
  expect(replaceText("a b", "b", "$&$1").text).toBe("a $&$1");
  expect(replaceText("x x", "x", "y", true)).toMatchObject({ text: "y y", count: 2, reindented: false });
  expect(() => replaceText("x x", "x", "y")).toThrow("matches 2 times");
  expect(() => replaceText("x", "", "y")).toThrow("empty");
});
test("ambiguous, inconsistent or tab-mixed indentation is refused, never guessed", () => {
  expect(() => replaceText("  a;\n  b;\nx\n    a;\n    b;\n", "a;\nb;", "c;")).toThrow("not found");
  expect(() => replaceText("if x:\n  a\n    b\n", "if x:\n  a\n  b", "z")).toThrow("not found");
  expect(() => replaceText("f\n\ta\n", "f\n  a", "f\n  b")).toThrow("not found");
  expect(() => replaceText(FILE, 'export function g() {\n  return 2;\n}', "z")).toThrow("line 5"); // shows the closest real text
});
