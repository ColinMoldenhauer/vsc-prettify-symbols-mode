import * as vscode from 'vscode';
import * as copyPaste from 'copy-paste';

import {Substitution, UglyRevelation, LanguageEntry, PrettyCursor, PrettyStyleProperties, PrettyStyle, assignStyleProperties, HideTextMethod, InsertionPosition, PreserveAlignment} from './configuration';
import * as pos from './position';
import {RangeSet} from './RangeSet';
import {DisjointRangeSet} from './DisjointRangeSet';
import * as drangeset from './DisjointRangeSet';
import * as textUtil from './text-util';
import * as tm from './text-mate';
import {MatchResult, iterateMatches, iterateMatchArray, mapIterator} from './regexp-iteration';
import * as decorations from './decorations';
import {PrettyModel, UpdateDecorationEntry, UpdateDecorationInstanceEntry} from './PrettyModel';

const debugging = false;
const activeEditorDecorationTimeout = 100;
const updateSelectionTimeout = 20;
const inactiveEditorDecorationTimeout = 500;
/** selection changes within this many ms after an edit are taken to be caused by the edit */
const editSelectionWindow = 100;

/** Ranges to highlight on pretty symbols and how VS Code draws the highlight */
interface Highlight {
  ranges: vscode.Range[],
  style: decorations.HighlightStyle,
}

/**
 * The styles of VS Code's highlights, taken from its CSS rules: word highlights (`.wordHighlightStrong` etc.),
 * the selection highlight (`.focused .selectionHighlight`) and find matches (`.currentFindMatch`, `.findMatch`)
 */
function highlightStyles() {
  const kind = vscode.window.activeColorTheme.kind;
  // the borders are dotted in high contrast themes, which are also the only ones that define the border colors by default
  const borderStyle = kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight ? 'dotted' : 'solid';
  const style = (background: string, border: string, width = 1, lineStyle = borderStyle) : decorations.HighlightStyle =>
    ({background: `var(--vscode-editor-${background}, transparent)`, border: {width: width, style: lineStyle, color: `var(--vscode-editor-${border})`}});
  return {
    // the selection (`.selected-text`); VS Code uses the inactive color when the editor does not have the focus
    selection: {background: 'var(--vscode-editor-selectionBackground, transparent)'},
    inactiveSelection: {background: 'var(--vscode-editor-inactiveSelectionBackground, transparent)'},
    write: style('wordHighlightStrongBackground', 'wordHighlightStrongBorder'),
    read: style('wordHighlightBackground', 'wordHighlightBorder'),
    text: style('wordHighlightTextBackground', 'wordHighlightTextBorder'),
    selectionHighlight: style('selectionHighlightBackground', 'selectionHighlightBorder'),
    currentFindMatch: style('findMatchBackground', 'findMatchBorder', 2, 'solid'),
    findMatch: style('findMatchHighlightBackground', 'findMatchHighlightBorder'),
  };
}

function escapeRegExp(text: string) : string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Combines the `before`/`after` styling of several decoration instances; later entries win */
function mergeRenderOptions(...options: (vscode.DecorationInstanceRenderOptions|undefined)[]) : vscode.DecorationInstanceRenderOptions|undefined {
  const present = options.filter(o => o !== undefined);
  if(present.length <= 1)
    return present[0];
  const result : vscode.DecorationInstanceRenderOptions = {};
  for(const o of present) {
    if(o.before)
      result.before = {...result.before, ...o.before};
    if(o.after)
      result.after = {...result.after, ...o.after};
  }
  return result;
}

function arrayEqual<T>(a1: readonly T[], a2: readonly T[], isEqual: (x:T,y:T)=>boolean = ((x,y) => x===y)) : boolean {
  if(a1.length!=a2.length)
    return false;
  for(let idx = 0; idx < a1.length; ++idx) {
    if(!isEqual(a1[idx],a2[idx]))
      return false;
  }
  return true;
}

