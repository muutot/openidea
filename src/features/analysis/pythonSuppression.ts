/**
 * PyCharm's `# noinspection <Id>` comments for the IDE's own Python inspections: the parser
 * reports which code each comment covers (`PythonFacts.suppressions`), problems there are
 * dropped, and ⌥↵ offers Suppress for statement / function / class to write the comment.
 * Ruff and basedpyright have suppress fixes of their own (`# noqa`, `# pyright: ignore`).
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { suppressIdOf } from "@/platform/inspections";
import type { Diagnostic, PythonFacts, PythonSuppression, Range } from "@/platform/ipc";

type Pos = Range["start"];

const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col <= b.col);
const within = (pos: Pos, range: Range) => before(range.start, pos) && before(pos, range.end);

/** Whether a `# noinspection` comment covers `d` (its `code` is the inspection id). */
export function isSuppressed(d: Diagnostic, suppressions: readonly PythonSuppression[]): boolean {
  const id = suppressIdOf(d.code ?? "");
  return (
    !!id && suppressions.some((s) => (s.ids.includes(id) || s.ids.includes("ALL")) && within(d.range.start, s.range))
  );
}

export type SuppressTarget = "statement" | "function" | "class";

/**
 * Where each Suppress fix writes its comment for a problem at `pos`: the line its
 * definition starts on. The inspections report on class and method names, so the
 * statement is that definition itself.
 */
export function suppressTargets(facts: PythonFacts, pos: Pos): { target: SuppressTarget; line: number }[] {
  for (const cls of facts.classes) {
    const method = cls.methods.find((m) => within(pos, m.selection));
    if (method)
      return [
        { target: "statement", line: method.definitionLine },
        { target: "function", line: method.definitionLine },
        { target: "class", line: cls.definitionLine },
      ];
  }
  const cls = facts.classes.find((c) => within(pos, c.selection));
  return cls
    ? [
        { target: "statement", line: cls.definitionLine },
        { target: "class", line: cls.definitionLine },
      ]
    : [];
}

/** Children of Script/Body that are punctuation or comments, never statements. */
const BODY_TOKENS = new Set([":", "newline", "indent", "dedent", ";", "Comment"]);

/** The statement `node` is or belongs to: a direct Script/Body entry or a part of a StatementGroup there. */
function statementOf(node: SyntaxNode): SyntaxNode | null {
  if (BODY_TOKENS.has(node.name)) return null;
  const parent = node.parent;
  if (!parent) return null;
  if (parent.name === "Script" || parent.name === "Body") return node;
  if (parent.name !== "StatementGroup") return null;
  const grand = parent.parent;
  return grand && (grand.name === "Script" || grand.name === "Body") ? node : null;
}

/** `node` with its DecoratedStatement wrapper, whose start line is the first decorator's. */
function definitionNode(node: SyntaxNode): SyntaxNode {
  return node.parent?.name === "DecoratedStatement" ? node.parent : node;
}

/** Suppress targets for `head` from the Python syntax tree, for findings the parser facts do not place. */
function syntaxSuppressTargets(view: EditorView, head: number): { target: SuppressTarget; line: number }[] {
  const tree = ensureSyntaxTree(view.state, head, 50) ?? syntaxTree(view.state);
  if (head > tree.length) return [];
  let best: { statement: SyntaxNode; fn: SyntaxNode | null; cls: SyntaxNode | null } | null = null;
  for (const side of [-1, 1] as const) {
    let statement: SyntaxNode | null = null;
    let fn: SyntaxNode | null = null;
    let cls: SyntaxNode | null = null;
    for (let node: SyntaxNode | null = tree.resolveInner(head, side); node; node = node.parent) {
      if (!statement) statement = statementOf(node);
      if (!fn && node.name === "FunctionDefinition") fn = node;
      if (!cls && node.name === "ClassDefinition") cls = node;
    }
    // A caret can sit on either edge of the problem's range: keep the innermost statement found.
    if (statement && (!best || statement.to - statement.from < best.statement.to - best.statement.from))
      best = { statement, fn, cls };
  }
  if (!best) return [];
  const doc = view.state.doc;
  const lineOf = (node: SyntaxNode) => doc.lineAt(node.from).number - 1;
  const rows: { target: SuppressTarget; line: number }[] = [];
  // A second statement on a `a = 1; b = 2` line starts mid-line: a comment above the line names the first one.
  const start = doc.lineAt(best.statement.from);
  if (!doc.sliceString(start.from, best.statement.from).trim())
    rows.push({ target: "statement", line: start.number - 1 });
  const { statement, fn, cls } = best;
  if (fn) rows.push({ target: "function", line: lineOf(definitionNode(fn)) });
  else if (statement.name === "DecoratedStatement" && statement.getChild("FunctionDefinition"))
    rows.push({ target: "function", line: lineOf(statement) });
  if (cls) rows.push({ target: "class", line: lineOf(definitionNode(cls)) });
  else if (statement.name === "DecoratedStatement" && statement.getChild("ClassDefinition"))
    rows.push({ target: "class", line: lineOf(statement) });
  return rows;
}

const NOINSPECTION = /^\s*#\s*noinspection\s+(.*?)\s*$/;

/** The change that suppresses `id` above 0-based `line`: a new comment, or `id` added to the one there. */
export function suppressChange(doc: Text, line: number, id: string): { from: number; to?: number; insert: string } {
  const target = doc.line(line + 1);
  const indent = /^\s*/.exec(target.text)![0];
  for (let row = line; row > 0; row--) {
    const above = doc.line(row);
    if (!above.text.startsWith(`${indent}#`)) break;
    const m = NOINSPECTION.exec(above.text);
    if (!m) continue;
    const ids = m[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.includes(id) || ids.includes("ALL")) return { from: above.from, insert: "" };
    return { from: above.from, to: above.to, insert: `${indent}# noinspection ${[...ids, id].join(",")}` };
  }
  return { from: target.from, insert: `${indent}# noinspection ${id}\n` };
}

const LABELS: Record<SuppressTarget, string> = {
  statement: "Suppress for statement",
  function: "Suppress for function",
  class: "Suppress for class",
};

/** Facts of a document and the text they were read from. */
export interface FactsOf {
  facts: PythonFacts;
  doc: Text;
}

/**
 * The ⌥↵ Suppress rows for inspection `inspectionId` at the caret, from the last run's facts.
 * After an edit their lines are stale: nothing is offered until the next run.
 */
export function suppressControls(
  view: EditorView,
  inspectionId: string,
  latest: FactsOf | undefined,
): ContributedIntention[] {
  const id = suppressIdOf(inspectionId);
  if (!id || !latest || latest.doc !== view.state.doc || view.state.readOnly) return [];
  const { facts, doc } = latest;
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  const found = suppressTargets(facts, { line: line.number - 1, col: head - line.from });
  const targets = found.length ? found : syntaxSuppressTargets(view, head);
  return targets.map(({ target, line }) => ({
    id: `inspection.suppress.${target}`,
    label: LABELS[target],
    run: () => {
      if (view.state.doc === doc && !view.state.readOnly)
        view.dispatch({ changes: suppressChange(doc, line, id), userEvent: "input" });
    },
  }));
}
