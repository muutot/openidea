import { languages } from "@codemirror/language-data";
import { EditorState, StateEffect, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import type { Diagnostic, PythonFacts, Range } from "@/platform/ipc";
import { completedSyntaxState } from "@/test/syntax";
import { isSuppressed, suppressChange, suppressControls, suppressTargets } from "./pythonSuppression";

const range = (sl: number, sc: number, el: number, ec: number): Range => ({
  start: { line: sl, col: sc },
  end: { line: el, col: ec },
});
const problem = (code: string, line: number): Diagnostic => ({
  range: range(line, 4, line, 8),
  severity: "warning",
  message: "",
  source: "Python",
  code,
});

it("drops problems a matching comment covers", () => {
  const suppressions = [{ ids: ["PyAbstractClass"], range: range(2, 0, 5, 0) }];
  expect(isSuppressed(problem("builtin:python-abstract-method", 3), suppressions)).toBe(true);
  expect(isSuppressed(problem("builtin:python-abstract-method", 6), suppressions)).toBe(false);
  expect(isSuppressed(problem("builtin:python-override", 3), suppressions)).toBe(false);
  expect(isSuppressed(problem("builtin:python-override", 3), [{ ids: ["ALL"], range: range(0, 0, 9, 0) }])).toBe(true);
  // Inspections without a `# noinspection` id are never suppressed.
  expect(isSuppressed(problem("builtin:spelling", 3), [{ ids: ["ALL"], range: range(0, 0, 9, 0) }])).toBe(false);
});

const FACTS: PythonFacts = {
  suppressions: [],
  shadowings: [],
  classes: [
    {
      name: "Shape",
      selection: range(1, 6, 1, 11),
      definitionLine: 0,
      bases: [],
      attributes: [],
      methods: [
        {
          name: "area",
          selection: range(4, 8, 4, 12),
          definitionLine: 3,
          params: ["self"],
          abstractMethod: false,
          overrideDecorated: true,
          body: { kind: "empty" },
          unusedReceiver: null,
        },
      ],
    },
  ],
};

it("targets the reported definition and its class", () => {
  expect(suppressTargets(FACTS, { line: 4, col: 10 })).toEqual([
    { target: "statement", line: 3 },
    { target: "function", line: 3 },
    { target: "class", line: 0 },
  ]);
  expect(suppressTargets(FACTS, { line: 1, col: 11 })).toEqual([
    { target: "statement", line: 0 },
    { target: "class", line: 0 },
  ]);
  expect(suppressTargets(FACTS, { line: 2, col: 0 })).toEqual([]);
});

const apply = (doc: Text, change: ReturnType<typeof suppressChange>) =>
  doc.replace(change.from, change.to ?? change.from, Text.of(change.insert.split("\n"))).toString();

it("writes the comment above the target at its indentation, or adds to the one there", () => {
  const doc = Text.of(["class Shape:", "    @override", "    def area(self):", "        pass"]);
  expect(apply(doc, suppressChange(doc, 1, "PyOverrideDecorator"))).toBe(
    "class Shape:\n    # noinspection PyOverrideDecorator\n    @override\n    def area(self):\n        pass",
  );
  const commented = Text.of(["class Shape:", "    # noinspection PyAbstractClass", "    def area(self):"]);
  expect(apply(commented, suppressChange(commented, 2, "PyOverrideDecorator"))).toBe(
    "class Shape:\n    # noinspection PyAbstractClass,PyOverrideDecorator\n    def area(self):",
  );
  expect(apply(commented, suppressChange(commented, 2, "PyAbstractClass"))).toBe(commented.toString());
  const stacked = Text.of([
    "class Shape:",
    "    # noinspection PyAbstractClass",
    "    # keep this",
    "    def area(self):",
  ]);
  expect(apply(stacked, suppressChange(stacked, 3, "PyOverrideDecorator"))).toBe(
    "class Shape:\n    # noinspection PyAbstractClass,PyOverrideDecorator\n    # keep this\n    def area(self):",
  );
  // A comment at another indentation belongs to other code.
  expect(apply(commented, suppressChange(commented, 0, "PyAbstractClass"))).toBe(
    "# noinspection PyAbstractClass\n" + commented.toString(),
  );
});

it("offers no Suppress rows once the text has changed since the facts were read", () => {
  const doc = Text.of(["class Shape:", "    pass", "", "    @override", "    def area(self):", "        pass"]);
  const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor: doc.line(5).from + 10 } }) });
  const latest = { facts: FACTS, doc: view.state.doc };
  const rows = suppressControls(view, "builtin:python-override", latest);
  expect(rows.map((r) => r.label)).toEqual(["Suppress for statement", "Suppress for function", "Suppress for class"]);
  view.dispatch({ changes: { from: 0, insert: "import os\n" } });
  expect(suppressControls(view, "builtin:python-override", latest)).toEqual([]);
  // A row picked from a menu opened before the edit does nothing.
  rows[0]!.run();
  expect(view.state.doc.line(1).text).toBe("import os");
  view.destroy();
});

