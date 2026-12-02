/**
 * Copyright 2016 by Christian J. Bell
 * 
 * PrettyModel.ts
 * 
 * Models the substitutions within a text document
 */
import * as vscode from 'vscode';
import {Substitution, UglyRevelation, LanguageEntry, PrettyCursor, PrettyStyleProperties, PrettyStyle, assignStyleProperties, HideTextMethod, InsertionPosition, PreserveAlignment} from './configuration';
import {RangeSet} from './RangeSet';
import {DisjointRangeSet} from './DisjointRangeSet';
import * as drangeset from './DisjointRangeSet';
import * as textUtil from './text-util';
import * as tm from './text-mate';
import {MatchResult, iterateMatches, iterateMatchArray, mapIterator} from './regexp-iteration';
import * as decorations from './decorations';

const debugging = false;
const activeEditorDecorationTimeout = 20;
const inactiveEditorDecorationTimeout = 200;

interface PrettySubstitution {
	ugly: RegExp,
	pretty: string,
	decorationType: vscode.TextEditorDecorationType,
	ranges: DisjointRangeSet,
  index: number,
  scope?: string,
}

/** Decoration that pushes the text after it to the right by `padding` columns */
interface AlignmentPadding {
  decorationType: vscode.TextEditorDecorationType,
  /** each range ends where the padding is inserted */
  ranges: DisjointRangeSet,
}

export interface DocumentModel {
  getText: (r: vscode.Range) => string;
  getLine: (line: number) => string;
  getLineRange: (line: number) => vscode.Range;
  getLineCount: () => number;
  validateRange: (r: vscode.Range) => vscode.Range;
}

export interface UpdateDecorationEntry {
  decoration: vscode.TextEditorDecorationType,
  ranges: vscode.Range[],
  /** if set, the decoration is not part of a symbol and must not get the pretty-cursor styling */
  plain?: boolean,
}

export interface UpdateDecorationInstanceEntry {
  decoration: vscode.DecorationInstanceRenderOptions,
  ranges: DisjointRangeSet,
}

export class PrettyModel implements vscode.Disposable {
  private prettyDecorations : {scoped: PrettySubstitution[], unscoped: PrettySubstitution[]} = {scoped: [], unscoped: []};
  /** matches all of the target substitutions that ignore grammar scopes */
  private uglyUnscoped = new RegExp("","g");
  /** condictional ranges: tracks ranges where any edit within the range should cause the entire range to be reparsed */
  private conditionalRanges = new RangeSet();
  /** Padding that keeps the text after shortened symbols aligned; keyed by the number of columns */
  private alignmentPaddings = new Map<number, AlignmentPadding>();
  /** ranges of hidden text */
  private uglyDecorationRanges = new DisjointRangeSet();
  // /** ranges of non-hidden, styled text */
  // private styledDecorationRanges = new DisjointRangeSet();
  /** things to dispose of at the end */
  private subscriptions : vscode.Disposable[] = [];
  private changedUglies = false; // flag used to determine if the uglies have been updated

  // hides a "ugly" decorations
  private uglyDecoration: vscode.TextEditorDecorationType = null;
  // reveals the "ugly" decorations; is applied on top of uglyDecoration and should take priority
  private revealedUglyDecoration: vscode.TextEditorDecorationType = null;
  // draws a box around a pretty symbol
  private boxedSymbolDecoration: vscode.DecorationInstanceRenderOptions = null;

  // Stores the state for each line
  private grammarState : tm.StackElement[] = [];
  private grammar : null|tm.IGrammar = null;

  public constructor(doc: DocumentModel, settings: LanguageEntry, options: {hideTextMethod: HideTextMethod, insertionPosition?: InsertionPosition, preserveAlignment?: PreserveAlignment, textMateGrammar?: tm.IGrammar|null},
    private document = doc,
    private revealStrategy = settings.revealOn,
    private prettyCursor = settings.prettyCursor,
    private hideTextMethod = options.hideTextMethod,
    private insertionPosition: InsertionPosition = options.insertionPosition || 'before',
    private combineIdenticalScopes = settings.combineIdenticalScopes,
    private preserveAlignment: PreserveAlignment = options.preserveAlignment || 'off',
  ) {
    this.grammar = options.textMateGrammar || null;
    this.loadDecorations(settings.substitutions);

    // Parse whole document
    const docRange = new vscode.Range(0,0,this.document.getLineCount(),0);
    this.reparsePretties(docRange);
  }

