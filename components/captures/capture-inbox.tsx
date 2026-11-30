'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  FileText,
  Image as ImageIcon,
  Inbox,
  Mic,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { useRepository } from '@/providers';
import { runFinancialMutation } from '@/lib/finance/financial-data-sync';
import { useActiveUsdVesRate } from '@/lib/rates';
import { formatCurrency, toMinorUnits } from '@/lib/money';
import { logger } from '@/lib/utils/logger';
import { confirmCapture } from '@/lib/api/capture-inbox/confirm';
import { toCaptureView } from '@/lib/api/capture-inbox/view';
import type {
  CaptureView,
  CaptureInboxStore,
} from '@/lib/api/capture-inbox/types';
import { SupabaseCaptureInboxRepository } from '@/repositories/supabase/capture-inbox-repository';
import { supabase } from '@/repositories/supabase/client';
import { TransactionType } from '@/types';
import type { CreateTransactionDTO } from '@/types/domain';

/**
 * The confirmation surface: everything captured outside the app lands here,
 * with its proposed movements, and the user confirms each one.
 *
 * Confirmation goes through `confirmCapture` → `repository.pendingItems.settle`
 * → `settle_pending_expense`, so this screen never inserts a transaction
 * directly and the database still requires the user's `auth.uid()`.
 */

export interface CaptureInboxProps {
  /** Defaults to the signed-in user. */
  userId?: string;
  /** Injected in tests; production uses the browser client + RLS. */
  captureInbox?: CaptureInboxStore;
  className?: string;
}

interface AccountOption {
  id: string;
  name: string;
  currencyCode: string;
}

type Movement = CaptureView['proposal'][number];

const SOURCE_LABELS: Record<CaptureView['source'], string> = {
  terminal: 'Terminal',
  gmail: 'Gmail',
  share: 'Compartido',
};

const KIND_ICONS: Record<CaptureView['kind'], React.ReactNode> = {
  image: <ImageIcon className="h-4 w-4" aria-hidden="true" />,
  audio: <Mic className="h-4 w-4" aria-hidden="true" />,
  text: <FileText className="h-4 w-4" aria-hidden="true" />,
};

function statusLabel(capture: CaptureView): string {
  switch (capture.status) {
    case 'received':
      return 'Recibida';
    case 'extracted':
      return 'Por confirmar';
    case 'failed':
      return 'No se pudo leer';
    case 'confirmed':
      return 'Confirmada';
  }
}

function movementAmount(movement: Movement): string {
  if (!movement.currency) return '—';
  try {
    return formatCurrency(
      toMinorUnits(movement.amount, movement.currency),
      movement.currency,
      { locale: 'es-ES' }
    );
  } catch {
    return `${movement.amount} ${movement.currency}`;
  }
}

function defaultAccountId(
  movement: Movement,
  accounts: AccountOption[]
): string {
  if (movement.accountId) return movement.accountId;
  return (
    accounts.find((account) => account.currencyCode === movement.currency)
      ?.id ?? ''
  );
}

interface MovementRowProps {
  movement: Movement;
  pendingItemId: string;
  accounts: AccountOption[];
  accountId: string;
  busy: boolean;
  onSelectAccount: (pendingItemId: string, accountId: string) => void;
  onConfirm: () => void;
}

function MovementRow({
  movement,
  pendingItemId,
  accounts,
  accountId,
  busy,
  onSelectAccount,
  onConfirm,
}: MovementRowProps) {
  return (
    <li className="rounded-xl border border-border/30 bg-background/60 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-ios-body font-medium text-foreground">
          {movement.description}
        </span>
        <span className="text-ios-body text-foreground">
          {movementAmount(movement)}
        </span>
      </div>
      <p className="mt-1 text-ios-caption text-muted-foreground">
        {movement.date}
        {movement.merchant ? ` · ${movement.merchant}` : ''}
        {movement.type === 'INCOME' ? ' · Ingreso' : ''}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select
          value={accountId}
          onChange={(event) =>
            onSelectAccount(pendingItemId, event.target.value)
          }
          disabled={busy}
          aria-label={`Cuenta para ${movement.description}`}
          className="min-w-0 flex-1 rounded-xl border border-border/40 bg-background/40 px-3 py-2 text-ios-footnote text-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/40"
        >
          <option value="">Elige cuenta</option>
          {accounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name} ({account.currencyCode})
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy || !accountId}
          aria-label={`Confirmar ${movement.description}`}
          className="rounded-xl bg-gradient-to-r from-primary to-blue-600 px-4 py-2 text-ios-footnote font-medium text-white shadow transition-all hover:from-blue-600 hover:to-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? 'Confirmando…' : 'Confirmar'}
        </button>
      </div>
    </li>
  );
}

