import Link from 'next/link';
import { Bell, Search } from 'lucide-react';
import { getAuth, isAdminRole } from '@/lib/auth';
import { getT } from '@/lib/i18n';
import { logoutAction } from '@/actions/auth';
import { LangSwitcher } from '@/components/lang-switcher';
import { MobileMenu } from '@/components/mobile-menu';
import { NavLinks } from '@/components/nav-links';
import { LogoMark } from '@/components/ui/brand';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { BRAND } from '@/lib/brand';
import { Input } from '@/components/ui/primitives';

export async function SiteHeader() {
  const { t } = await getT();
  const { user, profile, roles, supabase } = await getAuth();
  // The header only needs a dot, not an exact unread count. A one-row indexed probe is cheaper on every navigation.
  let hasUnread = false;
  if (user) {
    const { data } = await supabase.from('notifications').select('id').eq('user_id', user.id).is('read_at', null).limit(1);
    hasUnread = Boolean(data?.length);
  }
  const links: { href: string; label: string }[] = [{ href: '/courses', label: t('nav.courses') }];
  if (user) links.push({ href: '/dashboard', label: t('nav.my_learning') }, { href: '/wallet', label: t('nav.wallet') });
  if (roles.includes('instructor')) links.push({ href: '/instructor', label: t('nav.instructor') });
  if (isAdminRole(roles)) links.push({ href: '/admin', label: t('nav.admin') });

  return (
    <header className="no-print sticky top-0 z-40 border-b border-border bg-background/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-2 px-3 sm:h-[72px] sm:gap-4 sm:px-4">
        <Link href="/" className="flex min-w-0 shrink-0 items-center gap-2 rounded-md sm:gap-3" aria-label={BRAND.name}>
          <LogoMark size={36} />
          <span className="flex flex-col leading-none">
            <span dir="ltr" className="font-display text-[19px] font-semibold tracking-tight text-silver">Archai</span>
            <span dir="ltr" className="mt-1 font-mono text-[9px] font-medium tracking-[0.22em] text-muted-foreground">ACADEMY</span>
          </span>
        </Link>
        <nav className="ms-4 hidden items-center gap-1 lg:flex" aria-label={t('nav.main')}><NavLinks links={links} /></nav>
        <form action="/courses" role="search" className="relative ms-auto hidden w-full max-w-[15rem] xl:block">
          <label className="sr-only" htmlFor="header-course-search">{t('catalog.search')}</label>
          <Input id="header-course-search" name="q" type="search" placeholder={t('catalog.search')} className="h-10 bg-deep/80 ps-10" />
          <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        </form>
        <div className="ms-auto flex shrink-0 items-center gap-1 sm:gap-1.5 xl:ms-0">
          <Link href="/courses" aria-label={t('catalog.search')} className="hidden rounded-md p-2 text-silver hover:bg-steel hover:text-foreground lg:inline-flex xl:hidden"><Search className="h-5 w-5" strokeWidth={1.75} /></Link>
          <div className="hidden sm:block"><LangSwitcher /></div>
          {user ? (
            <>
              <Link href="/notifications" className="relative rounded-md p-2 text-silver hover:bg-steel hover:text-foreground" aria-label={t('nav.notifications')}>
                <Bell className="h-5 w-5" strokeWidth={1.75} />
                {hasUnread && <span className="absolute end-1.5 top-1.5 h-2.5 w-2.5 rounded-full bg-arc ring-2 ring-background" aria-hidden />}
              </Link>
              <Link href="/account" className="hidden max-w-[10rem] truncate rounded-md px-3 py-2 text-sm font-semibold text-silver hover:text-foreground xl:block">{profile?.full_name || t('nav.account')}</Link>
              <form action={logoutAction} className="hidden sm:block"><button className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}>{t('nav.logout')}</button></form>
            </>
          ) : (
            <>
              <Link href="/login" className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))}>{t('nav.login')}</Link>
              <Link href="/register" className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'hidden sm:inline-flex')}>{t('nav.register')}</Link>
            </>
          )}
          <MobileMenu label={t("nav.menu")}>
              <form action="/courses" role="search" className="relative mb-2">
                <label className="sr-only" htmlFor="mobile-course-search">{t('catalog.search')}</label>
                <Input id="mobile-course-search" name="q" type="search" placeholder={t('catalog.search')} className="h-10 bg-deep/80 ps-10" />
                <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              </form>
              <NavLinks links={links} itemClass="w-full py-2.5" className="block" />
              {!user && <Link href="/register" className="rounded-md px-3 py-2.5 text-sm font-semibold text-silver hover:text-foreground">{t('nav.register')}</Link>}
              {user && <Link href="/account" className="rounded-md px-3 py-2.5 text-sm font-semibold text-silver hover:text-foreground">{t('nav.account')}</Link>}
              <div className="mt-1 flex items-center justify-between gap-2 border-t border-border pt-3 sm:hidden">
                <LangSwitcher />
                {user && <form action={logoutAction}><button className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}>{t('nav.logout')}</button></form>}
              </div>
</MobileMenu>
        </div>
      </div>
    </header>
  );
}