  public dispose() {
    this.unloadDecorations();
    this.debugDecorations.forEach((val) => val.dec.dispose());
    this.subscriptions.forEach((s) => s.dispose());
  }

  public getDecorationsList() : UpdateDecorationEntry[] {
    const decs : UpdateDecorationEntry[] = [];
    if(this.uglyDecoration)
      decs.push({decoration: this.uglyDecoration, ranges: this.uglyDecorationRanges.getRanges()});
    for(const subst of this.allSubstitutions())
      decs.push({decoration: subst.decorationType, ranges: subst.ranges.getRanges()});
    for(const padding of this.alignmentPaddings.values())
      decs.push({decoration: padding.decorationType, ranges: padding.ranges.getRanges(), plain: true});
    if(debugging)
      this.debugDecorations.forEach((val) => decs.push({decoration: val.dec, ranges: val.ranges}));

    return decs;
  }

  private *allSubstitutions() : IterableIterator<PrettySubstitution> {
    yield *this.prettyDecorations.unscoped;
    yield *this.prettyDecorations.scoped;
  }

  /** the range sets that have to be kept in sync with the document: they are shifted by edits and cleared when reparsing */
  private *allRangeSets() : IterableIterator<DisjointRangeSet> {
    for(const subst of this.allSubstitutions())
      yield subst.ranges;
    for(const padding of this.alignmentPaddings.values())
      yield padding.ranges;
  }

  private unloadDecorations() {
    if(this.uglyDecoration)
      this.uglyDecoration.dispose();
    if(this.revealedUglyDecoration)
      this.revealedUglyDecoration.dispose();

    this.conditionalRanges = new RangeSet();
    this.uglyDecorationRanges = new DisjointRangeSet();
    // this.styledDecorationRanges = new DisjointRangeSet();
    for(const subst of this.allSubstitutions())
      subst.ranges = new DisjointRangeSet();
    this.debugDecorations.forEach((val) => val.ranges = []);

    for(const oldDecoration of this.allSubstitutions())
      oldDecoration.decorationType.dispose();
    for(const padding of this.alignmentPaddings.values())
      padding.decorationType.dispose();
    this.alignmentPaddings.clear();
  }

  private regexpOptionalGroup(re: string) {
    if(re)
      return `(?:${re})`;
    else
      return "";
  }

  private makePrettyDecoration(prettySubst: Substitution) : vscode.TextEditorDecorationType {
    if(!prettySubst.pretty)
      return decorations.makePrettyDecoration_noPretty(prettySubst);
    else if(this.hideTextMethod === "hack-fontSize")
      return decorations.makePrettyDecoration_fontSize_hack(prettySubst, this.insertionPosition);
    else if(this.hideTextMethod === "hack-letterSpacing")
      return decorations.makePrettyDecoration_letterSpacing_hack(prettySubst, this.insertionPosition);
    else
      return decorations.makePrettyDecoration_noHide(prettySubst, this.insertionPosition);
  }

  /** Returns the decoration that inserts `padding` non-breaking spaces at the end of the decorated range */
  private getAlignmentPadding(padding: number) : AlignmentPadding {
    let result = this.alignmentPaddings.get(padding);
    if(!result) {
      result = {
        decorationType: vscode.window.createTextEditorDecorationType({
          after: {contentText: '\u00a0'.repeat(padding)},
          rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
        }),
        ranges: new DisjointRangeSet(),
      };
      this.alignmentPaddings.set(padding, result);
    }
    return result;
  }

