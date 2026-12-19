import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import {
  accuracyFromLosses,
  addIncrement,
  canMateWith,
  classifyMove,
  clockShouldRun,
  evalForYasmin,
  fmtClock,
  shouldResignYasmin,
  tickClock,
  validateSavedGame,
  winPct,
} from '../../src/logic';

describe('clock always runs (Mohamed decision 2026-12-19)', () => {
  it('runs in a live timed game regardless of learning mode or tab', () => {
    // clockShouldRun deliberately takes no coach/tab/review flags.
    expect(clockShouldRun({ started: true, over: false, base: 600 })).toBe(true);
    expect(clockShouldRun({ started: true, over: false, base: 60 })).toBe(true);
  });
  it('stands still only before start, after the end, or with no time control', () => {
    expect(clockShouldRun({ started: false, over: false, base: 600 })).toBe(false);
    expect(clockShouldRun({ started: true, over: true, base: 600 })).toBe(false);
    expect(clockShouldRun({ started: true, over: false, base: 0 })).toBe(false);
  });
  it('tick deducts from the side to move and flags at zero', () => {
    const c = { w: 10, b: 10 };
    expect(tickClock(c, 'w', 2.5)).toBeNull();
    expect(c.w).toBeCloseTo(7.5);
    expect(c.b).toBe(10);
    expect(tickClock(c, 'w', 99)).toBe('w');
    expect(c.w).toBe(0);
  });
  it('increment is added after the move, never in no-clock games', () => {
    const c = { w: 100, b: 100 };
    addIncrement(c, 'w', 600, 5);
    expect(c.w).toBe(105);
    addIncrement(c, 'b', 0, 5);
    expect(c.b).toBe(100);
  });
  it('formats clocks with tenths under 20 seconds', () => {
    expect(fmtClock(600, 600)).toBe('10:00');
    expect(fmtClock(61, 600)).toBe('1:01');
    expect(fmtClock(19.94, 600)).toBe('0:19.9');
    expect(fmtClock(9.5, 600)).toBe('0:09.5');
    expect(fmtClock(0, 0)).toBe('∞');
  });
});

describe('flag-fall mating material', () => {
  it('pawn/rook/queen can always mate', () => {
    expect(canMateWith(['k', 'p'], ['k'])).toBe(true);
    expect(canMateWith(['k', 'r'], ['k'])).toBe(true);
    expect(canMateWith(['k', 'q'], ['k'])).toBe(true);
  });
  it('lone minor cannot mate a bare king, but can if defender can block', () => {
    expect(canMateWith(['k', 'b'], ['k'])).toBe(false);
    expect(canMateWith(['k', 'n'], ['k'])).toBe(false);
    expect(canMateWith(['k', 'n'], ['k', 'p'])).toBe(true);
  });
  it('two minors and bare king', () => {
    expect(canMateWith(['k', 'b', 'n'], ['k'])).toBe(true);
    expect(canMateWith(['k'], ['k', 'q'])).toBe(false);
  });
});

describe('delayed resignation', () => {
  it('resigns only at clear forced mate in 2 against Yasmin', () => {
    expect(shouldResignYasmin(-2, -900)).toBe(true);
    expect(shouldResignYasmin(-1, -900)).toBe(false); // he mates himself
    expect(shouldResignYasmin(-3, -900)).toBe(false); // keep defending
    expect(shouldResignYasmin(null, -5000)).toBe(false); // merely lost: play on
  });
  it('never resigns while materially ahead (the grave bug)', () => {
    expect(shouldResignYasmin(-2, 300)).toBe(false);
    expect(shouldResignYasmin(-2, 1400)).toBe(false);
  });
  it('eval sign converts from side-to-move to Yasmin perspective', () => {
    const line = { move: 'e2e4', cp: 500, mate: 3, pv: [], depth: 10 };
    expect(evalForYasmin(line, 'b', 'b')).toEqual({ cp: 500, mate: 3 });
    expect(evalForYasmin(line, 'w', 'b')).toEqual({ cp: -500, mate: -3 });
  });
});

