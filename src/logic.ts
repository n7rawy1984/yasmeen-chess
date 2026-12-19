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

// ---------- Playing-strength calibration ----------
// Measured 2026-12-19 (self-play vs a 120ms best-move reference, avg cp loss
// from Yasmin's own MultiPV lines): the old 800 profile (35cp window) lost
// only 6.1cp/move (median 0, p90 25) — near-engine, far above a human 800 and useless as a
// sparring partner Mohamed can learn finishing against. Profiles below widen
// the candidate window and pick by softmax temperature, so mistakes are
// human-sized (pawns, plans) while main.ts guards forbid hanging a minor
// piece or more, allowing mate, or refusing a clearly winning capture.
export type LevelProfile = { window: number; temp: number; multipv: number };
export const LEVEL_PROFILES: Record<number, LevelProfile> = {
  400: { window: 450, temp: 170, multipv: 12 },
  600: { window: 340, temp: 125, multipv: 12 },
  800: { window: 260, temp: 90, multipv: 12 },
  1000: { window: 170, temp: 60, multipv: 10 },
  1200: { window: 100, temp: 35, multipv: 8 },
  1400: { window: 55, temp: 20, multipv: 8 },
};
export const levelProfile = (level: number): LevelProfile =>
  LEVEL_PROFILES[level] ?? LEVEL_PROFILES[800];

/**
 * Softmax pick among engine lines within the level window. `hangsCp[i]` is
 * the net material (cp) the opponent wins by force after line i (simple
 * capture/recapture accounting from main.ts); non-best lines hanging a
 * minor piece or more (>=300) are excluded so variety never reads as
 * throwing a piece away. Mate-against lines are excluded when any
 * alternative exists. Returns the chosen line index.
 */
export function pickLineIndex(
  lines: EngineLine[],
  level: number,
  hangsCp: number[],
  rand: () => number = Math.random,
): number {
  if (!lines.length) return -1;
  const { window, temp } = levelProfile(level);
  const best = lines[0].cp;
  let idx = lines
    .map((l, i) => i)
    .filter((i) => best - lines[i].cp <= window && !(lines[i].mate !== null && lines[i].mate! < 0));
  idx = idx.filter((i) => i === 0 || (hangsCp[i] ?? 0) < 300);
  if (!idx.length) idx = [0];
  const weights = idx.map((i) => Math.exp(-Math.max(0, best - lines[i].cp) / temp));
  let r = rand() * weights.reduce((a, b) => a + b, 0);
  for (let k = 0; k < idx.length; k++) {
    r -= weights[k];
    if (r <= 0) return idx[k];
  }
  return idx[0];
}