interface CaptureCardProps {
  capture: CaptureView;
  accounts: AccountOption[];
  selectedAccounts: Record<string, string>;
  busyPendingId: string | null;
  onSelectAccount: (pendingItemId: string, accountId: string) => void;
  onConfirm: (capture: CaptureView, index: number) => void;
}

function CaptureCard({
  capture,
  accounts,
  selectedAccounts,
  busyPendingId,
  onSelectAccount,
  onConfirm,
}: CaptureCardProps) {
  return (
    <li className="rounded-2xl border border-border/30 bg-background/40 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-muted/40 px-2.5 py-1 text-ios-caption font-medium text-muted-foreground">
          {KIND_ICONS[capture.kind]}
          {SOURCE_LABELS[capture.source]}
        </span>
        <span
          className={
            capture.status === 'failed'
              ? 'rounded-full bg-destructive/10 px-2.5 py-1 text-ios-caption font-medium text-destructive'
              : 'rounded-full bg-amber-500/10 px-2.5 py-1 text-ios-caption font-medium text-amber-600'
          }
        >
          {statusLabel(capture)}
        </span>
      </div>

      {capture.status === 'failed' ? (
        <p className="flex items-start gap-2 text-ios-footnote text-muted-foreground">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <span>
            {capture.error ??
              'No se pudo leer esta captura. Prueba de nuevo desde el canal original.'}
          </span>
        </p>
      ) : capture.proposal.length === 0 ? (
        <p className="text-ios-footnote text-muted-foreground">
          No encontramos movimientos en esta captura.
        </p>
      ) : (
        <ul className="space-y-3">
          {capture.proposal.map((movement, index) => {
            const pendingItemId = capture.pendingItemIds[index];
            if (!pendingItemId) {
              return (
                <li
                  key={`${capture.id}-${index}`}
                  className="flex items-center gap-2 text-ios-footnote text-muted-foreground"
                >
                  <Check
                    className="h-4 w-4 text-green-500"
                    aria-hidden="true"
                  />
                  <span className="line-through">{movement.description}</span>
                </li>
              );
            }

            return (
              <MovementRow
                key={pendingItemId}
                movement={movement}
                pendingItemId={pendingItemId}
                accounts={accounts}
                accountId={
                  selectedAccounts[pendingItemId] ??
                  defaultAccountId(movement, accounts)
                }
                busy={busyPendingId === pendingItemId}
                onSelectAccount={onSelectAccount}
                onConfirm={() => onConfirm(capture, index)}
              />
            );
          })}
        </ul>
      )}
    </li>
  );
}