  /**
   * Computes where to insert spaces so that text after shortened symbols keeps its column: the width lost by the symbols
   * in front of a gap (a run of spaces) is inserted at the end of that gap, i.e. directly before the next text.
   * - `comments`: only the gap in front of a trailing comment; counts all symbols in front of it
   * - `columns`: every gap of two or more spaces (a single space separates tokens and is left alone); counts the symbols since the previous gap
   * Tabs are not supported: their width depends on the column.
   * @param symbols the substituted ranges on the line (character offsets) and the number of columns each one lost
   * @returns ranges from the first symbol in front of a gap to the end of the gap, and the number of columns to insert at their end
   */
  private getLineAlignment(line: string, lineIdx: number, tokens: tm.IToken[], symbols: {start: number, end: number, lost: number}[]) : {padding: number, range: vscode.Range}[] {
    if(this.preserveAlignment === 'off' || this.hideTextMethod === 'none' || symbols.length === 0)
      return [];

    const gaps : {start: number, end: number}[] = [];
    if(this.preserveAlignment === 'comments') {
      const comment = tokens.find(t => t.endIndex > t.startIndex && this.isCommentToken(t));
      if(comment) {
        let start = comment.startIndex;
        while(start > 0 && line[start-1] === ' ')
          --start;
        if(start > 0 && start < comment.startIndex)
          gaps.push({start: start, end: comment.startIndex});
      }
    } else {
      const gapRegExp = /(?<=\S) {2,}(?=\S)/g;
      for(let match = gapRegExp.exec(line); match; match = gapRegExp.exec(line))
        gaps.push({start: match.index, end: match.index + match[0].length});
    }

    const result : {padding: number, range: vscode.Range}[] = [];
    let segmentStart = 0;
    for(const gap of gaps) {
      const segment = symbols.filter(sym => sym.start >= (this.preserveAlignment === 'columns' ? segmentStart : 0) && sym.end <= gap.start);
      segmentStart = gap.end;
      const padding = segment.reduce((sum, sym) => sum + sym.lost, 0);
      if(padding > 0 && !line.substring(segment[0].start, gap.end).includes('\t'))
        result.push({padding: padding, range: new vscode.Range(lineIdx, segment[0].start, lineIdx, gap.end)});
    }
    return result;
  }

  private isCommentToken(token: tm.IToken) : boolean {
    return token.scopes.some(s => s === 'comment' || s.startsWith('comment.'));
  }

  private loadDecorations(prettySubstitutions: Substitution[]) {
    this.unloadDecorations();

    let dec : {uglyDecoration: vscode.TextEditorDecorationType, revealedUglyDecoration: vscode.TextEditorDecorationType, boxedSymbolDecoration: vscode.DecorationInstanceRenderOptions}
    if(this.hideTextMethod === "hack-fontSize")
      dec = decorations.makeDecorations_fontSize_hack(this.insertionPosition);
    else if(this.hideTextMethod === "hack-letterSpacing")
      dec = decorations.makeDecorations_letterSpacing_hack(this.insertionPosition);
    else
      dec = decorations.makeDecorations_none(this.insertionPosition);
    this.uglyDecoration = dec.uglyDecoration;
    this.revealedUglyDecoration = dec.revealedUglyDecoration;
    this.boxedSymbolDecoration = dec.boxedSymbolDecoration;

    this.prettyDecorations.scoped = [];
    this.prettyDecorations.unscoped = [];
    const uglyAllUnscopedStrings = [];
    for(const prettySubst of prettySubstitutions) {
      const pre = (prettySubst.scope && prettySubst.pre===undefined) ? "^" : this.regexpOptionalGroup(prettySubst.pre);
      const post = (prettySubst.scope && prettySubst.post===undefined) ? "$" : this.regexpOptionalGroup(prettySubst.post);
      const uglyStr = pre + "(" + prettySubst.ugly + ")" + post;
      try {
        const re = new RegExp(uglyStr, "g");
        if(re.test("")) {
          console.warn(`Substitution ignored because it matches the empty string: "${uglyStr}" --> "${prettySubst.pretty}"`);
          continue;
        }

        const decoration = this.makePrettyDecoration(prettySubst);

        if(prettySubst.scope) {
          this.prettyDecorations.scoped.push({
            ugly: re,
            pretty: prettySubst.pretty,
            ranges: new DisjointRangeSet(),
            decorationType: decoration,
            index: this.prettyDecorations.scoped.length,
            scope: prettySubst.scope,
          });
        } else {
          this.prettyDecorations.unscoped.push({
            ugly: re,
            pretty: prettySubst.pretty,
            ranges: new DisjointRangeSet(),
            decorationType: decoration,
            index: this.prettyDecorations.scoped.length,
          });
          uglyAllUnscopedStrings.push(`(?:${uglyStr})`);
        }

      } catch(e) {
        console.warn(`Could not add rule "${uglyStr}" --> "${prettySubst.pretty}"; invalid regular expression`)
      }
    }
    this.uglyUnscoped = new RegExp(uglyAllUnscopedStrings.join('|'), 'g');
  }