class DebounceFunction implements vscode.Disposable {
  private timer?: NodeJS.Timeout = null;
  private callback?: () => void = null;
  constructor(private timeout: number) {}
  public dispose() {
    if(this.timer != null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
  public call(callback: () => void): void {
    this.callback = callback;
    if (this.timer == null) {
      this.timer = setTimeout(() => {
        this.callback();
        this.callback = null;
        this.timer = null;
      }, this.timeout);
    }
  }
}

export class PrettyDocumentController implements vscode.Disposable {
  private readonly model : PrettyModel;
  private readonly subscriptions : vscode.Disposable[] = [];
  private currentDecorations : UpdateDecorationEntry[] = [];
  private updateActiveEditor = new DebounceFunction(activeEditorDecorationTimeout);
  private updateInactiveEditors = new DebounceFunction(inactiveEditorDecorationTimeout);
  private updateSelection = new DebounceFunction(updateSelectionTimeout);
  /** occurrence highlights and selections drawn on the pretty symbols of the active editor; the entries are disjoint */
  private highlights : UpdateDecorationInstanceEntry[] = [];
  /** incremented whenever the highlights are recomputed or cleared; lets a pending computation notice that it is outdated */
  private highlightGeneration = 0;
  private highlightTimer?: NodeJS.Timeout = null;
  /** when the document was last edited (ms since epoch) */
  private lastEditTime = 0;

  public constructor(doc: vscode.TextDocument, settings: LanguageEntry, options: {hideTextMethod: HideTextMethod, insertionPosition?: InsertionPosition, preserveAlignment?: PreserveAlignment, textMateGrammar?: tm.IGrammar|null},
    private document = doc,
    private adjustCursorMovement = settings.adjustCursorMovement,
  ) {
    const docModel = {
      getText: (r?:vscode.Range) => this.document.getText(r),
      getLine: (n:number) => this.document.lineAt(n).text,
      getLineRange: (n:number) => this.document.lineAt(n).range,
      getLineCount: () => this.document.lineCount,
      validateRange: (r: vscode.Range) => this.document.validateRange(r),
    }
    this.model = new PrettyModel(docModel,settings,options);

    this.subscriptions.push(vscode.workspace.onDidChangeTextDocument((e) => {
      if(e.document == this.document)
        this.onChangeDocument(e);
    }));

    this.applyDecorations(this.getEditors(), this.model.getDecorationsList());
  }

  public dispose() {
    if(this.highlightTimer != null)
      clearTimeout(this.highlightTimer);
    this.model.dispose();
    this.subscriptions.forEach((s) => s.dispose());
  }

  private isOwnEditor(editor: vscode.TextEditor|undefined) : editor is vscode.TextEditor {
    return editor !== undefined && editor.document.uri.toString() === this.document.uri.toString();
  }

  private getEditors() {
    return vscode.window.visibleTextEditors.filter(editor => this.isOwnEditor(editor));
  }

  public gotFocus(editor: vscode.TextEditor) {
    this.applyDecorations(this.getEditors(), this.currentDecorations);
  }

  public copyDecorated(editor: vscode.TextEditor) : Promise<void> {
    function doCopy(x: any) {
      return new Promise<void>((resolve, reject) => copyPaste.copy(x, (err) => err ? reject(err) : resolve()));
    }
    const copy = editor.selections.map(sel => this.model.getDecoratedText(sel));
    if(copy.length === 0)
      return Promise.resolve();
    else
      return doCopy(copy.join('\n'))
  }

  private applyActiveEditorDecorations(
    editors: Iterable<vscode.TextEditor>,
    decs: UpdateDecorationEntry[],
    revealRanges?: vscode.Range[],
    prettyCursors?: UpdateDecorationInstanceEntry,
  ): void {
    this.updateActiveEditor.call(() => {
      try {
        for(const editor of editors) {
          const cursors = prettyCursors
            || this.model.renderPrettyCursor(editor.selections);
          // Which ranges should *not* be prettified?
          const reveal = revealRanges
            || this.model.revealSelections(editor.selections).ranges
          const highlights = this.highlights;
          decs.forEach(d => editor.setDecorations(
            d.decoration,
            // d.ranges.map(r => {range: r})
            d.ranges
              // Decorate only those not revealed
              .filter(r => reveal.every(s => s.intersection(r) === undefined))
              // Show cursors and occurrence highlights
              .map(r => {
                if(d.plain)
                  return {range: r};
                const highlight = highlights.find(h => h.ranges.isOverlapping(r));
                return {
                  range: r,
                  renderOptions: mergeRenderOptions(
                    highlight ? highlight.decoration : undefined,
                    cursors && cursors.ranges.isOverlapping(r) ? cursors.decoration : undefined,
                  ),
                };
              })
          ));
        }
      } catch(err) {
        console.error(err)
      }
    });
  }

  private applyInactiveEditorDecorations(
    editors: Iterable<vscode.TextEditor>,
    decs: UpdateDecorationEntry[],
  ): void {
    this.updateInactiveEditors.call(() => {
      try {
        for(const editor of editors) {
          if(editor === vscode.window.activeTextEditor)
            continue;
          decs.forEach(d => editor.setDecorations(d.decoration, d.ranges));
        }	
      } catch(err) {
        console.error(err)
      }
    });
  }

  private applyDecorations(editors: Iterable<vscode.TextEditor>, decs: UpdateDecorationEntry[]) {
    this.currentDecorations = decs;
    // the active editor may show a different document (e.g. when settings are reloaded while another file is focused)
    const activeEditor = vscode.window.activeTextEditor;
    this.applyActiveEditorDecorations(this.isOwnEditor(activeEditor) ? [activeEditor] : [], decs);
    this.applyInactiveEditorDecorations(editors, decs);
  }

  private onChangeDocument(event: vscode.TextDocumentChangeEvent) {
    const hadHighlights = this.highlights.length > 0;
    if(event.contentChanges.length > 0) {
      // like VS Code, drop the occurrence highlights on edits; their ranges are outdated anyway
      this.lastEditTime = Date.now();
      this.clearHighlights();
    }
    if(this.model.applyChanges(event.contentChanges) || (hadHighlights && this.highlights.length === 0))
      this.applyDecorations(this.getEditors(), this.model.getDecorationsList())
  }

  public refresh() {
    this.model.recomputeDecorations();
    this.applyDecorations(this.getEditors(), this.model.getDecorationsList());
  }

  private lastSelections = new Map<vscode.TextEditor, readonly vscode.Selection[]>();
  public adjustCursor(editor: vscode.TextEditor, fromMouse: boolean = false): null|readonly vscode.Selection[] {
    let updated = false;
    let adjustedSelections : vscode.Selection[] = [];
    let before = this.lastSelections.get(editor);
    if(!before) {
      this.lastSelections.set(editor,editor.selections);
      return editor.selections;
    }
    const after = editor.selections;
    // compare by value: setting the adjusted selections below triggers another event with equal selections
    if(arrayEqual(before,after,(x,y) => x.anchor.isEqual(y.anchor) && x.active.isEqual(y.active)))
      return null;

    after.forEach((sel,idx) => {
      if(before[idx] === undefined) {
        adjustedSelections.push(new vscode.Selection(sel.anchor,sel.active));
        return;
      }
      const ranges = this.model.getPrettySubstitutionsRanges();
      const adjusted = fromMouse
        ? {pos: pos.adjustMouseSelection(sel.anchor,sel.active,ranges)}
        : pos.adjustCursorMovement(before[idx].active,sel.active,this.document,ranges);
      if(!adjusted.pos.isEqual(sel.active)) {
        updated = true;
      }

      // if anchor==active, then adjust both; otherwise just adjust the active position
      if(sel.anchor.isEqual(sel.active))
        adjustedSelections.push(new vscode.Selection(adjusted.pos,adjusted.pos));
      else
        adjustedSelections.push(new vscode.Selection(sel.anchor,adjusted.pos));
    });

    this.lastSelections.set(editor,adjustedSelections);

    // could cause this method to be called again, but since we've set the
    // last-selection to adjustedSelections, we will immediately return. 
    if(updated)
      editor.selections = adjustedSelections;

    return adjustedSelections;
  }

  /** Forgets the occurrence highlights and cancels pending computations of them; does not redraw */
  private clearHighlights() {
    ++this.highlightGeneration;
    if(this.highlightTimer != null) {
      clearTimeout(this.highlightTimer);
      this.highlightTimer = null;
    }
    this.highlights = [];
  }

  /**
   * Recomputes the occurrence highlights and the selection styling after the selection changed. VS Code
   * draws them over the hidden text, where they are (nearly) invisible, so we repeat them on the pretty symbols.
   */
  private updateHighlights(editor: vscode.TextEditor, selections: readonly vscode.Selection[], kind?: vscode.TextEditorSelectionChangeKind) {
    const generation = ++this.highlightGeneration;
    if(this.highlightTimer != null)
      clearTimeout(this.highlightTimer);
    const findMatch = PrettyDocumentController.isFindMatch(selections, kind);
    // the delay only applies to the word highlighter; VS Code draws find matches right away
    const delay = findMatch ? 0 : vscode.workspace.getConfiguration('editor', this.document).get<number>('occurrencesHighlightDelay', 0);
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      (findMatch ? Promise.resolve(this.computeFindHighlights(selections[0])) : this.computeHighlights(selections)).then(highlights => {
        if(generation !== this.highlightGeneration)
          return;
        // we cannot tell whether the editor has the focus; when the find widget moved the selection, the widget has it
        const styles = highlightStyles();
        const selection = {ranges: selections.filter(s => !s.isEmpty), style: findMatch ? styles.inactiveSelection : styles.selection};
        const rendered = this.model.renderHighlights(highlights, selection);
        if(rendered.length === 0 && this.highlights.length === 0)
          return;
        this.highlights = rendered;
        this.applyActiveEditorDecorations([editor], this.model.getDecorationsList());
      }, err => console.error(err));
    }, delay);
  }