export function CaptureInbox({
  userId,
  captureInbox,
  className,
}: CaptureInboxProps) {
  const { user } = useAuth();
  const repository = useRepository();
  const usdVesRate = useActiveUsdVesRate();
  const ownerId = userId ?? user?.id;

  const inbox = useMemo<CaptureInboxStore>(
    () => captureInbox ?? new SupabaseCaptureInboxRepository(supabase),
    [captureInbox]
  );

  const [captures, setCaptures] = useState<CaptureView[]>([]);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [selectedAccounts, setSelectedAccounts] = useState<
    Record<string, string>
  >({});
  const [loading, setLoading] = useState(true);
  const [busyPendingId, setBusyPendingId] = useState<string | null>(null);

  useEffect(() => {
    if (!ownerId) {
      setCaptures([]);
      setAccounts([]);
      setLoading(false);
      return;
    }

    let alive = true;
    setLoading(true);

    Promise.all([
      inbox.findByUser(ownerId).then((rows) => rows.map(toCaptureView)),
      repository.accounts.findByUserId(ownerId),
    ])
      .then(([captureRows, accountRows]) => {
        if (!alive) return;
        setCaptures(captureRows);
        setAccounts(
          accountRows
            .filter((account) => account.active)
            .map((account) => ({
              id: account.id,
              name: account.name,
              currencyCode: account.currencyCode,
            }))
        );
      })
      .catch((error) => {
        logger.error('[CaptureInbox] Could not load captures', error);
        if (alive) toast.error('No se pudieron cargar las capturas');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [inbox, ownerId, repository]);

  const handleSelectAccount = useCallback(
    (pendingItemId: string, accountId: string) => {
      setSelectedAccounts((previous) => ({
        ...previous,
        [pendingItemId]: accountId,
      }));
    },
    []
  );

  const handleConfirm = useCallback(
    async (capture: CaptureView, movementIndex: number) => {
      if (!ownerId) return;

      const movement = capture.proposal[movementIndex];
      const pendingItemId = capture.pendingItemIds[movementIndex];
      if (!movement || !pendingItemId) return;

      const accountId =
        selectedAccounts[pendingItemId] ?? defaultAccountId(movement, accounts);
      if (!accountId) {
        toast.error('Elige la cuenta del movimiento');
        return;
      }

      let amountMinor: number;
      try {
        amountMinor = toMinorUnits(movement.amount, movement.currency);
      } catch {
        toast.error('El monto propuesto no es válido');
        return;
      }
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        toast.error('El monto propuesto no es válido');
        return;
      }

      // Settling a VES movement needs the rate to express the base amount.
      // Without it the app would silently treat bolívares as dollars, so the
      // confirmation waits instead of guessing a rate here.
      if (movement.currency === 'VES' && usdVesRate <= 0) {
        toast.error('Falta la tasa VES para confirmar este movimiento');
        return;
      }

      const transaction: CreateTransactionDTO = {
        type:
          movement.type === 'INCOME'
            ? TransactionType.INCOME
            : TransactionType.EXPENSE,
        accountId,
        ...(movement.categoryId ? { categoryId: movement.categoryId } : {}),
        currencyCode: movement.currency,
        amountMinor,
        date: movement.date,
        description: movement.description,
        ...(movement.merchant ? { note: movement.merchant } : {}),
        ...(movement.currency === 'VES' ? { exchangeRate: usdVesRate } : {}),
      };

      setBusyPendingId(pendingItemId);
      try {
        const confirmed = await runFinancialMutation({
          userId: ownerId,
          repository,
          domains: ['transactions', 'accounts', 'budgets'],
          mutation: async () => {
            const result = await confirmCapture({
              userId: ownerId,
              capture,
              pendingItemId,
              transaction,
              pendingItems: repository.pendingItems,
              captures: inbox,
            });

            if (result) {
              setCaptures((previous) =>
                previous.map((item) =>
                  item.id === result.capture.id ? result.capture : item
                )
              );
            }
            return result;
          },
        });

        if (confirmed) toast.success('Movimiento confirmado');
      } catch (error) {
        logger.error('[CaptureInbox] Could not confirm capture', error);
        toast.error('No se pudo confirmar el movimiento');
      } finally {
        setBusyPendingId(null);
      }
    },
    [accounts, inbox, ownerId, repository, selectedAccounts, usdVesRate]
  );

  const visibleCaptures = captures.filter(
    (capture) => capture.status !== 'confirmed'
  );

  return (
    <section
      className={`rounded-3xl border border-border/40 bg-card/90 p-6 shadow-lg ${className ?? ''}`}
      aria-label="Capturas externas"
    >
      <header className="mb-5 flex items-center gap-3">
        <div className="rounded-2xl bg-muted/40 p-2.5">
          <Inbox className="h-5 w-5 text-amber-500" aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <h2 className="text-ios-title font-semibold text-foreground">
            Capturas
          </h2>
          <p className="truncate text-ios-footnote text-muted-foreground">
            Lo que llega desde fuera se confirma aquí, nunca solo.
          </p>
        </div>
        {visibleCaptures.length > 0 && (
          <span className="ml-auto rounded-full bg-muted/40 px-2.5 py-1 text-ios-caption font-medium text-muted-foreground">
            {visibleCaptures.length}
          </span>
        )}
      </header>

      {loading ? (
        <div className="py-8 text-center">
          <div className="mx-auto mb-3 h-7 w-7 animate-spin rounded-full border-b-2 border-amber-500" />
          <p className="text-ios-footnote text-muted-foreground">
            Cargando capturas...
          </p>
        </div>
      ) : visibleCaptures.length === 0 ? (
        <p className="py-8 text-center text-ios-footnote text-muted-foreground">
          No hay capturas pendientes ✨
        </p>
      ) : (
        <ul className="space-y-4">
          {visibleCaptures.map((capture) => (
            <CaptureCard
              key={capture.id}
              capture={capture}
              accounts={accounts}
              selectedAccounts={selectedAccounts}
              busyPendingId={busyPendingId}
              onSelectAccount={handleSelectAccount}
              onConfirm={handleConfirm}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
