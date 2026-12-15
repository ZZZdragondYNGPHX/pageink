import type { Element, Rect } from './model';
import type { PreferenceStore } from './preferences';
import type { PracticeStats } from './review-fsrs';
import type {
  PracticeAttempt, PracticeCardState, PracticeItem, PracticeMaskMode,
  PracticeSourceKind, ReviewEvent, ReviewRating,
} from './review-model';

export type PracticeQueueMode = 'due' | 'blind' | 'concept' | 'document';

export interface PracticeLaunchFilter {
  mode: PracticeQueueMode;
  conceptPath?: string;
  documentId?: string;
  documentTitle?: string;
}

export interface PracticeDialogDraft {
  title: string;
  maskMode: PracticeMaskMode;
  /** Offset in page units from the top of `rect` when `maskMode === 'cutoff'`. */
  cutoffY?: number;
  concepts: string[];
  prompt: string;
  rect: Rect;
  kind: PracticeSourceKind;
  reviewId?: string;
  /** Whether the target region currently contains at least one live study tape. */
  hasTapes?: boolean;
}

export interface PracticeDialogResult {
  title: string;
  maskMode: PracticeMaskMode;
  cutoffY?: number;
  concepts: string[];
  prompt: string;
}

export interface PracticeDialogProps {
  open: boolean;
  draft: PracticeDialogDraft;
  /** Renders an unmasked preview of the target region so the user can drag the cutoff line directly on the problem. */
  renderPreview(signal: AbortSignal): Promise<HTMLCanvasElement>;
  /** Lists normalized vault Markdown paths for concept tagging. */
  listConcepts(): string[];
  /** Loads archived handwritten attempts when editing an existing practice item. */
  loadAttempts?(reviewId: string): Promise<PracticeAttempt[]>;
  /** Optionally opens or inserts a backlink in the selected Markdown concept note. */
  onOpenConcept?(path: string): Promise<void>;
  onSave(result: PracticeDialogResult): Promise<void>;
  onRemove?(): Promise<void>;
  onClose(): void;
}

export interface PracticeSessionSnapshot {
  items: PracticeItem[];
  queue: PracticeItem[];
  states: Map<string, PracticeCardState>;
  stats: {
    global: PracticeStats;
    byConcept: Map<string, PracticeStats>;
    byDocument: Map<string, PracticeStats>;
  };
  issues: string[];
}

export interface PracticeArenaHost {
  prefs: PreferenceStore;
  theme(): 'light' | 'dark';
  onThemeChange(listener: () => void): () => void;
  /** Scans active vault practice items, computes FSRS states & stats, and builds the practice queue. */
  loadSession(filter: PracticeLaunchFilter, signal: AbortSignal): Promise<PracticeSessionSnapshot>;
  /** Subscribes to review store or vault updates. */
  subscribe(listener: () => void): () => void;
  /** Renders the target item with view-layer masking and optional attempt overlay (never writes to .inknote). */
  renderCard(item: PracticeItem, options: {
    revealed: boolean;
    scale: number;
    nightPaper?: boolean;
    overlayElements?: readonly Element[];
    overlayBounds?: { width: number; height: number };
    overlayOpacity?: number;
  }, signal: AbortSignal): Promise<HTMLCanvasElement>;
  /** Lists archived handwritten attempts for a review item (newest first). */
  listAttempts(reviewId: string): Promise<PracticeAttempt[]>;
  /** Persists a rating and optional handwritten attempt into the independent review store. */
  recordRating(input: {
    item: PracticeItem;
    attemptId: string;
    rating: ReviewRating;
    saveAttempt: boolean;
    attempt?: { width: number; height: number; elements: readonly Element[] };
    note?: string;
  }): Promise<{ event: ReviewEvent; nextState: PracticeCardState }>;
  /** Appends an undo event for a previous rating and returns the recomputed FSRS card state. */
  undoRating(eventId: string, reviewId: string): Promise<PracticeCardState>;
  /** Jumps directly to the source .inknote at the exact page and region/tape area. */
  openSource(item: PracticeItem): Promise<void>;
  /** Opens a linked Obsidian Markdown concept note. */
  openConcept(path: string): Promise<void>;
  /** Navigates back to PageInk library. */
  openLibrary(): Promise<void>;
}

export interface PracticeArenaProps {
  host: PracticeArenaHost;
  initialFilter: PracticeLaunchFilter;
  onFilterChange?: (filter: PracticeLaunchFilter) => void;
}