// ---------- Opening book ----------
// Small, sound, weighted repertoire so Yasmin's openings teach real
// structures (Italian/Ruy Lopez, Sicilian, French, Caro-Kann, London,
// Queen's Gambit, Nimzo/King's Indian, English, Réti) with human variety
// instead of the same engine line every game. SAN sequences; a line is
// followed only while the game history matches its prefix exactly, then
// play hands over to the engine. Weights favour main lines.
export const OPENING_BOOK: { moves: string[]; weight: number }[] = [
  { moves: ['e4','e5','Nf3','Nc6','Bb5','a6','Ba4','Nf6','O-O','Be7','Re1','b5','Bb3','d6','c3','O-O'], weight: 5 },
  { moves: ['e4','e5','Nf3','Nc6','Bb5','Nf6','O-O','Nxe4','d4','Nd6','Bxc6','dxc6','dxe5','Nf5'], weight: 3 },
  { moves: ['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6','d3','a6','O-O','Ba7'], weight: 5 },
  { moves: ['e4','e5','Nf3','Nc6','Bc4','Nf6','d3','Bc5','c3','O-O','O-O','d6'], weight: 4 },
  { moves: ['e4','e5','Nf3','Nf6','Nxe5','d6','Nf3','Nxe4','d4','d5'], weight: 3 },
  { moves: ['e4','e5','Nc3','Nf6','f4','d5','fxe5','Nxe4'], weight: 1 },
  { moves: ['e4','c5','Nf3','d6','d4','cxd4','Nxd4','Nf6','Nc3','a6','Be3','e5','Nb3','Be7'], weight: 4 },
  { moves: ['e4','c5','Nf3','Nc6','d4','cxd4','Nxd4','Nf6','Nc3','e5','Ndb5','d6'], weight: 3 },
  { moves: ['e4','c5','Nf3','e6','d4','cxd4','Nxd4','a6','Nc3','Qc7'], weight: 3 },
  { moves: ['e4','c5','c3','Nf6','e5','Nd5','d4','cxd4','Nf3','Nc6'], weight: 2 },
  { moves: ['e4','e6','d4','d5','Nc3','Nf6','e5','Nfd7','f4','c5','Nf3','Nc6'], weight: 4 },
  { moves: ['e4','e6','d4','d5','Nd2','Nf6','e5','Nfd7','Bd3','c5','c3','Nc6'], weight: 3 },
  { moves: ['e4','c6','d4','d5','Nc3','dxe4','Nxe4','Bf5','Ng3','Bg6','h4','h6','Nf3','Nd7'], weight: 4 },
  { moves: ['e4','c6','d4','d5','e5','Bf5','Nf3','e6','Be2','Nd7','O-O','Ne7'], weight: 3 },
  { moves: ['e4','d6','d4','Nf6','Nc3','g6','Be3','Bg7','Qd2','c6','Nf3','b5'], weight: 2 },
  { moves: ['e4','d5','exd5','Qxd5','Nc3','Qa5','d4','Nf6','Nf3','c6'], weight: 2 },
  { moves: ['d4','d5','c4','e6','Nc3','Nf6','Bg5','Be7','e3','O-O','Nf3','h6','Bh4','b6'], weight: 4 },
  { moves: ['d4','d5','c4','c6','Nf3','Nf6','Nc3','dxc4','a4','Bf5'], weight: 3 },
  { moves: ['d4','d5','Bf4','Nf6','e3','e6','Nf3','c5','c3','Nc6','Nbd2','Bd6'], weight: 4 },
  { moves: ['d4','Nf6','c4','e6','Nc3','Bb4','e3','O-O','Bd3','d5','Nf3','c5','O-O','dxc4'], weight: 4 },
  { moves: ['d4','Nf6','c4','g6','Nc3','Bg7','e4','d6','Nf3','O-O','Be2','e5','O-O','Nc6'], weight: 3 },
  { moves: ['d4','Nf6','Bf4','g6','e3','Bg7','Nf3','O-O','Be2','d6','O-O','Nbd7'], weight: 3 },
  { moves: ['d4','f5','g3','Nf6','Bg2','e6','c4','d5','Nf3','c6'], weight: 1 },
  { moves: ['c4','e5','Nc3','Nf6','g3','d5','cxd5','Nxd5','Bg2','Nb6'], weight: 3 },
  { moves: ['c4','c5','Nc3','Nc6','g3','g6','Bg2','Bg7','Nf3','Nf6','O-O','O-O'], weight: 3 },
  { moves: ['Nf3','d5','g3','Nf6','Bg2','e6','O-O','Be7','c4','O-O'], weight: 3 },
  { moves: ['Nf3','Nf6','c4','e6','Nc3','d5','d4','Be7'], weight: 2 },
];

/**
 * Next book move (SAN) for the side to move given the SAN history, chosen
 * by weight among matching lines; null when out of book. Book depth is
 * capped so the engine takes over in the middlegame.
 */
export function bookMove(
  historySans: string[],
  rand: () => number = Math.random,
): string | null {
  const hist = historySans.map((s) => s.replace(/[+#]/g, ''));
  if (hist.length >= 16) return null;
  const options = new Map<string, number>();
  for (const line of OPENING_BOOK) {
    if (line.moves.length <= hist.length) continue;
    if (hist.every((s, i) => line.moves[i] === s)) {
      const next = line.moves[hist.length];
      options.set(next, (options.get(next) ?? 0) + line.weight);
    }
  }
  if (!options.size) return null;
  const entries = [...options.entries()];
  let r = rand() * entries.reduce((a, [, w]) => a + w, 0);
  for (const [move, w] of entries) {
    r -= w;
    if (r <= 0) return move;
  }
  return entries[0][0];
}
