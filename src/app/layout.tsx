import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { ThemeProvider } from '@/components/theme-provider';
import { Toaster } from '@/components/ui/toaster';
import { THEME_BOOTSTRAP } from '@/lib/theme/bootstrap';

import './globals.css';

export const metadata: Metadata = { title: 'DemandX' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // The bootstrap below sets `data-theme` on <html> before paint, so the
    // server markup and the client's first render can differ on that attribute.
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        {/*
          Rendered by the server on purpose: React 19 will not execute a
          `<script>` produced by a client render, and `next-themes` did exactly
          that (「Encountered a script tag while rendering React component」 on
          every page). The payload is a constant from `src/lib/theme/bootstrap`.
        */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body className="min-h-dvh bg-bg text-fg antialiased">
        <ThemeProvider>
          {children}
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}