  // helper function to determine which ugly has been matched
  private getUglyFromMatch(match: RegExpExecArray, line: number) {
    const matches = match
      .map((value,idx) => ({index:idx,match:value}))
      .filter((value) => value.match !== undefined);
    if(matches.length <= 1)
      return undefined;
    const matchIdx = matches[matches.length-1].index;
    const matchStr = match[matchIdx];
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    const start = matchStart + match[0].indexOf(matchStr);
    const end = start + matchStr.length;
    const uglyRange = new vscode.Range(line,start,line,end);

    return {range: uglyRange, prettyIndex: matchIdx-1, lastIndex: end};
  }

  private refreshTokensOnLine(line: string, lineNumber: number) : {tokens: tm.IToken[], invalidated: boolean} {    
    if(!this.grammar)
      return {tokens: [], invalidated: false};
    try {
      const prevState = this.grammarState[lineNumber-1] || null;
      const lineTokens = this.grammar.tokenizeLine(line, prevState);
      const invalidated = !this.grammarState[lineNumber] || !lineTokens.ruleStack.equals(this.grammarState[lineNumber])
      this.grammarState[lineNumber] = lineTokens.ruleStack;
      return {tokens: lineTokens.tokens, invalidated: invalidated};
    } catch (error) {
      return {tokens: [], invalidated: false};
    }
  }

  /** Iterates over all the uglies that match within a scoped token
   * @returns an iterator; `next` accepts a new offset within the string to jump to
   */
  private *iterateScopedUglies(line: string, tokens: tm.IToken[]) : IterableIterator<MatchResult> {
    let jumpOffset : number|undefined = undefined;
    nextToken:
    for(let tokenIdx = 0; tokenIdx < tokens.length; ++tokenIdx) {
      const token = tokens[tokenIdx];
      if(token.startIndex < jumpOffset || token.endIndex===token.startIndex)
        continue nextToken; // advance to the next offset we're interested in
      const tokenStr = line.substring(token.startIndex,token.endIndex);
      let matchScopes = this.prettyDecorations.scoped
        .filter(s => tm.matchScope(s.scope, token.scopes));
      let matchIter = iterateMatchArray(tokenStr, matchScopes.map(ms => ms.ugly))
      let match = matchIter.next();
      for(; !match.done; match = matchIter.next(jumpOffset!==undefined ? jumpOffset - token.startIndex : undefined)) {
        const newOffset = yield {
          start: token.startIndex + match.value.start,
          end: token.startIndex + match.value.end,
          matchStart: token.startIndex,
          matchEnd: token.endIndex,
          id: matchScopes[match.value.id].index};
        if(typeof newOffset === 'number') {
          jumpOffset = newOffset;
          if(newOffset < token.startIndex) // start over and search for the correct token
            tokenIdx = -1;
        }
      }
    }
  }

  private *iterateUnscopedUglies(line: string) : IterableIterator<MatchResult> {
    yield *iterateMatches(line, this.uglyUnscoped);
  }



