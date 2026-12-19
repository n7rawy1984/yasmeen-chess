// Pure chess/clock logic, extracted so it can be unit-tested without a DOM.
// main.ts is the only consumer; keep this file free of browser globals.

export type Cls =
  | 'Brilliant'
  | 'Great'
  | 'Best'
  | 'Excellent'
  | 'Good'
  | 'Book'
  | 'Inaccuracy'
  | 'Mistake'
  | 'Blunder'
  | 'Miss';

export type EngineLine = {
  move: string;
  cp: number;
  mate: number | null;
  pv: string[];
  depth: number;
};

/** Lichess-style win probability (percent) from centipawns, mover-relative. */
export const winPct = (cp: number): number =>
  50 + 50 * (2 / (1 + Math.exp(-0.00368208 * Math.max(-1500, Math.min(1500, cp)))) - 1);

/** Lichess per-move accuracy from win% losses; -1 when there is nothing to judge. */
export function accuracyFromLosses(losses: number[]): number {
  if (!losses.length) return -1;
  const per = losses.map((l) =>
    Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * l) - 3.1669)),
  );
  return Math.round((per.reduce((a, b) => a + b, 0) / per.length) * 10) / 10;
}

export type ClassifyInput = {
  winLoss: number;
  isBest: boolean;
  book: boolean;
  brilliant: boolean;
  great: boolean;
  miss: boolean;
};

/** Chess.com-style thresholds on win% loss (see README for the audit notes). */
export function classifyMove(i: ClassifyInput): Cls {
  if (i.book) return 'Book';
  if (i.brilliant) return 'Brilliant';
  if (i.great) return 'Great';
  if (i.isBest || i.winLoss <= 0.1) return 'Best';
  if (i.winLoss <= 2) return 'Excellent';
  if (i.winLoss <= 5) return 'Good';
  if (i.miss) return 'Miss';
  if (i.winLoss <= 10) return 'Inaccuracy';
  if (i.winLoss <= 20) return 'Mistake';
  return 'Blunder';
}

/**
 * Mohamed's resignation rule: Yasmin never resigns merely for being lost.
 * She defends with her best until forced mate against her is clear within
 * 2 moves (mateY === -2 from her perspective); mate in 1 is played out so
 * he delivers it himself. Never resign while materially ahead.
 */
export function shouldResignYasmin(mateY: number | null, materialY: number): boolean {
  if (materialY >= 300) return false;
  return mateY === -2;
}

/** Stockfish scores are side-to-move relative; convert once to Yasmin's view. */
export function evalForYasmin(
  line: EngineLine,
  sideToMove: string,
  yasminColor: string,
): { cp: number; mate: number | null } {
  const sign = sideToMove === yasminColor ? 1 : -1;
  return { cp: line.cp * sign, mate: line.mate === null ? null : line.mate * sign };
}

// ---------- Clock ----------

export type Clocks = { w: number; b: number };

/**
 * Mohamed's explicit decision (2026-12-19): the clock ALWAYS runs during a
 * live timed game — in learning mode, in every tab, while the engine thinks.
 * It only stands still before «ابدأ اللعب», after the game ends, or with no
 * time control. (Closing the page is separate: saved clocks resume as-is.)
 */
export function clockShouldRun(s: { started: boolean; over: boolean; base: number }): boolean {
  return s.started && !s.over && s.base > 0;
}

/** Advance the side-to-move clock; returns the flagged color, if any. */
export function tickClock(clocks: Clocks, turn: 'w' | 'b', dtSeconds: number): 'w' | 'b' | null {
  clocks[turn] -= dtSeconds;
  if (clocks[turn] <= 0) {
    clocks[turn] = 0;
    return turn;
  }
  return null;
}

/** Fischer increment is added only after a move is completed. */
export function addIncrement(clocks: Clocks, color: 'w' | 'b', base: number, inc: number): void {
  if (base > 0 && inc > 0) clocks[color] += inc;
}

export function fmtClock(s: number, base: number): string {
  if (base === 0) return '∞';
  s = Math.max(0, s);
  if (s < 20) {
    const m = Math.floor(s / 60);
    const sec = s - m * 60;
    return `${m}:${sec < 10 ? '0' : ''}${sec.toFixed(1)}`;
  }
  s = Math.ceil(s);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Could the side owning `mine` piece types deliver checkmate by any legal
 * sequence against `theirs`? (Flag-fall rule: no mating material = draw.)
 */
export function canMateWith(mine: string[], theirs: string[]): boolean {
  if (mine.some((t) => t === 'p' || t === 'r' || t === 'q')) return true;
  const minors = mine.filter((t) => t === 'b' || t === 'n');
  if (minors.length >= 2) return true;
  if (minors.length === 1) return theirs.some((t) => t !== 'k');
  return false;
}

// ---------- Saved-game validation ----------

export const SAVE_VERSION = 2;

export type SavedGame = {
  v?: number;
  pgn?: string;
  fen?: string;
  playerColor?: string;
  colorChoice?: string;
  level?: number;
  tcId?: string;
  clocks?: Partial<Clocks>;
  coach?: boolean;
  over?: boolean;
  resultText?: string;
  resultInfo?: { title: string; sub: string } | null;
  winnerColor?: string | null;
  orientation?: string;
  savedAt?: string;
};

/**
 * Validate a parsed localStorage save. Corrupt or future-version saves are
 * rejected (null) instead of crashing resume; v1 saves (no `v`) still load.
 */
export function validateSavedGame(raw: unknown): SavedGame | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.v === 'number' && s.v > SAVE_VERSION) return null;
  const hasPgn = typeof s.pgn === 'string';
  const hasFen = typeof s.fen === 'string';
  if (!hasPgn && !hasFen) return null;
  if (s.clocks !== undefined) {
    if (!s.clocks || typeof s.clocks !== 'object') return null;
    const c = s.clocks as Record<string, unknown>;
    for (const k of ['w', 'b']) {
      if (c[k] !== undefined && (typeof c[k] !== 'number' || !Number.isFinite(c[k] as number)))
        return null;
    }
  }
  return s as SavedGame;
}
