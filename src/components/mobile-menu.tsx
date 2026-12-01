'use client';
import { useEffect, useRef, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { Menu, X } from 'lucide-react';

/** Mobile navigation drawer: closes on route change, outside tap and Escape (a bare <details> stays open after navigating). */
export function MobileMenu({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const pathname = usePathname();
  useEffect(() => { if (ref.current) ref.current.open = false; }, [pathname]);
  useEffect(() => {
    const onDown = (e: Event) => { const d = ref.current; if (d?.open && e.target instanceof Node && !d.contains(e.target)) d.open = false; };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && ref.current) ref.current.open = false; };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, []);
  return (
    <details ref={ref} className="group relative lg:hidden">
      <summary className="flex h-10 w-10 cursor-pointer list-none items-center justify-center rounded-md text-silver hover:bg-steel [&::-webkit-details-marker]:hidden" aria-label={label}>
        <Menu className="h-5 w-5 group-open:hidden" strokeWidth={1.75} />
        <X className="hidden h-5 w-5 group-open:block" strokeWidth={1.75} />
      </summary>
      <div className="absolute end-0 top-full z-50 mt-2 flex max-h-[calc(100dvh-5rem)] w-[min(22rem,calc(100vw-1.5rem))] flex-col gap-1 overflow-y-auto rounded-lg border border-border bg-card p-3 shadow-2xl">
        {children}
      </div>
    </details>
  );
}