it("keeps a read-only document unchanged", () => {
  const doc = Text.of(["class Shape:", "    pass", "", "    @override", "    def area(self):", "        pass"]);
  const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor: doc.line(5).from + 10 } }) });
  const latest = { facts: FACTS, doc: view.state.doc };
  const [row] = suppressControls(view, "builtin:python-override", latest);
  view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.readOnly.of(true)) });
  expect(suppressControls(view, "builtin:python-override", latest)).toEqual([]);
  row!.run();
  expect(view.state.doc).toBe(doc);
  view.destroy();
});

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;

const EMPTY_FACTS: PythonFacts = { classes: [], suppressions: [], shadowings: [] };

const pythonView = (doc: string, anchor: number) =>
  new EditorView({
    state: completedSyntaxState(EditorState.create({ doc, extensions: [python], selection: { anchor } })),
  });

const syntaxRows = (view: EditorView, inspectionId = "builtin:python-division-by-zero") =>
  suppressControls(view, inspectionId, { facts: EMPTY_FACTS, doc: view.state.doc });

/** Runs the row with `label` in a fresh view and returns the resulting document. */
const runRow = (doc: string, anchor: number, label: string, inspectionId = "builtin:python-division-by-zero") => {
  const view = pythonView(doc, anchor);
  const row = syntaxRows(view, inspectionId).find((r) => r.label === label);
  expect(row).toBeDefined();
  row!.run();
  const result = view.state.doc.toString();
  view.destroy();
  return result;
};

it("suppresses a finding inside a top-level function from the syntax tree", () => {
  const doc = ["def f():", "    return 1 / 0"].join("\n");
  const anchor = doc.indexOf("/");
  const view = pythonView(doc, anchor);
  expect(syntaxRows(view).map((r) => r.label)).toEqual(["Suppress for statement", "Suppress for function"]);
  view.destroy();
  expect(runRow(doc, anchor, "Suppress for statement")).toBe(
    "def f():\n    # noinspection PyDivisionByZero\n    return 1 / 0",
  );
  expect(runRow(doc, anchor, "Suppress for function")).toBe(
    "# noinspection PyDivisionByZero\ndef f():\n    return 1 / 0",
  );
});

it("adds a class row for a finding inside a method", () => {
  const doc = ["class Shape:", "    def area(self):", "        return 1 / 0"].join("\n");
  const anchor = doc.indexOf("/");
  const view = pythonView(doc, anchor);
  expect(syntaxRows(view).map((r) => r.label)).toEqual([
    "Suppress for statement",
    "Suppress for function",
    "Suppress for class",
  ]);
  view.destroy();
  expect(runRow(doc, anchor, "Suppress for statement")).toBe(
    "class Shape:\n    def area(self):\n        # noinspection PyDivisionByZero\n        return 1 / 0",
  );
  expect(runRow(doc, anchor, "Suppress for function")).toBe(
    "class Shape:\n    # noinspection PyDivisionByZero\n    def area(self):\n        return 1 / 0",
  );
  expect(runRow(doc, anchor, "Suppress for class")).toBe(
    "# noinspection PyDivisionByZero\nclass Shape:\n    def area(self):\n        return 1 / 0",
  );
});