  private *iterateLineUglies(line: string, tokens: tm.IToken[]) : IterableIterator<MatchResult & {type: "scoped"|"unscoped"}> {
    type T = "scoped" | "unscoped";
    let offset = 0;
    const tokensOld = tokens;
    if(this.combineIdenticalScopes)
      tokens = tm.combineIdenticalTokenScopes(tokens);
    const scopedUgliesIter = this.iterateScopedUglies(line, tokens);
    const unscopedUgliesIter = this.iterateUnscopedUglies(line);
    let matchScoped = scopedUgliesIter.next();
    let matchUnscoped = unscopedUgliesIter.next();
    while(!matchScoped.done && !matchUnscoped.done) {
      const s = matchScoped.value;
      const u = matchUnscoped.value;
      if(s.end <= u.start) {// process scoped; sctrictly first
        yield Object.assign(s, {type: "scoped" as T});
        matchScoped = scopedUgliesIter.next();
      } else if(u.end <= s.start) {// process unscoped; strictly first
        yield Object.assign(u, {type: "unscoped" as T});
        matchUnscoped = unscopedUgliesIter.next();
      } else {// overlap: consume the scoped ugly and discard the unscoped ugly
        yield Object.assign(s, {type: "scoped" as T});
        matchScoped = scopedUgliesIter.next();
        matchUnscoped = unscopedUgliesIter.next(s.end /* discard current match and start looking after the scoped match */);
      }
    }
    if(!matchScoped.done)
      yield *mapIterator(scopedUgliesIter, (x) => Object.assign(x, {type: "scoped" as T}), matchScoped)
    else if(!matchUnscoped.done)
      yield *mapIterator(unscopedUgliesIter, (x) => Object.assign(x, {type: "unscoped" as T}), matchUnscoped)
  }

  /** Reparses the given range; assumes that the range has already been cleared by `clearPretties`
   * Updates:
   *   this.prettyDecorations.scoped[x].ranges -- adds new ranges for each pretty x encountered
   *   this.prettyDecorations.unscoped[x].ranges -- adds new ranges for each pretty x encountered
   *   this.uglyDecorationRanges -- all new uglies [to be hidden] are added 
   * @returns the range that was acutally reparsed
   */
  private reparsePretties(range: vscode.Range) : vscode.Range {  
    range = this.document.validateRange(range);
    // whole lines are reparsed, so clear them completely: the alignment of a line depends on all of its symbols
    range = range.with({end: this.document.getLineRange(range.end.line).end});
    const startCharacter = 0;

    const newUglyRanges = new DisjointRangeSet();
    const newStyledRanges = new DisjointRangeSet();
    const newScopedRanges : DisjointRangeSet[] = [];
    const newUnscopedRanges : DisjointRangeSet[] = [];
    const newAlignmentRanges = new Map<number, DisjointRangeSet>();
    const newConditionalRanges = new RangeSet();
    // initialize an empty range set for every id
    this.prettyDecorations.unscoped.forEach(() => newUnscopedRanges.push(new DisjointRangeSet()));
    this.prettyDecorations.scoped.forEach(() => newScopedRanges.push(new DisjointRangeSet()));

    let invalidatedTokenState = false;

    // Collect new pretties
    const lineCount = this.document.getLineCount();
    let lineIdx;
    for(lineIdx = range.start.line; lineIdx <= range.end.line || (invalidatedTokenState && lineIdx < lineCount); ++lineIdx) {
      const line = this.document.getLine(lineIdx);
      const {tokens: tokens, invalidated: invalidated} = this.refreshTokensOnLine(line, lineIdx);
      invalidatedTokenState = invalidated;

      const symbols : {start: number, end: number, lost: number}[] = [];
      for(let ugly of this.iterateLineUglies(line, tokens)) {
        const uglyRange = new vscode.Range(lineIdx, ugly.start, lineIdx, ugly.end);
        const subst = ugly.type === "scoped" ? this.prettyDecorations.scoped[ugly.id] : this.prettyDecorations.unscoped[ugly.id];
        newConditionalRanges.add(new vscode.Range(lineIdx, ugly.matchStart, lineIdx, ugly.matchEnd));
        if(subst.pretty) {
          newUglyRanges.insert(uglyRange);
          symbols.push({start: ugly.start, end: ugly.end, lost: (ugly.end - ugly.start) - [...subst.pretty].length});
        } else
          newStyledRanges.insert(uglyRange);
        if(ugly.type === "scoped") {
          newScopedRanges[ugly.id].insert(uglyRange);
        } else if(ugly.type === "unscoped") {
          newUnscopedRanges[ugly.id].insert(uglyRange);
        }
      }

      for(const alignment of this.getLineAlignment(line, lineIdx, tokens, symbols)) {
        if(!newAlignmentRanges.has(alignment.padding))
          newAlignmentRanges.set(alignment.padding, new DisjointRangeSet());
        newAlignmentRanges.get(alignment.padding).insert(alignment.range);
      }
    }
    if(lineIdx-1 > range.end.line) {
      // console.info('Aditional tokens reparsed: ' + (lineIdx-range.end.line) + ' lines');
      range = range.with({end: range.end.with({line: lineIdx, character: 0})});
    }

    // compute the total reparsed range
    // use this to clear any preexisting substitutions
    const newUglyTotalRange = newUglyRanges.getTotalRange();
    const newStyledTotalRange = newStyledRanges.getTotalRange();
    let hiddenOverlap = range.with({start:range.start.with({character: startCharacter})});
    let styledOverlap = range.with({start:range.start.with({character: startCharacter})});
    if(!newUglyTotalRange.isEmpty)
      hiddenOverlap = hiddenOverlap.union(newUglyRanges.getTotalRange());
    if(!newStyledTotalRange.isEmpty)
      styledOverlap =styledOverlap.union(newStyledRanges.getTotalRange());
    const overlap = hiddenOverlap.union(styledOverlap);

    this.conditionalRanges.removeOverlapping(overlap, {includeTouchingStart: false, includeTouchingEnd: false});
    this.uglyDecorationRanges.removeOverlapping(hiddenOverlap);
    // this.styledDecorationRanges.removeOverlapping(styledOverlap);
    for(const ranges of this.allRangeSets())
      ranges.removeOverlapping(overlap);

    // add the new pretties & ugly ducklings
    newConditionalRanges.getRanges().forEach(r => this.conditionalRanges.add(r));
    this.uglyDecorationRanges.insertRanges(newUglyRanges);
    this.prettyDecorations.unscoped.forEach((pretty,idx) => pretty.ranges.insertRanges(newUnscopedRanges[idx]));
    this.prettyDecorations.scoped.forEach((pretty,idx) => {
      pretty.ranges.insertRanges(newScopedRanges[idx])
    });
    newAlignmentRanges.forEach((ranges, padding) => this.getAlignmentPadding(padding).ranges.insertRanges(ranges));

    if(!newStyledRanges.isEmpty() || !newUglyRanges.isEmpty() || newAlignmentRanges.size > 0)
      this.changedUglies = true;
    return hiddenOverlap.union(styledOverlap);
  }

