/**
 * ERB (Embedded Ruby) editor mode: HTML outside `<% … %>`, Ruby inside. Each
 * region is tokenized by its own legacy stream mode on a sub-stream bounded at
 * the next delimiter, so neither mode sees the other's text.
 */
import { indentUnit, LanguageSupport, StreamLanguage, StringStream, type StreamParser } from "@codemirror/language";
import { EditorSelection, Prec, Text, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { editorPrefs } from "@/platform/editorSettings";
import { clipboardDocumentPath } from "./clipboard";
import { nextLiveSnippetField } from "./linkedSnippet";

type State<H, R> = {
  html: H;
  ruby: R;
  inRuby: boolean;
  inComment: boolean;
  /** Inside `<%% … %>`, which ERB prints as `<% … %>`; tags nested in it still run. */
  inLiteral: boolean;
  indentUnit: number;
};

/** `<%%>` is left as an empty tag: it is what `<%` and `%>` look like before anything is typed between them. */
const OPEN = /<%(?:==|=|-|#|%(?!>))?/;
const CLOSE = /-?%>/;

export function erbParser<H, R>(html: StreamParser<H>, ruby: StreamParser<R>): StreamParser<State<H, R>> {
  const copy = <S>(base: StreamParser<S>, state: S): S =>
    base.copyState
      ? base.copyState(state)
      : (Object.fromEntries(
          Object.entries(state as object).map(([k, v]) => [k, Array.isArray(v) ? v.slice() : v]),
        ) as S);

  /** Runs `base` on `stream` cut at `end`, then advances `stream` to where it stopped. */
  const within = <S>(stream: StringStream, end: number, base: StreamParser<S>, state: S): string | null => {
    const sub = new StringStream(stream.string.slice(0, end), 4, stream.indentUnit);
    sub.pos = stream.pos;
    sub.start = stream.start;
    const style = base.token(sub, state);
    stream.pos = Math.max(sub.pos, stream.pos + (sub.pos === stream.pos ? 1 : 0));
    return style;
  };

  /** Reads a `<%# … %>` comment up to its delimiter, or to the end of the line when it goes on below. */
  const comment = (stream: StringStream, state: State<H, R>): string => {
    const close = stream.string.indexOf("%>", stream.pos);
    state.inComment = close < 0;
    stream.pos = close < 0 ? stream.string.length : close + 2;
    return "comment";
  };

  return {
    name: "erb",
    languageData: { ...html.languageData, commentTokens: { block: { open: "<%#", close: "%>" } } },
    tokenTable: { ...html.tokenTable, ...ruby.tokenTable, erbDelimiter: tags.special(tags.brace) },
    startState: (indentUnit) => ({
      html: html.startState!(indentUnit),
      ruby: ruby.startState!(indentUnit),
      inRuby: false,
      inComment: false,
      inLiteral: false,
      indentUnit,
    }),
    copyState: (s) => ({ ...s, html: copy(html, s.html), ruby: copy(ruby, s.ruby) }),
    blankLine: (s, unit) => (s.inRuby ? ruby.blankLine?.(s.ruby, unit) : html.blankLine?.(s.html, unit)),
    indent: (s, text, cx) =>
      (s.inComment || (s.inLiteral && !s.inRuby)
        ? null
        : s.inRuby
          ? ruby.indent?.(s.ruby, text, cx)
          : html.indent?.(s.html, text, cx)) ?? null,
    token(stream, state) {
      if (state.inComment) return comment(stream, state);
      const rest = stream.string.slice(stream.pos);
      if (!state.inRuby) {
        const open = OPEN.exec(rest);
        if (open?.index === 0) {
          stream.pos += open[0].length;
          if (open[0] === "<%%") {
            state.inLiteral = true;
            return "escape";
          }
          if (open[0] === "<%#") return comment(stream, state);
          state.inRuby = true;
          return "erbDelimiter";
        }
        if (state.inLiteral) {
          const close = CLOSE.exec(rest);
          if (close?.index === 0) {
            stream.pos += close[0].length;
            state.inLiteral = false;
            return "escape";
          }
          stream.pos += Math.min(open?.index ?? rest.length, close?.index ?? rest.length);
          return null;
        }
        return within(stream, open ? stream.pos + open.index : stream.string.length, html, state.html);
      }
      const close = CLOSE.exec(rest);
      if (close?.index === 0) {
        stream.pos += close[0].length;
        state.inRuby = false;
        return "erbDelimiter";
      }
      return within(stream, close ? stream.pos + close.index : stream.string.length, ruby, state.ruby);
    },
  };
}

/** A finished `<% … %>` tag of the template, but for those in comments. */
interface ErbTag {
  from: number;
  to: number;
  /** The first word of the Ruby code: `if`, `else`, `end`, `each`; empty for an empty tag. */
  name: string;
  /** It starts a block: `<% if a %>`, not `<%= a if b %>`. */
  opens: boolean;
  /** The end tag of the block, with the trim markers of the start: `<% end %>`. */
  end: string;
}

const BLOCK_KEYWORDS = new Set(["if", "unless", "case", "while", "until", "for", "begin"]);
const MIDDLE_TAGS = new Map<string, readonly string[]>([
  ["if", ["elsif", "else"]],
  ["unless", ["else"]],
  ["case", ["when", "in", "else"]],
  ["begin", ["rescue", "else", "ensure"]],
]);
const MIDDLE_WORDS = new Set([...MIDDLE_TAGS.values()].flat());

const ERB_STRING = /"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'/.source;
const ERB_COMMENT = /<%#[^]*?(?:%>|$)/.source;
const ERB_TAG = `<%(?![%#])(-)?(==|=)?(\\s?)((?:${ERB_STRING}|(?!-?%>)[^])*)(-)?%>`;

/** Indentation is part of the output in `.yml.erb` and the like: the block keeps its there. */
const OUTPUT_INDENT = /\.(?:ya?ml|text|txt)\.erb$/i;

/** The Ruby code of a tag, its strings and line comments blanked out. */
function rubyCode(content: string): string {
  return content.replace(new RegExp(ERB_STRING, "g"), " ").replace(/#.*$/gm, " ");
}

/** The finished tags of `text`, but for those in comments; a `<%%` literal marker is skipped over. */
function erbTags(text: string): ErbTag[] {
  const tags: ErbTag[] = [];
  const pattern = new RegExp(`${ERB_COMMENT}|<%%|${ERB_TAG}`, "g");
  for (let m; (m = pattern.exec(text));) {
    const [, openTrim, , openSpace, content, closeTrim] = m;
    if (content === undefined) continue;
    const code = rubyCode(content);
    const first = /^\s*(\w+)/.exec(code)?.[1] ?? "";
    if (MIDDLE_WORDS.has(first) || first == "end") {
      tags.push({ from: m.index, to: pattern.lastIndex, name: first, opens: false, end: "" });
      continue;
    }
    let blocks = BLOCK_KEYWORDS.has(first) ? 1 : 0;
    if (/\bdo\s*(?:\|[^|]*\|)?\s*$/.test(code) && !(first == "while" || first == "until" || first == "for")) blocks++;
    const end = blocks - (code.match(/\bend\b/g)?.length ?? 0);
    if (end > 0) {
      tags.push({
        from: m.index,
        to: pattern.lastIndex,
        name: first || "do",
        opens: true,
        end: `<%${openTrim ?? ""}${openSpace}end${/\s$/.test(content) ? " " : ""}${closeTrim ?? ""}%>`,
      });
    } else tags.push({ from: m.index, to: pattern.lastIndex, name: first || "do", opens: false, end: "" });
  }
  return tags;
}

/** How many of `tags` are errors: blocks with no end tag, and middle and end tags with no block. */
function countErrors(tags: readonly ErbTag[]): number {
  let errors = 0;
  const open: string[] = [];
  for (const { name, opens } of tags) {
    if (opens) open.push(name);
    else if (name == "end") {
      if (!open.pop()) errors++;
    } else if (MIDDLE_WORDS.has(name) && !MIDDLE_TAGS.get(open.at(-1) ?? "")?.includes(name)) errors++;
  }
  return errors + open.length;
}

/**
 * Typing the `>` of a tag's `%>` replaces the `%>` the caret stands before. A block tag gets its
 * `<% end %>` after the caret when it has none, and an end tag typed right before a spare one replaces it.
 */
const endTag = Prec.high(
  EditorView.inputHandler.of((view, from, to, text) => {
    const { state } = view;
    if (text != ">" || from != to || state.selection.ranges.length > 1 || state.readOnly) return false;
    if (state.sliceDoc(from - 1, from) != "%") return false;
    const paired = state.sliceDoc(from, from + 2) == "%>" ? 2 : 0;
    const caret = from + 1;
    const doc = `${state.sliceDoc(0, from)}>${state.sliceDoc(from + paired)}`;
    const tags = erbTags(doc);
    const index = tags.findIndex((tag) => tag.to == caret);
    const tag = tags[index];
    if (!tag) return false;

    let end = "";
    let spare = 0;
    const next = tags[index + 1];
    if (tag.opens) {
      const closed = [
        ...tags.slice(0, index + 1),
        { from: caret, to: caret, name: "end", opens: false, end: "" },
        ...tags.slice(index + 1),
      ];
      if (countErrors(closed) < countErrors(tags)) end = tag.end;
    } else if (tag.name == "end" && next?.from == caret && next.name == "end") {
      if (countErrors(tags.filter((other) => other != next)) < countErrors(tags)) spare = next.to - next.from;
    }
    if (!end && !spare && !paired) return false;
    view.dispatch({
      changes: { from, to: from + paired + spare, insert: `>${end}` },
      selection: EditorSelection.cursor(caret),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  }),
);

/**
 * Enter between a block's start and its `<% end %>` puts the caret on a line of its own, indented one
 * level deeper in pages; in a file whose indentation is part of the output the block keeps its own.
 */
function enterInBlock(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
  const { head } = main;
  if (state.sliceDoc(head - 2, head) != "%>" || state.sliceDoc(head, head + 2) != "<%") return false;
  const tags = erbTags(state.doc.toString());
  const index = tags.findIndex((tag) => tag.to == head);
  const start = tags[index];
  const end = tags[index + 1];
  if (!start?.opens || end?.from != head || end.name != "end") return false;
  if (nextLiveSnippetField(view)) return true;
  const indent = /^[ \t]*/.exec(state.doc.lineAt(start.from).text)![0];
  const inner = OUTPUT_INDENT.test(state.facet(clipboardDocumentPath)) ? indent : indent + state.facet(indentUnit);
  view.dispatch({
    changes: { from: head, insert: Text.of(["", inner, indent]) },
    selection: EditorSelection.cursor(head + 1 + inner.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

const blockTyping: Extension = [endTag, Prec.high(keymap.of([{ key: "Enter", run: enterInBlock }]))];

export async function erb(): Promise<LanguageSupport> {
  const [{ html }, { ruby }] = await Promise.all([
    import("@codemirror/legacy-modes/mode/xml"),
    import("@codemirror/legacy-modes/mode/ruby"),
  ]);
  return new LanguageSupport(StreamLanguage.define(erbParser(html, ruby)), blockTyping);
}
