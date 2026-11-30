'use client';

import { MainLayout } from '@/components/layout/main-layout';
import { CaptureInbox } from '@/components/captures';
import { ShareFallback } from '@/components/share';

/**
 * The shared inbox screen: every capture that arrived from outside the app
 * (terminal, Gmail, phone share sheet) with its proposed movements, plus the
 * instructions shown to a browser that could not use the share target.
 *
 * Confirmation happens in `CaptureInbox` → `settle_pending_expense`, never in
 * the share route, so nothing writes money from outside the app (spec S2a).
 */

export default function CapturesPageClient() {
  return (
    <MainLayout>
      <div className="mx-auto w-full max-w-3xl animate-fade-in space-y-6">
        <header className="py-8 text-center">
          <div className="mb-3 inline-flex items-center gap-2 text-muted-foreground">
            <span className="h-2 w-2 animate-pulse rounded-full bg-primary" />
            <span className="text-ios-caption font-medium">
              Bandeja de entrada
            </span>
          </div>
          <h1 className="mb-3 bg-gradient-to-r from-primary via-blue-500 to-cyan-500 bg-clip-text text-4xl font-bold tracking-tight text-transparent sm:text-5xl">
            Capturas
          </h1>
          <p className="font-light text-muted-foreground">
            Lo que compartiste desde el teléfono, Gmail o la terminal. Confirma
            cada movimiento en un toque.
          </p>
        </header>

        <ShareFallback />

        <CaptureInbox className="space-y-4" />
      </div>
    </MainLayout>
  );
}