  private debugDecorations : {dec:vscode.TextEditorDecorationType, ranges: vscode.Range[]}[] = 
    [ {dec: vscode.window.createTextEditorDecorationType({textDecoration: 'line-through'}), ranges: []} // affected uglies
  	, {dec: vscode.window.createTextEditorDecorationType({backgroundColor: 'yellow',}), ranges: []} // reparsed text
    , {dec: vscode.window.createTextEditorDecorationType({outlineColor: 'black', outlineStyle: 'solid', outlineWidth: '1pt'}), ranges: []} // editRange
    ];

 /**
 * @returns true if the decorations were invalidated/updated
 */
  public applyChanges(changes: readonly {range: vscode.Range, text: string}[]) : boolean {
    // this.cachedLines = [];
    if(debugging)
      this.debugDecorations.forEach((val) => val.ranges = []);
    // const startTime = new Date().getTime();
    this.changedUglies = false; // assume no changes need to be made for now
    const sortedChanges =
      [...changes].sort((change1,change2) => change1.range.start.isAfter(change2.range.start) ? -1 : 1)
    const adjustedReparseRanges = new RangeSet();
    for(const change of sortedChanges) {
      try {
        const delta = textUtil.toRangeDelta(change.range, change.text);
        const editRange = textUtil.rangeDeltaNewRange(delta);

        adjustedReparseRanges.shiftDelta(delta);

        const reparseRanges = this.conditionalRanges.removeOverlapping(change.range,{includeTouchingStart:true,includeTouchingEnd:true});
        this.conditionalRanges.shiftDelta(delta);
        const reparseRange = reparseRanges.length > 0
          ? new vscode.Range(reparseRanges[0].start, reparseRanges[reparseRanges.length-1].end)
          : change.range;
        // note: take the union to make sure that each edit location is reparsed, even if there were no preeexisting uglies (i.e. allow searching for new uglies)
        adjustedReparseRanges.add(textUtil.rangeTranslate(reparseRange, delta).union(editRange));

        const removed  = this.uglyDecorationRanges.removeOverlapping(reparseRange,{includeTouchingStart:true,includeTouchingEnd:true});
        const affected = this.uglyDecorationRanges.shiftRangeDelta(delta);
        if(removed.length > 0)
          this.changedUglies = true;

        for(const ranges of this.allRangeSets()) {
          ranges.removeOverlapping(reparseRange,{includeTouchingStart:true,includeTouchingEnd:true});
          ranges.shiftRangeDelta(delta);
        }

        if(debugging) {
          this.debugDecorations[0].ranges.push(affected);
          this.debugDecorations[2].ranges.push(reparseRange);
        }
      } catch(e) {
        console.error(e);
      }
    }

    for(let range of adjustedReparseRanges.getRanges()) {
      const reparsed = this.reparsePretties(range);
      this.debugDecorations[1].ranges.push(reparsed);
    }
    

    // else if(debugging)
    //   this.debugDecorations.forEach((val) => this.getEditors().forEach((e) => e.setDecorations(val.dec,val.ranges))); 
    
    // this.refresh();
    // const endTime = new Date().getTime();
    // console.log(endTime - startTime + "ms")

    return this.changedUglies;
  }

