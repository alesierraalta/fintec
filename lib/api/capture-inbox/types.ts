import type { CapturedTransaction } from '@/lib/ai/voice-capture/normalize';
import type { CreatePendingItemDTO } from '@/types/pending-item';
import type {
  CaptureInboxItem,
  CaptureKind,
  CaptureSource,
  CaptureStatus,
  CreateCaptureInput,
  UpdateCaptureInput,
  UploadCaptureObjectInput,
} from '@/repositories/supabase/capture-inbox-repository';

export type {
  CaptureInboxItem,
  CaptureKind,
  CaptureSource,
  CaptureStatus,
  CreateCaptureInput,
  UpdateCaptureInput,
  UploadCaptureObjectInput,
};

/** What `capture_inbox.extraction` stores (jsonb). */
export interface CaptureExtractionRecord {
  /** The reviewable proposal: never written to the ledger here. */
  movements: CapturedTransaction[];
  /** One pending item per movement, in the same order. */
  pendingItemIds: string[];
  extractedAt: string;
  /** Present when the pipeline failed; the capture is then `failed`. */
  error?: string;
  /** Text captures keep their source text for audit. */
  text?: string;
  note?: string;
}

/** The shape returned by the API and consumed by the confirmation surface. */
export interface CaptureView {
  id: string;
  userId: string;
  source: CaptureSource;
  kind: CaptureKind;
  status: CaptureStatus;
  mimeType: string | null;
  storagePath: string | null;
  /** First unsettled pending item, kept for the single-movement case. */
  pendingItemId: string | null;
  /** Every pending item still waiting for confirmation. */
  pendingItemIds: string[];
  proposal: CapturedTransaction[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CaptureMedia {
  data: Uint8Array;
  mimeType: string;
}

export interface ParsedCapture {
  source: CaptureSource;
  kind: CaptureKind;
  media?: CaptureMedia;
  text?: string;
  note?: string;
}

export interface CaptureAccount {
  id: string;
  name: string;
  currencyCode: string;
}

export interface CaptureCategory {
  id: string;
  name: string;
  kind: 'INCOME' | 'EXPENSE';
}

/** The repository surface `receiveCapture` and the confirmation UI need. */
export interface CaptureInboxStore {
  create(input: CreateCaptureInput): Promise<CaptureInboxItem>;
  findByUser(userId: string): Promise<CaptureInboxItem[]>;
  findByIdForUser(id: string, userId: string): Promise<CaptureInboxItem | null>;
  update(
    id: string,
    userId: string,
    patch: UpdateCaptureInput
  ): Promise<CaptureInboxItem>;
  upload(input: UploadCaptureObjectInput): Promise<void>;
}

/** The app-side reads/writes used while building the proposal. */
export interface CaptureAppData {
  accounts: {
    findByUserId(userId: string): Promise<CaptureAccount[]>;
  };
  categories: {
    findActive(): Promise<CaptureCategory[]>;
  };
  pendingItems: {
    create(userId: string, data: CreatePendingItemDTO): Promise<{ id: string }>;
  };
}

export interface ExtractCaptureInput {
  kind: CaptureKind;
  media?: CaptureMedia;
  text?: string;
  note?: string;
  accounts: CaptureAccount[];
  categories: CaptureCategory[];
  today: string;
}

export type ExtractCaptureFn = (
  input: ExtractCaptureInput
) => Promise<CapturedTransaction[]>;