describe('classification and accuracy', () => {
  const base = { isBest: false, book: false, brilliant: false, great: false, miss: false };
  it('thresholds on win% loss', () => {
    expect(classifyMove({ ...base, winLoss: 0 })).toBe('Best');
    expect(classifyMove({ ...base, winLoss: 0.1 })).toBe('Best');
    expect(classifyMove({ ...base, winLoss: 2 })).toBe('Excellent');
    expect(classifyMove({ ...base, winLoss: 5 })).toBe('Good');
    expect(classifyMove({ ...base, winLoss: 10 })).toBe('Inaccuracy');
    expect(classifyMove({ ...base, winLoss: 20 })).toBe('Mistake');
    expect(classifyMove({ ...base, winLoss: 20.1 })).toBe('Blunder');
  });
  it('book/brilliant/great/miss take precedence in order', () => {
    expect(classifyMove({ ...base, winLoss: 50, book: true })).toBe('Book');
    expect(classifyMove({ ...base, winLoss: 0, isBest: true, brilliant: true })).toBe('Brilliant');
    expect(classifyMove({ ...base, winLoss: 0, isBest: true, great: true })).toBe('Great');
    expect(classifyMove({ ...base, winLoss: 30, miss: true })).toBe('Miss');
  });
  it('winPct is symmetric and bounded', () => {
    expect(winPct(0)).toBeCloseTo(50);
    expect(winPct(300) + winPct(-300)).toBeCloseTo(100);
    expect(winPct(100000)).toBeLessThanOrEqual(100);
    expect(winPct(-100000)).toBeGreaterThanOrEqual(0);
  });
  it('accuracy: perfect game high, blunders low, empty is -1', () => {
    expect(accuracyFromLosses([])).toBe(-1);
    expect(accuracyFromLosses([0, 0, 0])).toBeGreaterThan(99);
    expect(accuracyFromLosses([40, 40])).toBeLessThan(30);
  });
});

describe('saved-game validation', () => {
  it('accepts v1 and v2 saves with pgn or fen', () => {
    expect(validateSavedGame({ pgn: '1. e4 e5' })).not.toBeNull();
    expect(validateSavedGame({ v: 2, fen: 'x', clocks: { w: 10, b: 9 } })).not.toBeNull();
  });
  it('rejects corrupt, empty, and future-version saves', () => {
    expect(validateSavedGame(null)).toBeNull();
    expect(validateSavedGame('nope')).toBeNull();
    expect(validateSavedGame({})).toBeNull();
    expect(validateSavedGame({ v: 99, pgn: '1. e4' })).toBeNull();
    expect(validateSavedGame({ pgn: '1. e4', clocks: { w: 'x' } })).toBeNull();
    expect(validateSavedGame({ pgn: '1. e4', clocks: { w: NaN } })).toBeNull();
  });
});

describe('chess.js rules the app relies on', () => {
  it('scholar mate is checkmate; stalemate and repetition detected', () => {
    const g = new Chess();
    for (const m of ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']) g.move(m);
    expect(g.isCheckmate()).toBe(true);
    const s = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
    expect(s.isStalemate()).toBe(true);
    const r = new Chess();
    for (const m of ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8']) r.move(m);
    expect(r.isThreefoldRepetition()).toBe(true);
  });
  it('en passant and promotion are legal', () => {
    const g = new Chess();
    for (const m of ['e4', 'a6', 'e5', 'd5']) g.move(m);
    expect(g.move('exd6').captured).toBe('p');
    const p = new Chess('8/P7/8/8/8/8/k6K/8 w - - 0 1');
    expect(p.move({ from: 'a7', to: 'a8', promotion: 'n' }).promotion).toBe('n');
  });
});