  /** reparses the document and recreates the highlights for all editors */  
  public recomputeDecorations() {
    this.uglyDecorationRanges = new DisjointRangeSet();
    this.grammarState = [];
    for(const subst of this.allSubstitutions())
      subst.ranges = new DisjointRangeSet();
    for(const padding of this.alignmentPaddings.values())
      padding.ranges = new DisjointRangeSet();
    this.debugDecorations.forEach((val) => val.ranges = [])

    const docRange = new vscode.Range(0,0,this.document.getLineCount(),0);
    this.reparsePretties(docRange);
  }

  private findSymbolAt(pos: vscode.Position, options: {excludeStart?: boolean, includeEnd?: boolean} = {excludeStart: false, includeEnd: false}) {
    return this.uglyDecorationRanges.find(pos,options);
  }

  private findSymbolsIn(range: vscode.Range) {
    return this.uglyDecorationRanges.getOverlap(range);
  }

  public getPrettySubstitutionsRanges() : vscode.Range[] {
    return this.uglyDecorationRanges.getRanges();
  }

  /**
   * Returns what the contents of the document would appear to be after decorations (i.e. with substitutions applied to the text)
   */
  public getDecoratedText(range : vscode.Range) : string {
    range = this.document.validateRange(range);

    const text = this.document.getText(range);
    const substitutions : {start: number, end: number, subst: string}[] = []

    for(let subst of this.allSubstitutions()) {
      if(!subst.pretty)
        continue;
      const substRanges = subst.ranges.getOverlapRanges(range);
      for(let sr of substRanges) {
        const start = textUtil.relativeOffsetAtAbsolutePosition(text, range.start, sr.start);
        const end = textUtil.relativeOffsetAtAbsolutePosition(text, range.start, sr.end);
        substitutions.push({start: start, end: end, subst: subst.pretty})
      }
    }

    // reverse order: later substs first
    const sortedSubst = substitutions.sort((a,b) => a.start < b.start ? 1 : a.start === b.start ? 0 : -1);

    let result = text;
    for(let subst of sortedSubst) {
      result = result.slice(0,subst.start) + subst.subst + result.slice(subst.end);
    }

    return result
  }

  public revealSelections(selections: readonly vscode.Selection[]) : UpdateDecorationEntry {
    const revealUgly = (getRange: (sel:vscode.Selection) => vscode.Range) : UpdateDecorationEntry => {
      const cursorRevealedRanges = new DisjointRangeSet();
      for(const selection of selections) {
        const ugly = getRange(selection);
        if(ugly)
          cursorRevealedRanges.insert(ugly);
      }
      // reveal the uglies and hide the pretties
      return {decoration: this.revealedUglyDecoration, ranges: cursorRevealedRanges.getRanges()};
    }
    const revealUglies = (getRanges: (sel:vscode.Selection) => DisjointRangeSet) : UpdateDecorationEntry => {
      const cursorRevealedRanges = new DisjointRangeSet();
      for(const selection of selections) {
        const ugly = getRanges(selection);
        if(ugly)
          cursorRevealedRanges.insertRanges(ugly);
      }
      // reveal the uglies and hide the pretties
      return {decoration: this.revealedUglyDecoration, ranges: cursorRevealedRanges.getRanges()};
    }

    // add the new intersections
    switch(this.revealStrategy) {
      case 'cursor':
        return revealUgly((sel) => this.findSymbolAt(sel.active,{includeEnd: true}));
      case 'cursor-inside':
        return revealUgly((sel) => this.findSymbolAt(sel.active,{excludeStart: true}));
      case 'active-line':
        return revealUglies((sel) => this.findSymbolsIn(this.document.getLineRange(sel.active.line)));
      case 'selection':
        return revealUglies((sel) => this.findSymbolsIn(new vscode.Range(sel.start, sel.end)));
      default:
        return {decoration: this.revealedUglyDecoration, ranges: []};
    }
 }