  /**
   * Whether a selection change is (probably) the find widget moving to a match. Extensions cannot read the
   * find widget, but it selects the current match through the API, which reports the change as a command.
   * So do other commands (e.g. Go to Definition) and extensions that move the selection (e.g. Vim emulation).
   */
  private static isFindMatch(selections: readonly vscode.Selection[], kind?: vscode.TextEditorSelectionChangeKind) : boolean {
    return kind === vscode.TextEditorSelectionChangeKind.Command && selections.length === 1 && !selections[0].isEmpty;
  }

  /**
   * Mirrors VS Code's find match highlights, taking the selection for the current match and its text for the
   * search term. The find widget's toggles cannot be read; with all off (the default) it searches the literal
   * text, ignoring case.
   */
  private computeFindHighlights(match: vscode.Selection) : Highlight[] {
    const styles = highlightStyles();
    const others = this.findOccurrences(this.document.getText(match), false)
      .filter(r => !r.isEqual(match));
    return [
      {ranges: [match], style: styles.currentFindMatch},
      {ranges: others, style: styles.findMatch},
    ].filter(h => h.ranges.length > 0);
  }

  /** Mirrors VS Code's word highlighter and selection highlighter; strongest highlights first */
  private async computeHighlights(selections: readonly vscode.Selection[]) : Promise<Highlight[]> {
    const primary = selections[0];
    if(!primary)
      return [];
    const config = vscode.workspace.getConfiguration('editor', this.document);
    const highlightStyle = highlightStyles();
    const highlights : Highlight[] = [];

    // word highlighter: the primary selection must lie within one word
    const occurrencesHighlight = config.get<string|boolean>('occurrencesHighlight', 'singleFile');
    if(occurrencesHighlight !== 'off' && occurrencesHighlight !== false && primary.isSingleLine) {
      const word = this.document.getWordRangeAtPosition(primary.start);
      if(word && word.contains(primary)) {
        // includes VS Code's textual fallback (whole word, case sensitive) when no language provider answers
        const result = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
          'vscode.executeDocumentHighlights', this.document.uri, primary.active) || [];
        const ofKind = (kind: vscode.DocumentHighlightKind) =>
          result.filter(h => (h.kind ?? vscode.DocumentHighlightKind.Text) === kind).map(h => h.range);
        highlights.push(
          {ranges: ofKind(vscode.DocumentHighlightKind.Write), style: highlightStyle.write},
          {ranges: ofKind(vscode.DocumentHighlightKind.Read), style: highlightStyle.read},
          {ranges: ofKind(vscode.DocumentHighlightKind.Text), style: highlightStyle.text},
        );
      }
    }