it("suppresses a default argument at the definition line", () => {
  const doc = "def f(x=[]):\n    pass";
  const anchor = doc.indexOf("[]") + 1;
  const view = pythonView(doc, anchor);
  expect(syntaxRows(view).map((r) => r.label)).toEqual(["Suppress for statement", "Suppress for function"]);
  view.destroy();
  expect(runRow(doc, anchor, "Suppress for statement")).toBe("# noinspection PyDivisionByZero\ndef f(x=[]):\n    pass");
  expect(runRow(doc, anchor, "Suppress for function")).toBe("# noinspection PyDivisionByZero\ndef f(x=[]):\n    pass");
});

it("points a decorated method's rows at its first decorator and its class", () => {
  const doc = ["class Shape:", "    @override", "    def area(self):", "        return 1 / 0"].join("\n");
  const decorator = doc.indexOf("override") + 1;
  const defLine = doc.indexOf("area") + 1;
  for (const anchor of [decorator, defLine]) {
    const view = pythonView(doc, anchor);
    expect(syntaxRows(view).map((r) => r.label)).toEqual([
      "Suppress for statement",
      "Suppress for function",
      "Suppress for class",
    ]);
    view.destroy();
    expect(runRow(doc, anchor, "Suppress for statement")).toBe(
      "class Shape:\n    # noinspection PyDivisionByZero\n    @override\n    def area(self):\n        return 1 / 0",
    );
    expect(runRow(doc, anchor, "Suppress for function")).toBe(
      "class Shape:\n    # noinspection PyDivisionByZero\n    @override\n    def area(self):\n        return 1 / 0",
    );
    expect(runRow(doc, anchor, "Suppress for class")).toBe(
      "# noinspection PyDivisionByZero\nclass Shape:\n    @override\n    def area(self):\n        return 1 / 0",
    );
  }
});

it("suppresses a top-level module statement", () => {
  const doc = "x = 1 / 0\ny = 2";
  const anchor = doc.indexOf("/");
  const view = pythonView(doc, anchor);
  expect(syntaxRows(view).map((r) => r.label)).toEqual(["Suppress for statement"]);
  view.destroy();
  expect(runRow(doc, anchor, "Suppress for statement")).toBe("# noinspection PyDivisionByZero\nx = 1 / 0\ny = 2");
});

it("keeps the statement row off a second semicolon-separated statement", () => {
  const doc = "def f():\n    a = 1; b = 1 / 0";
  const anchor = doc.indexOf("/");
  const view = pythonView(doc, anchor);
  expect(syntaxRows(view).map((r) => r.label)).toEqual(["Suppress for function"]);
  view.destroy();
  expect(runRow(doc, anchor, "Suppress for function")).toBe(
    "# noinspection PyDivisionByZero\ndef f():\n    a = 1; b = 1 / 0",
  );
});

it("offers no syntax-tree Suppress rows once the text has changed", () => {
  const doc = "def f():\n    return 1 / 0";
  const anchor = doc.indexOf("/");
  const view = pythonView(doc, anchor);
  const latest = { facts: EMPTY_FACTS, doc: view.state.doc };
  const rows = suppressControls(view, "builtin:python-division-by-zero", latest);
  expect(rows.map((r) => r.label)).toEqual(["Suppress for statement", "Suppress for function"]);
  view.dispatch({ changes: { from: 0, insert: "import os\n" } });
  expect(suppressControls(view, "builtin:python-division-by-zero", latest)).toEqual([]);
  // A row picked from a menu opened before the edit does nothing.
  rows[0]!.run();
  expect(view.state.doc.line(1).text).toBe("import os");
  view.destroy();
});

it("keeps a read-only syntax-tree document unchanged", () => {
  const doc = "def f():\n    return 1 / 0";
  const anchor = doc.indexOf("/");
  const view = pythonView(doc, anchor);
  const latest = { facts: EMPTY_FACTS, doc: view.state.doc };
  const [row] = suppressControls(view, "builtin:python-division-by-zero", latest);
  expect(row).toBeDefined();
  view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.readOnly.of(true)) });
  expect(suppressControls(view, "builtin:python-division-by-zero", latest)).toEqual([]);
  row!.run();
  expect(view.state.doc.toString()).toBe(doc);
  view.destroy();
});
