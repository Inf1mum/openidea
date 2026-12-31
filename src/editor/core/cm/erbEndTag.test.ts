import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { baseExtensions, type SetupOptions } from "./setup";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `marked`, its caret at `|`, with the extensions of an editor tab. */
async function editor(marked: string, extra: Extension = [], path = "show.html.erb"): Promise<EditorView> {
  const at = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(at),
      extensions: [
        baseExtensions({
          ctx: { doc: 1, path, language: "erb", uiMode: null, readOnly: false },
          settings: undefined,
          info: { id: "erb" } as SetupOptions["info"],
          indent: { tabSize: 2, insertSpaces: true },
          language: await loadSupport(findLanguageDescription("ERB", "")!),
          docLength: doc.length,
          contributions: [],
        }),
        extra,
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

/** The document with `|` at the caret. */
function shown(v: EditorView): string {
  const { head } = v.state.selection.main;
  return `${v.state.sliceDoc(0, head)}|${v.state.sliceDoc(head)}`;
}

/** Types `text` key by key, `\n` as Enter, through the keymap and the input handlers. */
async function typed(marked: string, text: string, extra?: Extension, path?: string): Promise<string> {
  const v = await editor(marked, extra, path);
  for (const key of text) {
    if (key == "\n") {
      runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      continue;
    }
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(key), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, key, insert))) v.dispatch(insert());
  }
  return shown(v);
}

describe("the end tag of an ERB block tag", () => {
  it.each([
    ["<% if a %>", "<% end %>"],
    ["<% unless a %>", "<% end %>"],
    ["<% case a %>", "<% end %>"],
    ["<% while a %>", "<% end %>"],
    ["<% until a %>", "<% end %>"],
    ["<% for a in b %>", "<% end %>"],
    ["<% begin %>", "<% end %>"],
    ["<% items.each do |item| %>", "<% end %>"],
    ["<%= form_with model: @u do |f| %>", "<% end %>"],
    ["<% if a && b %>", "<% end %>"],
    ["<% if a > b %>", "<% end %>"],
    ["<% if a\n  and b %>", "<% end %>"],
    ["<%- if a -%>", "<%- end -%>"],
    ["<% if a -%>", "<% end -%>"],
    ["<%- if a %>", "<%- end %>"],
    ["<%if a%>", "<%end%>"],
  ])("is added when %s is typed", async (tag, end) => {
    expect(await typed("|", tag)).toBe(`${tag}|${end}`);
  });

  it.each([
    "<% x = 1 %>",
    "<%= a if b %>",
    "<%= x unless y %>",
    "<%= link_to 'do it', x %>",
    "<% if a then b end %>",
    "<% items.each do |i| puts i end %>",
    "<% while a do end %>",
    "<% else %>",
    "<% elsif a %>",
    "<% when 1 %>",
    "<% rescue %>",
    "<% end %>",
    "<%% if a %>",
  ])("is not added to %s", async (tag) => {
    expect(await typed("|", tag)).toBe(`${tag}|`);
  });

  it("is not added in a comment", async () => {
    expect(await typed("<%# <% if a %| %>", ">")).toBe("<%# <% if a %>| %>");
  });

  it("is not added when the block has one", async () => {
    expect(await typed("<% if a %|x<% end %>", ">")).toBe("<% if a %>|x<% end %>");
    expect(await typed("<% if a %|<% if b %><% end %><% else %><% end %>", ">")).toBe(
      "<% if a %>|<% if b %><% end %><% else %><% end %>",
    );
    expect(await typed("<% case a %|<% when 1 %>", ">")).toBe("<% case a %>|<% when 1 %>");
    expect(await typed("<% begin %|<% rescue %><% end %>", ">")).toBe("<% begin %>|<% rescue %><% end %>");
    // The block goes on with an else.
    expect(await typed("<% if a %|x<% else %>y", ">")).toBe("<% if a %>|x<% else %>y");
  });

  it("is added when the end tags after it belong to other blocks", async () => {
    expect(await typed("<% if a %>|<% else %><% end %>", "<% if b %>")).toBe(
      "<% if a %><% if b %>|<% end %><% else %><% end %>",
    );
    // The loop inside is the one without an end tag.
    expect(await typed("<% if a %|<% b.each do |x| %><% end %>", ">")).toBe(
      "<% if a %>|<% end %><% b.each do |x| %><% end %>",
    );
  });

  it("replaces the added one when typed", async () => {
    expect(await typed("|", "<% if a %><% end %>")).toBe("<% if a %><% end %>|");
    expect(await typed("<% if a %><% if b %>|<% end %>", "<% end %>")).toBe("<% if a %><% if b %><% end %>|<% end %>");
  });

  it("steps over a `%>` the caret already stands before", async () => {
    expect(await typed("<% if x %|%>", ">")).toBe("<% if x %>|<% end %>");
    expect(await typed("|", "<% include 'a.html' %>")).toBe("<% include 'a.html' %>|");
  });

  it("is of the tag typed, not of an unfinished one above it", async () => {
    expect(await typed("<% for a in b\n|", "<% if a %>")).toContain("<% if a %>|<% end %>");
  });

  it("goes in with the `>` in one edit, which undo takes back", async () => {
    await typed("<% if a %|", ">");
    undo(views.at(-1)!);
    expect(shown(views.at(-1)!)).toBe("<% if a %|");
  });

  it("leaves read-only text and several carets alone", async () => {
    expect(await typed("<% if a %|", ">", EditorState.readOnly.of(true))).not.toContain("end %>");
    const v = await editor("<% if a %|\n<% if b %", EditorState.allowMultipleSelections.of(true));
    v.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(9), EditorSelection.cursor(19)]) });
    expect(v.state.facet(EditorView.inputHandler).length).toBeGreaterThan(0);
    const insert = () => v.state.update(v.state.replaceSelection(">"), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, 19, 19, ">", insert))) v.dispatch(insert());
    expect(v.state.doc.toString()).not.toContain("end %>");
  });
});

describe("Enter between a block's start and its end tag", () => {
  it("gets a line of its own, and the content another, indented in pages", async () => {
    expect(await typed("<ul>\n  |\n</ul>", "<% for a in b %>\nx")).toBe(
      "<ul>\n  <% for a in b %>\n    x|\n  <% end %>\n</ul>",
    );
  });

  it("keeps the indentation in a file where it is part of the output", async () => {
    expect(await typed("a:\n  |", "<% if b %>\nx", [], "config.yml.erb")).toBe("a:\n  <% if b %>\n  x|\n  <% end %>");
  });

  it("stays on the line of the caret after a tag that starts no block", async () => {
    expect(await typed("<%= link_to 'x' %>|<% end %>", "\n")).toBe("<%= link_to 'x' %>\n|<% end %>");
  });
});
