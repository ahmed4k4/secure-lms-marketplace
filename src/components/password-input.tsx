'use client';
import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Input } from '@/components/ui/primitives';
import { useT } from '@/lib/i18n/provider';

/** Password field with a show/hide toggle (keyboard and screen-reader friendly). */
export function PasswordInput(props: Omit<React.ComponentProps<typeof Input>, 'type'>) {
  const { t } = useT();
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <Input {...props} type={visible ? 'text' : 'password'} dir="ltr" className={`${props.className ?? ''} pe-11 text-start`} />
      <button type="button" onClick={() => setVisible((v) => !v)} aria-pressed={visible} aria-label={visible ? t('auth.hide_password') : t('auth.show_password')}
        className="absolute end-1.5 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-steel hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-arc">
        {visible ? <EyeOff className="h-4 w-4" strokeWidth={1.75} /> : <Eye className="h-4 w-4" strokeWidth={1.75} />}
      </button>
    </div>
  );
}