  /**
   * Styles the pretty symbols like the highlights and selections that VS Code draws over their text.
   * VS Code draws those over the hidden text, where they are (nearly) invisible, so we draw them on the pretty text.
   * A symbol gets every highlight that overlaps it, stacked in the given order (the first on top), as VS Code
   * stacks them. Below them, it gets the selection's style if a selection contains it and its pretty text lies
   * at the selection's edge; VS Code's selection covers the pretty text of the symbols further inside.
   * Returns entries with disjoint ranges; empty ones are left out.
   */
  public renderHighlights(highlights: {ranges: vscode.Range[], style: decorations.HighlightStyle}[], selection?: {ranges: vscode.Range[], style: decorations.HighlightStyle}) : UpdateDecorationInstanceEntry[] {
    const selected = new DisjointRangeSet();
    for(const range of selection ? selection.ranges : []) {
      for(const symbol of this.findSymbolsIn(range).getRanges()) {
        const atEdge = this.insertionPosition === 'before' ? symbol.start.isEqual(range.start) : symbol.end.isEqual(range.end);
        if(atEdge && range.contains(symbol))
          selected.insert(symbol);
      }
    }

    const all = new DisjointRangeSet();
    selected.getRanges().forEach(symbol => all.insert(symbol));
    const highlighted = highlights.map(highlight => {
      const symbols = new DisjointRangeSet();
      for(const range of highlight.ranges)
        for(const symbol of this.findSymbolsIn(range).getRanges()) {
          symbols.insert(symbol); // fails harmlessly for a symbol that spans two ranges of the highlight
          all.insert(symbol);
        }
      return symbols;
    });

    // group the symbols by their layers; key: indices of the highlights, then 's' if selected
    const groups = new Map<string, {layers: decorations.HighlightStyle[], ranges: DisjointRangeSet}>();
    for(const symbol of all.getRanges()) {
      const indices = highlights.map((h, idx) => idx).filter(idx => highlighted[idx].isOverlapping(symbol));
      const isSelected = selected.isOverlapping(symbol);
      const key = indices.join(',') + (isSelected ? 's' : '');
      if(!groups.has(key)) {
        const layers = indices.map(idx => highlights[idx].style).concat(isSelected ? [selection.style] : []);
        groups.set(key, {layers: layers, ranges: new DisjointRangeSet()});
      }
      groups.get(key).ranges.insert(symbol);
    }

    return [...groups.values()].map(g => ({decoration: decorations.makeHighlightedSymbolDecoration(this.insertionPosition, g.layers), ranges: g.ranges}));
  }

  public renderPrettyCursor(selections: readonly vscode.Selection[]) : UpdateDecorationInstanceEntry|null {
    switch(this.prettyCursor) {
      case 'boxed': {
        const boxPretty = (getRange: (sel:vscode.Selection) => vscode.Range) : UpdateDecorationInstanceEntry|null => {
          try {
            const cursorBoxRanges = new DisjointRangeSet();
            for(const selection of selections) {
              const pretty = getRange(selection);
              if(pretty)
                cursorBoxRanges.insert(pretty);
            }
            // reveal the uglies and hide the pretties
            return {decoration: this.boxedSymbolDecoration, ranges: cursorBoxRanges};
          } catch(err) {
            console.error(err);
            console.error('\n');
            return null;
          }
        }
        return boxPretty((sel) => this.findSymbolAt(sel.active));
      }
      default:
        return null;
    }
  }

}