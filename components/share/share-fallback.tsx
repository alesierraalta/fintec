import Link from 'next/link';
import { Camera, Mic, Share2 } from 'lucide-react';

/**
 * The explanation for /share that the share target cannot render itself.
 *
 * The PWA share target is a POST-only route (`app/share/route.ts`): a browser
 * that opens `/share` with a GET — or a browser that does not support sharing
 * into a web app at all — is redirected to `/capturas`, where this card sits
 * above the inbox. Everything it describes is the real flow, so a user who
 * lands here can still share a screenshot or an audio note in two taps.
 */

export interface ShareFallbackProps {
  className?: string;
}

export function ShareFallback({ className }: ShareFallbackProps) {
  return (
    <section
      aria-labelledby="share-fallback-title"
      className={`rounded-2xl border border-border/30 bg-background/40 p-4 ${className ?? ''}`}
    >
      <h2
        id="share-fallback-title"
        className="flex items-center gap-2 text-ios-body font-medium text-foreground"
      >
        <Share2 className="h-4 w-4 text-primary" aria-hidden="true" />
        Compartir desde el teléfono
      </h2>

      <p className="mt-2 text-ios-footnote text-muted-foreground">
        Instala FinTec en la pantalla de inicio y compártelo desde la galería o
        la grabadora: la captura llega aquí y solo confirmas el movimiento.
      </p>

      <ul className="mt-3 space-y-2 text-ios-footnote text-muted-foreground">
        <li className="flex items-start gap-2">
          <Camera
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
            aria-hidden="true"
          />
          <span>
            <strong className="font-medium text-foreground">Captura</strong>: en
            Fotos toca Compartir y elige FinTec. Se aceptan imágenes de hasta 10
            MB.
          </span>
        </li>
        <li className="flex items-start gap-2">
          <Mic
            className="mt-0.5 h-4 w-4 shrink-0 text-blue-500"
            aria-hidden="true"
          />
          <span>
            <strong className="font-medium text-foreground">Audio</strong>:
            comparte la nota de voz y cuéntanos qué es. Hasta 4 MB.
          </span>
        </li>
      </ul>

      <p className="mt-3 text-ios-caption text-muted-foreground/80">
        Si tu navegador no permite compartir a FinTec, registra la captura desde
        la app con el botón de captura; cae en la misma bandeja.
      </p>

      <Link
        href="/capturas"
        className="mt-3 inline-flex rounded-xl bg-gradient-to-r from-primary to-blue-600 px-4 py-2 text-ios-footnote font-medium text-white shadow transition-all hover:from-blue-600 hover:to-primary"
      >
        Ver mis capturas
      </Link>
    </section>
  );
}