    if(config.get<boolean>('selectionHighlight', true))
      highlights.push({ranges: this.findSelectionOccurrences(selections, config), style: highlightStyle.selectionHighlight});

    return highlights.filter(h => h.ranges.length > 0);
  }

  /** The other occurrences of the selected text, as VS Code's selection highlighter finds them */
  private findSelectionOccurrences(selections: readonly vscode.Selection[], config: vscode.WorkspaceConfiguration) : vscode.Range[] {
    const primary = selections[0];
    if(primary.isEmpty || (!primary.isSingleLine && !config.get<boolean>('selectionHighlightMultiline', false)))
      return [];
    const text = this.document.getText(primary);
    const maxLength = config.get<number>('selectionHighlightMaxLength', 200);
    if(/^[ \t]+$/.test(text) || (maxLength > 0 && text.length > maxLength))
      return [];
    // The default mode `findOptions` follows the find widget's toggles, which extensions cannot read; they are off unless the user turned them on
    const matchCase = config.get<string>('selectedTextMatchMode', 'findOptions') === 'caseSensitive';
    const normalize = (t: string) => matchCase ? t : t.toLowerCase();
    // with several selections, VS Code only highlights if they all select the same text
    if(selections.some(sel => normalize(this.document.getText(sel)) !== normalize(text)))
      return [];

    // skip the selections themselves
    return this.findOccurrences(text, matchCase)
      .filter(r => !selections.some(sel => sel.start.isEqual(r.start)));
  }

  /** All occurrences of `text` in the document */
  private findOccurrences(text: string, matchCase: boolean) : vscode.Range[] {
    const ranges : vscode.Range[] = [];
    const docText = this.document.getText();
    const re = new RegExp(escapeRegExp(text), matchCase ? 'g' : 'gi');
    for(let match = re.exec(docText); match !== null; match = re.exec(docText))
      ranges.push(new vscode.Range(this.document.positionAt(match.index), this.document.positionAt(match.index + match[0].length)));
    return ranges;
  }

  // Cache of revealed ranges (to prevent unnecessary updates)
  private revealedRanges: vscode.Range[] = [];
  private cursorRanges: vscode.Range[] = [];
  /**
   * The cursor has moved / the selection has changed. Reveal the original text,
   * box symbols, tec. as needed.
   * @param editor 
   */
  public selectionChanged(editor: vscode.TextEditor, kind?: vscode.TextEditorSelectionChangeKind) {
    const fromMouse = kind === vscode.TextEditorSelectionChangeKind.Mouse;
    // VS Code does not highlight occurrences when the cursor moves because of an edit (e.g. while typing)
    const causedByEdit = Date.now() - this.lastEditTime < editSelectionWindow;
    this.updateSelection.call(() => {
      let selections: null|readonly vscode.Selection[];
      if(this.adjustCursorMovement) {
        selections = this.adjustCursor(editor, fromMouse);
      } else {
        selections = editor.selections;
      }
      if(selections == null) {
        return;
      }

      if(causedByEdit)
        this.clearHighlights();
      else
        this.updateHighlights(editor, selections, kind);

      const cursors = this.model.renderPrettyCursor(selections);
      const cR = cursors == null ? [] : cursors.ranges.getRanges();
      const revealed = this.model.revealSelections(selections);
      if (!arrayEqual(revealed.ranges, this.revealedRanges)
      || !arrayEqual(cR, this.cursorRanges)) {
        this.applyActiveEditorDecorations(
          [editor],
          this.model.getDecorationsList(),
          revealed.ranges,
          cursors,
        );
      }
      this.revealedRanges = revealed.ranges;
      this.cursorRanges = cR;
    })

    // const r1 = this.model.revealSelections(editor.selections);
    // const r2 = this.model.renderPrettyCursor(editor.selections);
    // if(this.adjustCursorMovement)
    //   this.adjustCursor(editor);

    // if(r1) {
    //   editor.setDecorations(r1.decoration, r1.ranges);
    // }
    // if(r2)
    //   editor.setDecorations(r2.decoration, r2.ranges);
  }

}